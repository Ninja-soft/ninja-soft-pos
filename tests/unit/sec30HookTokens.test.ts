// @vitest-environment node
// SEC-30 (ADR-202): token HMAC por intent (_shared/hookToken.ts, SEC-29) en
// los demás webhooks de cobro sin firma cuyo proveedor acepta una URL por
// cobro (GO Cuotas, Mobbex, Directo, Getnet API Geopagos y la compra de
// catálogos por MP), y límite por IP (IP_LIMITS.webhook) en todos los de la
// lista, incluidos los de URL fija por cuenta (Getnet Web Checkout, Nave,
// Payway, MODO, Clover).
//   * Por proveedor: la URL que arma la Edge de creación lleva `t` y el
//     webhook decide ok / legacy / bad_token con el `t` que llega en la query
//     (también con los parámetros que agrega el proveedor).
//   * Por código: la Edge de creación firma la URL de su webhook y el webhook
//     verifica el token ANTES de re-consultar al proveedor.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { HOOK_TOKEN_SINCE, checkHookToken, withHookToken } from "@/supabase/functions/_shared/hookToken";
import { buildCheckoutUrl } from "@/supabase/functions/_shared/gocuotas";
import { buildCheckoutBody } from "@/supabase/functions/_shared/mobbex";

const FUNCTIONS = path.join(process.cwd(), "supabase", "functions");
const src = (name: string) => fs.readFileSync(path.join(FUNCTIONS, name, "index.ts"), "utf8");
/**
 * OPS-24: los webhooks extraídos a un handler de _shared (index.ts sólo arma
 * las deps) se revisan en el handler, que es donde vive el flujo.
 */
const HANDLERS: Record<string, string> = {
  getnet_webhook: "getnetWebhookHandler.ts",
  mobbex_webhook: "mobbexWebhookHandler.ts",
};
const webhookSrc = (name: string) => {
  const handler = HANDLERS[name];
  return handler ? fs.readFileSync(path.join(FUNCTIONS, "_shared", handler), "utf8") : src(name);
};

const INTENT = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const OTHER = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const secret = new TextEncoder().encode("secreto-de-prueba-sec30");
const OLD = "2026-12-20T10:00:00Z";
const NEW = "2027-01-05T10:00:00Z";
const BASE = "https://proyecto.supabase.co/functions/v1";
const CUSTOMER = { email: "x@example.com", name: "Cliente", identification: "20123456" };

/**
 * Proveedores con token: Edge de creación, webhook, URL base del aviso y cómo
 * la devuelve el proveedor (con los parámetros que agrega).
 */
