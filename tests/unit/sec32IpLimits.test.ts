// @vitest-environment node
// SEC-32 (ADR-200): límite por IP en las Edges públicas que no lo tenían y
// bloqueo por intentos fallidos de mp_token_broker.
//   * Umbral y reacción por tipo (_shared/requestGuard.ts: IP_LIMITS,
//     ipLimitAction) y el limitador con esos umbrales.
//   * Cada Edge usa el umbral de su tipo y reacciona como corresponde
//     (webhooks 200 sin procesar; OAuth callbacks y broker 429).
//   * Regla de bloqueo del broker (_shared/brokerLockout.ts), espejo de la RPC
//     _mp_token_broker_register_failure.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  IP_LIMIT_WINDOW_MS,
  IP_LIMITS,
  createIpLimiter,
  ipLimitAction,
  type IpLimitKind,
} from "@/supabase/functions/_shared/requestGuard";
import {
  BROKER_LOCK_SECONDS,
  BROKER_MAX_FAILED_ATTEMPTS,
  decideBrokerAccess,
  isBrokerKeyLocked,
  nextFailureState,
  successReset,
  type BrokerFailureState,
} from "@/supabase/functions/_shared/brokerLockout";

const FUNCTIONS = path.join(process.cwd(), "supabase", "functions");
const src = (name: string) => fs.readFileSync(path.join(FUNCTIONS, name, "index.ts"), "utf8");

const EDGES: Record<string, IpLimitKind> = {
  mp_webhook: "webhook",
  mp_orders_webhook: "webhook",
  mp_billing_webhook: "webhook",
  dlocalgo_webhook: "webhook",
  catalog_purchase_webhook: "webhook",
  mp_oauth_callback: "oauthCallback",
  ml_oauth_callback: "oauthCallback",
  mp_token_broker: "tokenBroker",
};

describe("SEC-32 · umbrales por tipo", () => {
  it("120/min webhooks, 20/min OAuth callbacks, 30/min broker, ventana de 60 s", () => {
    expect(IP_LIMITS).toEqual({ webhook: 120, oauthCallback: 20, tokenBroker: 30 });
    expect(IP_LIMIT_WINDOW_MS).toBe(60_000);
  });

  it("los webhooks se ignoran con 200; el resto se rechaza con 429", () => {
    expect(ipLimitAction("webhook")).toBe("ignore");
    expect(ipLimitAction("oauthCallback")).toBe("reject");
    expect(ipLimitAction("tokenBroker")).toBe("reject");
  });

  it.each(Object.entries(IP_LIMITS))("%s: deja pasar %i por IP y corta el siguiente", (_kind, limit) => {
    const l = createIpLimiter(limit, IP_LIMIT_WINDOW_MS);
    const t0 = 1_000_000;
    for (let i = 0; i < limit; i++) expect(l.hit("1.2.3.4", t0 + i)).toBe(true);
    expect(l.hit("1.2.3.4", t0 + limit)).toBe(false);
    // Otra IP no comparte la cuenta.
    expect(l.hit("5.6.7.8", t0 + limit)).toBe(true);
    // Ventana nueva: vuelve a pasar.
    expect(l.hit("1.2.3.4", t0 + IP_LIMIT_WINDOW_MS)).toBe(true);
  });
});

