// @vitest-environment node
// supabase/functions/_shared/requestGuard.ts (F1.5 · ADR-098): tope de cuerpo
// y límite por IP de las Edge Functions públicas.
import { describe, it, expect } from "vitest";
import {
  BodyTooLargeError,
  clientIp,
  createIpLimiter,
  readJsonLimited,
  trustedClientIp,
  UNKNOWN_IP,
} from "@/supabase/functions/_shared/requestGuard";

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request("https://x.supabase.co/functions/v1/mp_webhook", { method: "POST", body, headers, duplex: "half" } as RequestInit);

function chunked(parts: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });
}

describe("readJsonLimited", () => {
  it("parsea un cuerpo chico", async () => {
    await expect(readJsonLimited(post('{"type":"payment","data":{"id":"1"}}'))).resolves.toEqual({
      type: "payment",
      data: { id: "1" },
    });
  });

  it("corta por Content-Length declarado sin leer", async () => {
    await expect(readJsonLimited(post("{}", { "content-length": "999999" }), 1024)).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
  });

  it("corta un cuerpo chunked que supera el tope mientras lo lee", async () => {
    const big = chunked(['{"a":"', "x".repeat(800), "x".repeat(800), '"}']);
    await expect(readJsonLimited(post(big), 1024)).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  it("un cuerpo vacío o no JSON lanza como req.json()", async () => {
    await expect(readJsonLimited(post(null))).rejects.toBeInstanceOf(SyntaxError);
    await expect(readJsonLimited(post("hola"))).rejects.toBeInstanceOf(SyntaxError);
  });
});

describe("límite por IP", () => {
  // SEC-51 (ADR-216): la IP es la que fija Cloudflare, nunca x-forwarded-for.
  it("toma cf-connecting-ip y nunca x-forwarded-for ni x-real-ip", () => {
    expect(clientIp(post(null, { "cf-connecting-ip": "200.1.1.1", "x-forwarded-for": "6.6.6.6, 10.0.0.1" }))).toBe("200.1.1.1");
    expect(clientIp(post(null, { "x-real-ip": "200.1.1.2" }))).toBe("unknown");
    expect(clientIp(post(null, { "x-forwarded-for": "200.1.1.1" }))).toBe("unknown");
    expect(clientIp(post(null))).toBe("unknown");
    expect(trustedClientIp(new Headers({ "cf-connecting-ip": "1.1.1.1, 2.2.2.2" }))).toBeNull();
  });

  it("sin IP confiable no se cuenta un bucket compartido", () => {
    const l = createIpLimiter(1, 60_000);
    expect([l.hit(UNKNOWN_IP, 0), l.hit(UNKNOWN_IP, 1), l.hit(UNKNOWN_IP, 2)]).toEqual([true, true, true]);
  });

  it("un x-forwarded-for falsificado adelante no cambia el bucket", () => {
    const real = { "cf-connecting-ip": "200.1.1.1" };
    const keys = ["", "1.2.3.4", "9.9.9.9, 8.8.8.8"].map((xff) =>
      clientIp(post(null, xff ? { ...real, "x-forwarded-for": `${xff}, 200.1.1.1` } : real)),
    );
    expect(new Set(keys)).toEqual(new Set(["200.1.1.1"]));
    const l = createIpLimiter(2, 60_000);
    const hits = ["1.1.1.1", "2.2.2.2", "3.3.3.3"].map((spoof) =>
      l.hit(clientIp(post(null, { ...real, "x-forwarded-for": spoof })), 0),
    );
    expect(hits).toEqual([true, true, false]);
  });

  it("ventana fija: corta pasado el límite y se reinicia", () => {
    const l = createIpLimiter(2, 1_000);
    expect([l.hit("a", 0), l.hit("a", 10), l.hit("a", 20)]).toEqual([true, true, false]);
    expect(l.hit("b", 20)).toBe(true);
    expect(l.hit("a", 1_000)).toBe(true);
  });

  it("no crece sin límite de claves", () => {
    const l = createIpLimiter(1, 1_000, 3);
    for (const k of ["a", "b", "c", "d"]) expect(l.hit(k, 0)).toBe(true);
    // Se vació al llenarse: "a" vuelve a entrar.
    expect(l.hit("a", 0)).toBe(true);
  });
});
