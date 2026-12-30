// @vitest-environment node
// =============================================================================
// SEC-35 · ADR-206: cifrado de secretos en reposo (_shared/secretBox.ts).
//   * vectores fijos (clave e IV fijos → ct conocido, calculado fuera del repo
//     con node:crypto createCipheriv('aes-256-gcm'), otra implementación que
//     WebCrypto);
//   * ida y vuelta, texto plano heredado, clave errónea, prefijo inválido;
//   * objetos jsonb: qué claves se sellan y cuáles quedan en claro;
//   * sin clave: ningún cambio de comportamiento (y un solo aviso);
//   * guard estático: los lectores de tablas que se sellan pasan por open*.
// =============================================================================
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  SEALED_PREFIX,
  SecretBoxError,
  __resetSecretBoxForTests,
  createSecretBox,
  importSecretKey,
  isSealed,
  isSensitiveKey,
  open,
  openFields,
  openRowSecrets,
  openSecret,
  parseSealed,
  seal,
  sealFields,
  sealSecret,
  sealSecrets,
} from "@/supabase/functions/_shared/secretBox";
import {
  loadProviderSecret,
  saveProviderSecret,
  updateSecretRow,
} from "@/supabase/functions/_shared/paymentSecrets";

// Clave 0x00..0x1f, IV 0xa0..0xab (sólo para vectores: en producción el IV es aleatorio).
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const IV = Uint8Array.from({ length: 12 }, (_, i) => 0xa0 + i);
const OTHER_KEY = "HxwdHh8AAQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRo="; // otros 32 bytes

const VECTORS: Array<[string, string]> = [
  [
    "APP_USR-1234567890-abcdef",
    "enc:v1:oKGio6Slpqeoqaqr:p0gschCYUJJTV7TnMkz35kmcdHHw1CYJ-uve7FVFbKOhQsNUzv1P5nU",
  ],
  [
    "contraseña ñ ✓",
    "enc:v1:oKGio6Slpqeoqaqr:hXcSWTeqcdqh1ObzxMvgPOw_A42m5W__J7E2EoOnTvujww",
  ],
  ["", "enc:v1:oKGio6Slpqeoqaqr:XGmWJa9Lk6D4IgoqYRnF0A"],
];

describe("secretBox · vectores fijos", () => {
  it.each(VECTORS)(
    "seal(%j) con clave e IV fijos da el ct conocido",
    async (plain, sealed) => {
      expect(await seal(plain, KEY, { iv: IV })).toBe(sealed);
    },
  );

  it.each(VECTORS)(
    "open del vector conocido devuelve %j",
    async (plain, sealed) => {
      expect(await open(sealed, KEY)).toBe(plain);
    },
  );

  it("formato enc:v1:<iv_b64url>:<ct_b64url> sin padding", async () => {
    const s = await seal("x", KEY);
    expect(s).toMatch(/^enc:v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]+$/);
    const { iv, ct } = parseSealed(s);
    expect(iv.length).toBe(12);
    expect(ct.length).toBe(1 + 16);
  });
});

