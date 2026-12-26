// @vitest-environment node
// SEC-64 (ADR-195): tope persistente de intentos de tarjeta en los checkouts
// propios. Lógica pura de supabase/functions/_shared/cardAttempts.ts: qué
// resultado cuenta, el hash de la IP, cómo se lee la RPC y qué responde la Edge.
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  CARD_ATTEMPT_LIMITS,
  COUNTED_OUTCOMES,
  PENDING_COUNTS_MINUTES,
  beginCardAttempt,
  blockedResponse,
  countsAsFailure,
  decideBegin,
  finishCardAttempt,
  getnetAttemptOutcome,
  hashIp,
  paywayAttemptOutcome,
} from "@/supabase/functions/_shared/cardAttempts";
import { classifyApiPayResponse } from "@/supabase/functions/_shared/getnet_api";
import { classifyPayResponse } from "@/supabase/functions/_shared/payway";
import { paywayPayMessage } from "@/lib/payments/paywayMessages";

const ROOT = path.resolve(__dirname, "..", "..");
const MIGRATION = fs.readFileSync(
  path.join(ROOT, "supabase", "migrations", "20270130100000_sec64_card_attempts.sql"),
  "utf8",
);

describe("límites", () => {
  it("son los documentados en ADR-195 y entran en el rango que valida la RPC", () => {
    expect(CARD_ATTEMPT_LIMITS).toEqual({ perIntent: 5, perIp: 20, ipWindowSeconds: 3600 });
    expect(CARD_ATTEMPT_LIMITS.perIntent).toBeLessThanOrEqual(100);
    expect(CARD_ATTEMPT_LIMITS.perIp).toBeLessThanOrEqual(1000);
    expect(CARD_ATTEMPT_LIMITS.ipWindowSeconds).toBeGreaterThanOrEqual(60);
  });

  it("COUNTED_OUTCOMES es espejo de la lista de la migración", () => {
    expect([...COUNTED_OUTCOMES]).toEqual(["pending", "rejected", "error"]);
    // Los cerrados que cuentan siempre, y 'pending' sólo los últimos minutos.
    const lists = [...MIGRATION.matchAll(/a\.outcome in \(([^)]+)\)/g)].map((m) => m[1]);
    expect(lists.length).toBeGreaterThanOrEqual(3);
    for (const l of lists) expect(l).toBe("'rejected', 'error'");
    const pending = [...MIGRATION.matchAll(/a\.outcome = 'pending' and a\.created_at > now\(\) - interval '(\d+) minutes'/g)];
    expect(pending.length).toBe(lists.length);
    for (const m of pending) expect(Number(m[1])).toBe(PENDING_COUNTS_MINUTES);
  });

  it("el aprobado no cuenta; rechazo y error sí", () => {
    expect(countsAsFailure("approved")).toBe(false);
    expect(countsAsFailure("review")).toBe(false);
    expect(countsAsFailure("gateway")).toBe(false);
    expect(countsAsFailure("mismatch")).toBe(false);
    expect(countsAsFailure("rejected")).toBe(true);
    expect(countsAsFailure("error")).toBe(true);
    expect(countsAsFailure("pending")).toBe(true);
  });
});

describe("resultado del procesador → intento", () => {
  it("Getnet: aprobado, rechazo del emisor, tarjeta mal cargada y fallas del comercio", () => {
    expect(getnetAttemptOutcome({ kind: "approved" })).toBe("approved");
    expect(getnetAttemptOutcome({ kind: "rejected" })).toBe("rejected");
    expect(getnetAttemptOutcome({ kind: "pending" })).toBe("review");
    expect(getnetAttemptOutcome({ kind: "amount_mismatch" })).toBe("mismatch");
    expect(getnetAttemptOutcome({ kind: "error", reason: "card_data" })).toBe("error");
    for (const reason of ["credentials", "not_enabled", "gateway"]) {
      expect(getnetAttemptOutcome({ kind: "error", reason })).toBe("gateway");
    }
  });

  it("Getnet: con respuestas reales del clasificador", () => {
    const denied = classifyApiPayResponse(402, { payment_id: "p1", status: "DENIED" }, 1000);
    expect(denied.kind).toBe("rejected");
    expect(getnetAttemptOutcome(denied)).toBe("rejected");
    const bad = classifyApiPayResponse(400, { message: "invalid card" }, 1000);
    expect(getnetAttemptOutcome(bad)).toBe("error");
    const down = classifyApiPayResponse(500, null, 1000);
    expect(getnetAttemptOutcome(down)).toBe("gateway");
  });

  it("Payway: token o datos inválidos cuentan; api_error no", () => {
    expect(paywayAttemptOutcome({ kind: "approved" })).toBe("approved");
    expect(paywayAttemptOutcome({ kind: "rejected" })).toBe("rejected");
    expect(paywayAttemptOutcome({ kind: "pending" })).toBe("review");
    expect(paywayAttemptOutcome({ kind: "amount_mismatch" })).toBe("mismatch");
    for (const reason of ["token", "card_data", "unknown"]) {
      expect(paywayAttemptOutcome({ kind: "error", reason })).toBe("error");
    }
    expect(paywayAttemptOutcome({ kind: "error", reason: "gateway" })).toBe("gateway");
  });

  it("Payway: con respuestas reales del clasificador", () => {
    const rejected = classifyPayResponse(402, { id: 1, status: "rejected" }, 1000);
    expect(paywayAttemptOutcome(rejected)).toBe("rejected");
    const apiErr = classifyPayResponse(500, { error_type: "api_error" }, 1000);
    expect(paywayAttemptOutcome(apiErr)).toBe("gateway");
  });
});

