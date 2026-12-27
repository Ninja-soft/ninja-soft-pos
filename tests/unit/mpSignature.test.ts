import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildMpManifest,
  parseMpSignature,
  signMpWebhook,
  verifyMpSignature,
} from "@/supabase/functions/_shared/mpSignature";
import { decideMpSignature } from "@/supabase/functions/_shared/mpWebhookSignature";

const SECRET = "clave-secreta-de-prueba";
const NOW = 1_760_000_000_000; // ms
const TS = String(Math.floor(NOW / 1000));

describe("firma x-signature de Mercado Pago", () => {
  it("arma el manifest de la doc y omite lo que no vino", () => {
    expect(buildMpManifest("ABC123", "req-1", TS)).toBe(`id:abc123;request-id:req-1;ts:${TS};`);
    expect(buildMpManifest("", "req-1", TS)).toBe(`request-id:req-1;ts:${TS};`);
    expect(buildMpManifest("123", null, TS)).toBe(`id:123;ts:${TS};`);
  });

  it("coincide con un HMAC calculado aparte (node:crypto)", async () => {
    const header = await signMpWebhook(SECRET, "123456", "req-xyz", TS);
    const expected = createHmac("sha256", SECRET).update(`id:123456;request-id:req-xyz;ts:${TS};`).digest("hex");
    expect(parseMpSignature(header)).toEqual({ ts: TS, v1: expected });
  });

  it("acepta una firma válida", async () => {
    const signature = await signMpWebhook(SECRET, "123456", "req-xyz", TS);
    await expect(
      verifyMpSignature({ secret: SECRET, signature, requestId: "req-xyz", dataId: "123456", nowMs: NOW }),
    ).resolves.toBe("valid");
  });

  it("rechaza firma de otra clave, otro recurso o manipulada", async () => {
    const signature = await signMpWebhook("otra-clave", "123456", "req-xyz", TS);
    await expect(
      verifyMpSignature({ secret: SECRET, signature, requestId: "req-xyz", dataId: "123456", nowMs: NOW }),
    ).resolves.toBe("invalid");
    const good = await signMpWebhook(SECRET, "123456", "req-xyz", TS);
    await expect(
      verifyMpSignature({ secret: SECRET, signature: good, requestId: "req-xyz", dataId: "999", nowMs: NOW }),
    ).resolves.toBe("invalid");
    await expect(
      verifyMpSignature({ secret: SECRET, signature: "ts=1,v1=zz", requestId: "r", dataId: "1", nowMs: NOW }),
    ).resolves.toBe("invalid");
  });

  it("sin header es 'missing' y una firma vieja es 'expired'", async () => {
    await expect(
      verifyMpSignature({ secret: SECRET, signature: null, requestId: "r", dataId: "1", nowMs: NOW }),
    ).resolves.toBe("missing");
    const oldTs = String(Math.floor(NOW / 1000) - 3600);
    const old = await signMpWebhook(SECRET, "1", "r", oldTs);
    await expect(
      verifyMpSignature({ secret: SECRET, signature: old, requestId: "r", dataId: "1", nowMs: NOW }),
    ).resolves.toBe("expired");
  });

  it("acepta ts en milisegundos", async () => {
    const tsMs = String(NOW);
    const signature = await signMpWebhook(SECRET, "1", "r", tsMs);
    await expect(
      verifyMpSignature({ secret: SECRET, signature, requestId: "r", dataId: "1", nowMs: NOW }),
    ).resolves.toBe("valid");
  });

  it("clave vacía nunca valida", async () => {
    const signature = await signMpWebhook(SECRET, "1", "r", TS);
    await expect(
      verifyMpSignature({ secret: "", signature, requestId: "r", dataId: "1", nowMs: NOW }),
    ).resolves.toBe("invalid");
  });
});