describe("SEC-32 · cada Edge aplica su límite", () => {
  it.each(Object.entries(EDGES))("%s usa IP_LIMITS.%s", (name, kind) => {
    const s = src(name);
    expect(s).toContain(`createIpLimiter(IP_LIMITS.${kind}, IP_LIMIT_WINDOW_MS)`);
    expect(s).toMatch(/limiter\.hit\((clientIp|limiterIp)\(req\)\)/);
  });

  it.each(Object.entries(EDGES).filter(([, k]) => ipLimitAction(k) === "ignore"))(
    "%s: al pasarse responde 200 sin procesar y lo anota",
    (name) => {
      const s = src(name);
      const block = s.slice(s.indexOf("if (!limiter.hit("), s.indexOf("if (!limiter.hit(") + 300);
      expect(block).toMatch(/IP_RATE_LIMITED_NOTE/);
      expect(block).not.toMatch(/429/);
      expect(block).toMatch(/return (ok\(\)|new Response\(JSON\.stringify\(\{ ok: true \}\), \{ status: 200)/);
    },
  );

  it.each(Object.entries(EDGES).filter(([, k]) => ipLimitAction(k) === "reject"))(
    "%s: al pasarse responde 429 rate_limited",
    (name) => {
      expect(src(name)).toMatch(
        /if \(!limiter\.hit\((clientIp|limiterIp)\(req\)\)\) return json\(\{ error: "rate_limited" \}, 429\);/,
      );
    },
  );
});

describe("SEC-32 · bloqueo de mp_token_broker", () => {
  const NOW = Date.parse("2027-01-31T12:00:00Z");
  const iso = (ms: number) => new Date(ms).toISOString();

  it("10 fallos y 15 minutos", () => {
    expect(BROKER_MAX_FAILED_ATTEMPTS).toBe(10);
    expect(BROKER_LOCK_SECONDS).toBe(15 * 60);
  });

  it("isBrokerKeyLocked: sólo con locked_until en el futuro", () => {
    expect(isBrokerKeyLocked(null, NOW)).toBe(false);
    expect(isBrokerKeyLocked(undefined, NOW)).toBe(false);
    expect(isBrokerKeyLocked("no-es-fecha", NOW)).toBe(false);
    expect(isBrokerKeyLocked(iso(NOW - 1), NOW)).toBe(false);
    expect(isBrokerKeyLocked(iso(NOW + 1000), NOW)).toBe(true);
  });

  it("decideBrokerAccess: bloqueo antes que la allowlist", () => {
    const base = { allowedIps: ["10.0.0.1"], nowMs: NOW };
    expect(decideBrokerAccess({ ...base, lockedUntil: iso(NOW + 60_000), ip: "10.0.0.1" })).toBe("locked");
    expect(decideBrokerAccess({ ...base, lockedUntil: null, ip: "10.0.0.2" })).toBe("ip_denied");
    expect(decideBrokerAccess({ ...base, lockedUntil: null, ip: null })).toBe("ip_denied");
    expect(decideBrokerAccess({ ...base, lockedUntil: iso(NOW - 1), ip: "10.0.0.1" })).toBe("ok");
    expect(decideBrokerAccess({ allowedIps: null, lockedUntil: null, ip: null, nowMs: NOW })).toBe("ok");
    expect(decideBrokerAccess({ allowedIps: [], lockedUntil: undefined, ip: "1.1.1.1", nowMs: NOW })).toBe("ok");
  });

  it("nextFailureState: bloquea al 10º fallo por 15 minutos", () => {
    let st: BrokerFailureState = { failedAttempts: 0, lockedUntil: null };
    for (let i = 1; i < 10; i++) {
      const n = nextFailureState(st, NOW);
      expect(n).toEqual({ failedAttempts: i, lockedUntil: null, lockedNow: false });
      st = n;
    }
    const tenth = nextFailureState(st, NOW);
    expect(tenth.lockedNow).toBe(true);
    expect(tenth.failedAttempts).toBe(10);
    expect(tenth.lockedUntil).toBe(iso(NOW + 15 * 60_000));
  });

  it("nextFailureState: bloqueada no suma ni extiende el bloqueo", () => {
    const locked = { failedAttempts: 10, lockedUntil: iso(NOW + 5 * 60_000) };
    expect(nextFailureState(locked, NOW)).toEqual({ ...locked, lockedNow: false });
  });

  it("nextFailureState: vencido el bloqueo, el contador arranca de nuevo", () => {
    const expired = { failedAttempts: 10, lockedUntil: iso(NOW - 1) };
    expect(nextFailureState(expired, NOW)).toEqual({ failedAttempts: 1, lockedUntil: null, lockedNow: false });
  });

  it("un éxito reinicia el contador", () => {
    expect(successReset()).toEqual({ failedAttempts: 0, lockedUntil: null });
  });

  it("la Edge: bloqueada responde igual que una clave inexistente, sin sumar fallos", () => {
    const s = src("mp_token_broker");
    expect(s).toContain('if (!row) return json({ error: "invalid_key" }, 401);');
    expect(s).toContain('if (decision === "locked") return json({ error: "invalid_key" }, 401);');
    // El fallo se registra sólo en ip_denied, con los límites del módulo.
    const denied = s.slice(s.indexOf('if (decision === "ip_denied")'));
    expect(denied).toContain('"_mp_token_broker_register_failure"');
    expect(denied).toContain("p_max_failures: BROKER_MAX_FAILED_ATTEMPTS");
    expect(denied).toContain("p_lock_seconds: BROKER_LOCK_SECONDS");
    // El éxito reinicia contador y bloqueo junto con last_used_at.
    expect(s).toMatch(/failed_attempts: successReset\(\)\.failedAttempts/);
    expect(s).toMatch(/locked_until: successReset\(\)\.lockedUntil/);
  });

  it("la migración usa los mismos límites en rango y sólo service_role ejecuta", () => {
    const sql = fs.readFileSync(
      path.join(process.cwd(), "supabase", "migrations", "20270131100000_sec32_broker_lockout.sql"),
      "utf8",
    );
    expect(sql).toMatch(/add column if not exists failed_attempts integer not null default 0/);
    expect(sql).toMatch(/add column if not exists locked_until timestamptz/);
    expect(sql).toMatch(/security definer\s+set search_path = public, pg_temp/);
    expect(sql).toMatch(/revoke all on function public\._mp_token_broker_register_failure\(uuid, integer, integer\)\s+from public, anon, authenticated/);
    expect(sql).toMatch(/grant execute on function public\._mp_token_broker_register_failure\(uuid, integer, integer\)\s+to service_role/);
  });
});
