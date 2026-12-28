// @vitest-environment node
// PAY-29 (ADR-225): helpers de la respuesta "reintentá" de los webhooks.
import { describe, expect, it } from "vitest";
import { isTransientHttp, retryLater, withTimeout } from "@/supabase/functions/_shared/webhookRetry";

describe("webhookRetry", () => {
  it("isTransientHttp: red (0), 408, 429 y 5xx sí; 2xx y el resto de 4xx no", () => {
    for (const s of [0, 408, 429, 500, 502, 503, 504]) expect(isTransientHttp(s)).toBe(true);
    for (const s of [200, 400, 401, 403, 404, 409, 422]) expect(isTransientHttp(s)).toBe(false);
  });

  it("retryLater: 503 con Retry-After en texto y en JSON", async () => {
    const t = retryLater();
    expect(t.status).toBe(503);
    expect(t.headers.get("Retry-After")).toBe("60");
    expect(await t.text()).toBe("retry");
    const j = retryLater("json");
    expect(j.headers.get("Content-Type")).toBe("application/json");
    expect(await j.json()).toEqual({ ok: false, retry: true });
  });

  it("withTimeout: aborta un fetch colgado y respeta el signal del llamador", async () => {
    const hang = (_u: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    await expect(withTimeout(hang, 20)("https://x.test")).rejects.toBeDefined();
    const ctrl = new AbortController();
    const p = withTimeout(hang, 60_000)("https://x.test", { signal: ctrl.signal });
    ctrl.abort(new Error("cancelado"));
    await expect(p).rejects.toThrow("cancelado");
  });
});