describe("secretBox · valor", () => {
  it("ida y vuelta con IV aleatorio (dos sellos del mismo valor difieren)", async () => {
    const a = await seal("TEST-123", KEY);
    const b = await seal("TEST-123", KEY);
    expect(a).not.toBe(b);
    expect(await open(a, KEY)).toBe("TEST-123");
    expect(await open(b, await importSecretKey(KEY))).toBe("TEST-123");
  });

  it("texto plano heredado: open lo devuelve tal cual, con o sin clave", async () => {
    expect(await open("APP_USR-legacy", KEY)).toBe("APP_USR-legacy");
    expect(await open("APP_USR-legacy", null)).toBe("APP_USR-legacy");
    expect(await open("", undefined)).toBe("");
    // "enc:" a secas o "enc:v2:" no son el prefijo v1: texto plano.
    expect(await open("enc:v2:abc:def", KEY)).toBe("enc:v2:abc:def");
  });

  it("clave errónea → decrypt_failed con mensaje claro y sin el valor", async () => {
    const s = await seal("muy-secreto", KEY);
    const err = await open(s, OTHER_KEY).catch((e) => e);
    expect(err).toBeInstanceOf(SecretBoxError);
    expect(err.code).toBe("decrypt_failed");
    expect(err.message).toMatch(/clave errónea o dato alterado/);
    expect(err.message).not.toContain("muy-secreto");
  });

  it("dato alterado → decrypt_failed", async () => {
    const s = await seal("muy-secreto", KEY);
    const last = s.slice(-1) === "A" ? "B" : "A";
    await expect(open(s.slice(0, -1) + last, KEY)).rejects.toMatchObject({
      code: "decrypt_failed",
    });
  });

  it("sellado sin clave → missing_key", async () => {
    const [, sealed] = VECTORS[0]!;
    await expect(open(sealed, null)).rejects.toMatchObject({
      code: "missing_key",
    });
  });

  it.each([
    "enc:v1:",
    "enc:v1:soloiv",
    "enc:v1:oKGio6Slpqeoqaqr:",
    "enc:v1::p0gschCYUJJTV7TnMkz35g",
    "enc:v1:oKGio6Slpqeoqaqr:p0gs:extra",
    "enc:v1:oKGio6Sl+qeoqaqr:p0gschCYUJJTV7TnMkz35g", // '+' no es base64url
    "enc:v1:oKGio6Slpqeo:p0gschCYUJJTV7TnMkz35g", // IV de 9 bytes
    "enc:v1:oKGio6Slpqeoqaqr:p0gs", // ct más corto que el tag
  ])("prefijo inválido %j → invalid_format", async (bad) => {
    await expect(open(bad, KEY)).rejects.toMatchObject({
      code: "invalid_format",
    });
  });

  it("clave que no son 32 bytes → invalid_key", async () => {
    await expect(importSecretKey("AAECAwQ=")).rejects.toMatchObject({
      code: "invalid_key",
    });
    await expect(importSecretKey("no es base64!")).rejects.toMatchObject({
      code: "invalid_key",
    });
    await expect(seal("x", "")).rejects.toMatchObject({ code: "invalid_key" });
  });

  it("acepta la clave en base64url", async () => {
    const url = KEY.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(await seal("APP_USR-1234567890-abcdef", url, { iv: IV })).toBe(
      VECTORS[0]![1],
    );
  });

  it("isSealed", () => {
    expect(isSealed(VECTORS[0]![1])).toBe(true);
    expect(isSealed("APP_USR-x")).toBe(false);
    expect(isSealed(null)).toBe(false);
    expect(isSealed(42)).toBe(false);
    expect(SEALED_PREFIX).toBe("enc:v1:");
  });
});