// SEC-31 (ADR-203): vectores fijos con el formato de MP (`ts=<ts>,v1=<hex>` sobre
// `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`). Los v1 se calcularon fuera
// del repo con `openssl dgst -sha256 -hmac`; si alguien cambia cómo se arma el
// manifest (orden, separadores, minúsculas del id) estos tests se rompen aunque
// el código y el HMAC de referencia cambien juntos.
describe("vectores fijos de x-signature (SEC-31)", () => {
  const VSECRET = "sec31-vector-secret-no-real";
  // Pago (data.id numérico, ts en segundos como en la doc de MP).
  const PAY = {
    dataId: "1325245680",
    requestId: "bb56a2f1-6aae-46ac-982e-9dcd3581d08e",
    ts: "1704908010",
    v1: "e2e93fc834e210ef210841f68cd4b440ae1e8ada34c437732183b2519b87cdac",
  };
  // Order (data.id alfanumérico en mayúsculas → va en minúsculas, ts en ms).
  const ORD = {
    dataId: "ORD01JQ4S4KY8HWQ6NA5PXB65B3D3",
    requestId: "7f3c1e2a-9b4d-4c6e-8a1f-2d3e4f5a6b7c",
    ts: "1767100000123",
    v1: "82d69f016bca557b63e3d8120ea3ea36d809080364171c85982f9d572b1d4b6a",
  };
  const header = (v: { ts: string; v1: string }) => `ts=${v.ts},v1=${v.v1}`;
  const nowFor = (ts: string) => (ts.length >= 13 ? Number(ts) : Number(ts) * 1000) + 5_000;

  it("signMpWebhook reproduce los vectores", async () => {
    await expect(signMpWebhook(VSECRET, PAY.dataId, PAY.requestId, PAY.ts)).resolves.toBe(header(PAY));
    await expect(signMpWebhook(VSECRET, ORD.dataId, ORD.requestId, ORD.ts)).resolves.toBe(header(ORD));
  });

  it("verifyMpSignature: los vectores validan (pago en s, order en ms con id en mayúsculas)", async () => {
    for (const v of [PAY, ORD]) {
      await expect(
        verifyMpSignature({
          secret: VSECRET,
          signature: header(v),
          requestId: v.requestId,
          dataId: v.dataId,
          nowMs: nowFor(v.ts),
        }),
      ).resolves.toBe("valid");
    }
  });

  it("verifyMpSignature: un bit distinto en v1 o en el request-id no valida", async () => {
    const flipped = `${PAY.v1.slice(0, -1)}${PAY.v1.endsWith("c") ? "d" : "c"}`;
    await expect(
      verifyMpSignature({
        secret: VSECRET,
        signature: `ts=${PAY.ts},v1=${flipped}`,
        requestId: PAY.requestId,
        dataId: PAY.dataId,
        nowMs: nowFor(PAY.ts),
      }),
    ).resolves.toBe("invalid");
    await expect(
      verifyMpSignature({
        secret: VSECRET,
        signature: header(PAY),
        requestId: ORD.requestId,
        dataId: PAY.dataId,
        nowMs: nowFor(PAY.ts),
      }),
    ).resolves.toBe("invalid");
  });

  // ok / bad / missing × modo sombra (report) / enforce, con el vector real.
  const cases = [
    { name: "ok", signature: header(PAY), reason: null },
    { name: "bad", signature: `ts=${PAY.ts},v1=${"0".repeat(64)}`, reason: "signature_invalid" },
    { name: "missing", signature: null, reason: "signature_missing" },
  ] as const;

  for (const c of cases) {
    it(`decideMpSignature ${c.name}: report sigue con nota; enforce ${c.reason ? "rechaza" : "sigue"}`, async () => {
      const base = {
        secret: VSECRET,
        signature: c.signature,
        requestId: PAY.requestId,
        dataId: PAY.dataId,
        nowMs: nowFor(PAY.ts),
      };
      await expect(decideMpSignature({ ...base, mode: "report" })).resolves.toEqual({
        action: "continue",
        reason: c.reason,
      });
      await expect(decideMpSignature({ ...base, mode: "enforce" })).resolves.toEqual(
        c.reason ? { action: "reject", reason: c.reason } : { action: "continue", reason: null },
      );
      await expect(decideMpSignature({ ...base, mode: "off" })).resolves.toEqual({ action: "continue", reason: null });
    });
  }

  it("decideMpSignature sin secreto aplicable (token manual): signature_missing_secret y nunca rechaza", async () => {
    for (const mode of ["report", "enforce"] as const) {
      await expect(
        decideMpSignature({
          mode,
          secret: null,
          signature: header(PAY),
          requestId: PAY.requestId,
          dataId: PAY.dataId,
          nowMs: nowFor(PAY.ts),
        }),
      ).resolves.toEqual({ action: "continue", reason: "signature_missing_secret" });
    }
  });
});