const TOKEN_PROVIDERS = [
  {
    provider: "gocuotas",
    create: "gocuotas",
    webhook: "gocuotas_webhook",
    reconsult: /syncIntent\(/,
    base: `${BASE}/gocuotas_webhook?intent=${INTENT}`,
    delivered: (u: string) => u,
  },
  {
    provider: "mobbex",
    create: "mobbex_create_qr",
    webhook: "mobbex_webhook",
    reconsult: /loadProviderSecret\(/,
    base: `${BASE}/mobbex_webhook?intent=${INTENT}`,
    delivered: (u: string) => u,
  },
  {
    provider: "directo",
    create: "directo",
    webhook: "directo_webhook",
    reconsult: /syncIntent\(/,
    base: `https://hooks.soft.ninja/directo?intent=${INTENT}`,
    delivered: (u: string) => u,
  },
  {
    provider: "getnet",
    create: "getnet",
    webhook: "getnet_webhook",
    reconsult: /fetchGetnetOrderFor\(/,
    base: `${BASE}/getnet_webhook?intent=${INTENT}`,
    delivered: (u: string) => u,
  },
  {
    provider: "catalog_purchase (MP)",
    create: "catalog_purchase_checkout",
    webhook: "catalog_purchase_webhook",
    reconsult: /api\.mercadopago\.com\/v1\/payments/,
    base: `${BASE}/catalog_purchase_webhook?intent=${INTENT}`,
    // MP agrega sus parámetros a la notification_url.
    delivered: (u: string) => `${u}&data.id=123456&type=payment`,
  },
] as const;

const tokenOf = (u: string) => new URL(u).searchParams.get("t");
const withoutToken = (u: string) => {
  const x = new URL(u);
  x.searchParams.delete("t");
  return x.toString();
};

describe.each(TOKEN_PROVIDERS)("SEC-30 · $provider · decisión del webhook", (p) => {
  it("token ok → ok (intent nuevo y viejo)", async () => {
    const got = p.delivered(await withHookToken(p.base, INTENT, secret));
    expect(new URL(got).searchParams.get("intent")).toBe(INTENT);
    expect(await checkHookToken(INTENT, tokenOf(got), NEW, secret)).toBe("ok");
    expect(await checkHookToken(INTENT, tokenOf(got), OLD, secret)).toBe("ok");
  });

  it("sin token + intent anterior a HOOK_TOKEN_SINCE → legacy (se procesa)", async () => {
    const got = p.delivered(p.base);
    expect(Date.parse(OLD)).toBeLessThan(Date.parse(HOOK_TOKEN_SINCE));
    expect(await checkHookToken(INTENT, tokenOf(got), OLD, secret)).toBe("legacy");
  });

  it("sin token + intent nuevo → bad_token (no re-consulta)", async () => {
    const got = p.delivered(withoutToken(await withHookToken(p.base, INTENT, secret)));
    expect(tokenOf(got)).toBeNull();
    expect(await checkHookToken(INTENT, tokenOf(got), NEW, secret)).toBe("bad_token");
  });

  it("token falso o de otro intent → bad_token (también en intents viejos)", async () => {
    const otherUrl = await withHookToken(p.base, OTHER, secret);
    expect(await checkHookToken(INTENT, tokenOf(otherUrl), OLD, secret)).toBe("bad_token");
    expect(await checkHookToken(INTENT, "A".repeat(22), NEW, secret)).toBe("bad_token");
    expect(await checkHookToken(INTENT, "corto", OLD, secret)).toBe("bad_token");
  });
});

describe.each(TOKEN_PROVIDERS)("SEC-30 · $provider · código de las Edges", (p) => {
  it("la Edge de creación firma la URL de su webhook", () => {
    const s = src(p.create);
    expect(s).toMatch(/from "\.\.\/_shared\/hookToken\.ts"/);
    expect(s).toMatch(/await withHookToken\(/);
  });

  it("el webhook verifica el token antes de re-consultar al proveedor", () => {
    const s = webhookSrc(p.webhook);
    const check = s.indexOf("await checkHookToken(");
    expect(check).toBeGreaterThan(0);
    expect(s).toMatch(/reqUrl\.searchParams\.get\("t"\)/);
    const reconsult = s.search(p.reconsult);
    expect(reconsult).toBeGreaterThan(check);
    // bad_token corta con 200 sin seguir.
    expect(s).toMatch(/if \(tok === "bad_token"\) \{[^}]*return ok\(\);/);
  });

  it("OPS-24: si el flujo vive en un handler, el index.ts de la Edge lo llama", () => {
    const handler = HANDLERS[p.webhook];
    if (!handler) return;
    const fn = `handle${handler.replace("WebhookHandler.ts", "").replace(/^./, (c) => c.toUpperCase())}Webhook(`;
    const s = src(p.webhook);
    expect(s).toContain(`from "../_shared/${handler}"`);
    expect(s).toContain(`return ${fn}req, wh, {`);
    expect(s).not.toMatch(/checkHookToken|fetchGetnetOrderFor\(/);
  });
});

describe("SEC-30 · URLs armadas por los helpers del proveedor", () => {
  it("GO Cuotas: el webhook_url con `t` sobrevive al query del checkout", async () => {
    const hook = await withHookToken(`${BASE}/gocuotas_webhook?intent=${INTENT}`, INTENT, secret);
    const checkout = buildCheckoutUrl("prod", {
      amount: 50_000,
      orderReferenceId: INTENT,
      webhookUrl: hook,
      successUrl: `${BASE}/gocuotas_webhook?view=success`,
      failureUrl: `${BASE}/gocuotas_webhook?view=failed`,
    });
    const webhookUrl = new URL(checkout).searchParams.get("webhook_url") ?? "";
    expect(webhookUrl).toBe(hook);
    expect(await checkHookToken(INTENT, tokenOf(webhookUrl), NEW, secret)).toBe("ok");
  });

  it("Mobbex: el aviso lleva `t` y el retorno del navegador no", async () => {
    const plain = `${BASE}/mobbex_webhook?intent=${INTENT}`;
    const hook = await withHookToken(plain, INTENT, secret);
    const body = buildCheckoutBody({
      amount: 1000,
      reference: INTENT,
      description: "Venta",
      webhookUrl: hook,
      returnUrl: plain,
      customer: CUSTOMER,
    });
    expect(tokenOf(body.webhook)).not.toBeNull();
    expect(tokenOf(body.return_url)).toBeNull();
    // Sin returnUrl se mantiene el comportamiento anterior.
    const legacy = buildCheckoutBody({
      amount: 1000,
      reference: INTENT,
      description: "Venta",
      webhookUrl: plain,
      customer: CUSTOMER,
    });
    expect(legacy.return_url).toBe(plain);
  });
});

describe("SEC-30 · límite por IP en los webhooks de cobro sin firma", () => {
  const ALL = [
    "getnet_webhook",
    "gocuotas_webhook",
    "nave_webhook",
    "payway_webhook",
    "mobbex_webhook",
    "modo_webhook",
    "clover_webhook",
    "directo_webhook",
    "catalog_purchase_webhook",
  ];

  it.each(ALL)("%s usa el umbral de webhooks y responde 200 sin procesar", (name) => {
    const s = src(name);
    expect(s).toMatch(/createIpLimiter\(IP_LIMITS\.webhook, IP_LIMIT_WINDOW_MS\)/);
    expect(s).toMatch(/!limiter\.hit\(clientIp\(req\)\)/);
    expect(s).toMatch(/IP_RATE_LIMITED_NOTE/);
  });

  it.each(["nave_webhook", "payway_webhook", "modo_webhook", "clover_webhook"])(
    "%s (URL fija por cuenta) no usa token por cobro",
    (name) => {
      expect(src(name)).not.toMatch(/checkHookToken/);
    },
  );
});