describe("secretBox · objetos jsonb (se sella cada valor sensible)", () => {
  it("claves sensibles vs. las que lee la base o la UI", () => {
    for (const k of [
      "access_token",
      "refresh_token",
      "test_access_token",
      "client_secret",
      "client_secret_id",
      "webhook_secret",
      "secret_key",
      "api_key",
      "apikey",
      "private_apikey",
      "gemini_api_key",
      "password",
      "merchant_password",
      "api_secret",
    ]) {
      expect(isSensitiveKey(k), k).toBe(true);
    }
    for (const k of [
      "merchant_id",
      "mp_user_id",
      "device_serials",
      "point_pos_ids",
      "client_id",
      "public_key",
      "expires_at",
      "via",
      "environment",
      "redirect_uri",
      "username",
      "beta_owner_email",
      "image_url",
      "addon_price_ars",
      "image_daily_limit",
      "provider",
    ]) {
      expect(isSensitiveKey(k), k).toBe(false);
    }
  });

  it("sealFields sella sólo strings sensibles no vacíos; openFields vuelve al original", async () => {
    const src = {
      access_token: "APP_USR-1",
      refresh_token: "TG-1",
      mp_user_id: "123",
      merchant_id: "M1",
      device_serials: "A,B",
      expires_at: "2027-01-01T00:00:00Z",
      via: "oauth",
      client_secret: "",
      live_mode: true,
      extra: { access_token: "nested-no-se-toca" },
    };
    const sealed = await sealFields(src, KEY);
    expect(isSealed(sealed.access_token)).toBe(true);
    expect(isSealed(sealed.refresh_token)).toBe(true);
    for (const k of [
      "mp_user_id",
      "merchant_id",
      "device_serials",
      "expires_at",
      "via",
    ] as const) {
      expect(sealed[k]).toBe(src[k]);
    }
    expect(sealed.client_secret).toBe("");
    expect(sealed.live_mode).toBe(true);
    expect(sealed.extra).toEqual(src.extra);
    expect(Object.keys(sealed).sort()).toEqual(Object.keys(src).sort());
    expect(await openFields(sealed, KEY)).toEqual(src);
  });

  it("scope 'all' sella todos los strings (shipping_secrets)", async () => {
    const sealed = await sealFields(
      { username: "u", password: "p", api_key: "k" },
      KEY,
      "all",
    );
    expect(Object.values(sealed).every(isSealed)).toBe(true);
    expect(await openFields(sealed, KEY)).toEqual({
      username: "u",
      password: "p",
      api_key: "k",
    });
  });

  it("no vuelve a sellar un valor ya sellado; mezcla claro + sellado se abre bien", async () => {
    const once = await sealFields({ access_token: "A" }, KEY);
    const twice = await sealFields(once, KEY);
    expect(twice.access_token).toBe(once.access_token);
    const mixed = { ...once, test_access_token: "TEST-legacy" };
    expect(await openFields(mixed, KEY)).toEqual({
      access_token: "A",
      test_access_token: "TEST-legacy",
    });
  });

  it("openFields sin nada sellado devuelve el mismo objeto (sin clave)", async () => {
    const legacy = { access_token: "APP_USR-legacy" };
    expect(await openFields(legacy, null)).toBe(legacy);
  });
});