describe("hashIp", () => {
  it("sha256 hex de 64, estable, distinto por pepper y nunca la IP en claro", async () => {
    const a = await hashIp("200.1.2.3", "p1");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashIp(" 200.1.2.3 ", "p1")).toBe(a);
    expect(await hashIp("200.1.2.3", "p2")).not.toBe(a);
    expect(await hashIp("200.1.2.4", "p1")).not.toBe(a);
    expect(a).not.toContain("200");
  });

  it("IP desconocida → null (sólo cuenta el tope por cobro)", async () => {
    expect(await hashIp("unknown")).toBeNull();
    expect(await hashIp("")).toBeNull();
  });

  it("sin pepper usa el de por defecto", async () => {
    expect(await hashIp("1.1.1.1")).toBe(await hashIp("1.1.1.1", ""));
  });
});

describe("decideBegin", () => {
  it("permitido con el id del intento", () => {
    expect(decideBegin({ ok: true, attempt_id: "a1", remaining: 3 }, null)).toEqual({
      kind: "allowed",
      attemptId: "a1",
      remaining: 3,
    });
  });

  it("bloqueado por cobro o por IP", () => {
    expect(decideBegin({ ok: false, scope: "intent", failures: 5 }, null)).toEqual({ kind: "blocked", scope: "intent" });
    expect(decideBegin({ ok: false, scope: "ip" }, null)).toEqual({ kind: "blocked", scope: "ip" });
  });

  it("RPC inexistente (migración sin aplicar) → unavailable; otro error → error", () => {
    expect(decideBegin(null, { code: "PGRST202", message: "x" })).toEqual({ kind: "unavailable" });
    expect(decideBegin(null, { code: "42883" })).toEqual({ kind: "unavailable" });
    expect(decideBegin(null, { code: "P0002", message: "card_attempt_intent_not_found" })).toEqual({ kind: "error" });
  });

  it("respuesta rara → error (no se cobra a ciegas)", () => {
    expect(decideBegin(null, null)).toEqual({ kind: "error" });
    expect(decideBegin({ ok: false, scope: "otro" }, null)).toEqual({ kind: "error" });
    expect(decideBegin({ ok: true }, null)).toEqual({ kind: "error" });
  });
});

describe("RPC y respuesta HTTP", () => {
  it("beginCardAttempt manda los límites y el hash", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { ok: true, attempt_id: "a1", remaining: 4 }, error: null });
    const d = await beginCardAttempt({ rpc }, { intentId: "i1", provider: "getnet", ipHash: "h" });
    expect(d.kind).toBe("allowed");
    expect(rpc).toHaveBeenCalledWith("_card_attempt_begin", {
      p_intent: "i1",
      p_provider: "getnet",
      p_ip_hash: "h",
      p_intent_limit: 5,
      p_ip_limit: 20,
      p_ip_window_seconds: 3600,
    });
  });

  it("beginCardAttempt: si la llamada revienta, error", async () => {
    const rpc = vi.fn().mockRejectedValue(new Error("net"));
    expect(await beginCardAttempt({ rpc }, { intentId: "i1", provider: "payway", ipHash: null })).toEqual({ kind: "error" });
  });

  it("finishCardAttempt: sin intento no llama; con intento manda el resultado", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { updated: true }, error: null });
    await finishCardAttempt({ rpc }, null, "rejected");
    expect(rpc).not.toHaveBeenCalled();
    await finishCardAttempt({ rpc }, "a1", "rejected");
    expect(rpc).toHaveBeenCalledWith("_card_attempt_finish", { p_attempt: "a1", p_outcome: "rejected", p_intent_limit: 5 });
  });

  it("bloqueo → 429 card_attempts_exceeded con el alcance y copy para el cliente", () => {
    expect(blockedResponse("intent")).toEqual({
      status: 429,
      body: { ok: false, error: "card_attempts_exceeded", scope: "intent" },
    });
    expect(paywayPayMessage(blockedResponse("intent").body)).toMatch(/superó los intentos/);
    expect(paywayPayMessage(blockedResponse("ip").body)).toMatch(/tu conexión/);
  });
});

describe("las Edges usan el tope", () => {
  for (const name of ["getnet_checkout", "payway_checkout"]) {
    it(`${name} reserva antes de cobrar y cierra con el resultado`, () => {
      const src = fs.readFileSync(path.join(ROOT, "supabase", "functions", name, "index.ts"), "utf8");
      expect(src).toContain("beginCardAttempt(");
      expect(src).toMatch(/AttemptOutcome\(outcome\)/);
      expect(src).toContain("card_blocked");
      // El límite en memoria sigue como primera barrera.
      expect(src).toContain("createIpLimiter(120, 60_000)");
      const begin = src.indexOf("beginCardAttempt(");
      const pay = name === "getnet_checkout" ? src.indexOf("API_TOKENIZE_PATH}`") : src.indexOf("`${base}/payments`");
      expect(begin).toBeGreaterThan(0);
      expect(begin).toBeLessThan(pay);
    });
  }
});