describe("secretBox · caja con y sin clave", () => {
  it("sin clave: escribe en claro, avisa una sola vez y lee texto plano", async () => {
    const warn = vi.fn();
    const box = createSecretBox(undefined, { onPlainWrite: warn });
    expect(box.enabled).toBe(false);
    expect(await box.sealValue("pwd")).toBe("pwd");
    expect(
      await box.sealFields({ access_token: "A", mp_user_id: "1" }),
    ).toEqual({ access_token: "A", mp_user_id: "1" });
    expect(await box.sealFields({ username: "u" }, "all")).toEqual({
      username: "u",
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await box.openValue("pwd")).toBe("pwd");
    expect(await box.openFields({ access_token: "A" })).toEqual({
      access_token: "A",
    });
    expect(await box.openFields(null)).toBeNull();
    expect(await box.openValue(null)).toBeNull();
  });

  it("sin clave no avisa si no hay nada sensible que escribir", async () => {
    const warn = vi.fn();
    const box = createSecretBox("", { onPlainWrite: warn });
    await box.sealFields({ mp_user_id: "1", client_secret: "" });
    await box.sealValue("");
    expect(warn).not.toHaveBeenCalled();
  });

  it("sin clave, un valor sellado lanza missing_key (no se usa el texto sellado)", async () => {
    const box = createSecretBox(null);
    await expect(box.openValue(VECTORS[0]![1])).rejects.toMatchObject({
      code: "missing_key",
    });
    await expect(
      box.openFields({ access_token: VECTORS[0]![1] }),
    ).rejects.toMatchObject({ code: "missing_key" });
  });

  it("con clave: sella al escribir y abre los dos formatos", async () => {
    const warn = vi.fn();
    const box = createSecretBox(KEY, { onPlainWrite: warn });
    expect(box.enabled).toBe(true);
    const s = await box.sealValue("pwd");
    expect(isSealed(s)).toBe(true);
    expect(await box.openValue(s)).toBe("pwd");
    expect(await box.openValue("legacy")).toBe("legacy");
    expect(await box.openValue(VECTORS[1]![1])).toBe(VECTORS[1]![0]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("con otra clave: error claro al abrir", async () => {
    const box = createSecretBox(OTHER_KEY);
    await expect(box.openValue(VECTORS[0]![1])).rejects.toMatchObject({
      code: "decrypt_failed",
    });
  });
});

describe("secretBox · caja del isolate (SECRETS_ENC_KEY)", () => {
  const g = globalThis as { Deno?: unknown };
  afterEach(() => {
    delete g.Deno;
    __resetSecretBoxForTests();
    vi.restoreAllMocks();
  });

  it("sin Deno ni clave: atajos en claro y un solo console.warn", async () => {
    __resetSecretBoxForTests();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await sealSecret("a")).toBe("a");
    expect(await sealSecrets({ access_token: "b" })).toEqual({
      access_token: "b",
    });
    expect(await openSecret("a")).toBe("a");
    expect(await openRowSecrets({ secrets: { access_token: "b" } })).toEqual({
      access_token: "b",
    });
    expect(await openRowSecrets(null)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      "secrets_enc_key_missing",
    );
  });

  it("con SECRETS_ENC_KEY en el entorno de Edge: sella y abre", async () => {
    g.Deno = {
      env: { get: (k: string) => (k === "SECRETS_ENC_KEY" ? KEY : undefined) },
    };
    __resetSecretBoxForTests();
    const s = await sealSecret("a");
    expect(isSealed(s)).toBe(true);
    expect(await openSecret(s)).toBe("a");
    expect(
      await openRowSecrets({
        secrets: { access_token: VECTORS[0]![1], client_id: "c" },
      }),
    ).toEqual({
      access_token: VECTORS[0]![0],
      client_id: "c",
    });
  });
});

// ── guard estático ──────────────────────────────────────────────────────────
// Toda Edge (o _shared) que lee el contenido de una tabla que se sella tiene
// que pasar por un open* de secretBox. Los lectores de payment_secrets van por
// _shared/paymentSecrets.ts (loadProviderSecret); los de internal_cron no se
// sellan nunca (lo lee SQL en los crons).
const FUNCTIONS = path.resolve(__dirname, "..", "..", "supabase", "functions");
const OPENS =
  /\b(openSecrets|openRowSecrets|openSecret|openContextRow|loadProviderSecret)\(/;
const SEALED_READS: Array<[string, RegExp]> = [
  [
    "payment_secrets",
    /\.from\(\s*["']payment_secrets["']\s*\)\s*\.select\(\s*["'][^"']*\bsecrets\b/,
  ],
  [
    "platform_secrets (sellable)",
    /\.from\(\s*["']platform_secrets["']\s*\)[\s\S]{0,80}?\.eq\(\s*["']key["']\s*,\s*(["'](mercadopago|ai_config|email_addon|ml_app)["']|ML_APP_SECRET_KEY|key)\s*\)/,
  ],
  [
    "tenant_email_smtp",
    /\.from\(\s*["']tenant_email_smtp["']\s*\)\s*\.select\(\s*["'](\*|[^"']*(password|resend_api_key))/,
  ],
  ["shipping_secrets", /\.from\(\s*["']shipping_secrets["']\s*\)\s*\.select\(/],
  [
    "nubceo_credentials",
    /\.from\(\s*["']nubceo_credentials["']\s*\)\s*\.select\(\s*["'][^"']*api_secret/,
  ],
  ["ml_tokens", /\.rpc\(\s*["']ml_token_(get|lock)["']/],
  ["channel_tokens", /\brpc\(\s*["']channel_token_get["']/],
  [
    "delivery_channel_webhook_context",
    /\.rpc\(\s*["']delivery_channel_webhook_context["']/,
  ],
];
// Lecturas que no tocan valores sellados (con motivo).
const ALLOW: Record<string, string> = {
  "mp_oauth_start/index.ts":
    "sólo client_id y redirect_uri de platform_secrets.mercadopago (no se sellan)",
};

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return walk(p);
    return d.name.endsWith(".ts") && !d.name.endsWith(".test.ts") ? [p] : [];
  });
}

describe("secretBox · guard de lectores (SEC-35)", () => {
  it("los lectores de tablas selladas pasan por open*", () => {
    const missing: string[] = [];
    for (const file of walk(FUNCTIONS)) {
      const rel = path.relative(FUNCTIONS, file).replace(/\\/g, "/");
      if (rel === "_shared/secretBox.ts" || ALLOW[rel]) continue;
      const src = fs.readFileSync(file, "utf8");
      for (const [table, re] of SEALED_READS) {
        if (re.test(src) && !OPENS.test(src))
          missing.push(`${rel} lee ${table} sin open*`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("la allowlist no tiene entradas viejas", () => {
    for (const rel of Object.keys(ALLOW))
      expect(fs.existsSync(path.join(FUNCTIONS, rel)), rel).toBe(true);
  });
});

// ── payment_secrets de punta a punta (helper compartido) ────────────────────

/** Admin falso: guarda el último upsert/update y lo devuelve en el select. */
function fakeAdmin() {
  const state: { secrets: Record<string, unknown> | null } = { secrets: null };
  const chain = (result: () => unknown) => {
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "is", "or"]) c[m] = () => c;
    c.maybeSingle = () => Promise.resolve(result());
    c.then = (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
      Promise.resolve(result()).then(ok, ko);
    return c;
  };
  const admin = {
    from: () => ({
      select: () =>
        chain(() => ({
          data: state.secrets
            ? [{ id: "r1", store_id: null, secrets: state.secrets }]
            : [],
          error: null,
        })),
      upsert: (row: { secrets: Record<string, unknown> }) => {
        state.secrets = row.secrets;
        return Promise.resolve({ error: null });
      },
      update: (row: { secrets: Record<string, unknown> }) => {
        state.secrets = row.secrets;
        return chain(() => ({ error: null }));
      },
    }),
  };
  return { admin, state };
}

describe("paymentSecrets · sellado en la base (SEC-35)", () => {
  const g = globalThis as { Deno?: unknown };
  afterEach(() => {
    delete g.Deno;
    __resetSecretBoxForTests();
    vi.restoreAllMocks();
  });
  const plain = {
    access_token: "APP_USR-1",
    refresh_token: "TG-1",
    mp_user_id: "99",
    via: "oauth",
  };

  it("con SECRETS_ENC_KEY: guarda sellado (sólo lo sensible) y lee en claro", async () => {
    g.Deno = {
      env: { get: (k: string) => (k === "SECRETS_ENC_KEY" ? KEY : undefined) },
    };
    __resetSecretBoxForTests();
    const { admin, state } = fakeAdmin();
    await saveProviderSecret(admin, {
      tenantId: "t",
      providerKey: "mercadopago",
      storeId: null,
      secrets: plain,
    });
    expect(isSealed(state.secrets?.access_token)).toBe(true);
    expect(isSealed(state.secrets?.refresh_token)).toBe(true);
    expect(state.secrets?.mp_user_id).toBe("99");
    expect(state.secrets?.via).toBe("oauth");
    expect(
      (await loadProviderSecret(admin, "t", "mercadopago"))?.secrets,
    ).toEqual(plain);

    await updateSecretRow(
      admin,
      { rowId: "r1", tenantId: "t", providerKey: "mercadopago", storeId: null },
      { ...plain, access_token: "APP_USR-2" },
    );
    expect(isSealed(state.secrets?.access_token)).toBe(true);
    expect(
      (await loadProviderSecret(admin, "t", "mercadopago"))?.secrets
        .access_token,
    ).toBe("APP_USR-2");
  });

  it("sin la clave: guarda en claro como siempre (sin cambio de comportamiento)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    __resetSecretBoxForTests();
    const { admin, state } = fakeAdmin();
    await saveProviderSecret(admin, {
      tenantId: "t",
      providerKey: "mercadopago",
      storeId: null,
      secrets: plain,
    });
    expect(state.secrets).toEqual(plain);
    expect(
      (await loadProviderSecret(admin, "t", "mercadopago"))?.secrets,
    ).toEqual(plain);
  });
});
