import { describe, expect, it } from "vitest";
import { encodePosCode, looksLikePosCode, parsePosCode } from "@/lib/barcode/posCodes";
import { inferFormat } from "@/modules/pos/useScanner";

const ID = "3f2b8c1e-9a4d-4b6f-8e21-7c5d0a9b1e42";

describe("QR interno de cobro (HW-06)", () => {
  it("arma NSP1:<tipo>:<uuid>", () => {
    expect(encodePosCode("pending_charge", ID)).toBe(`NSP1:pc:${ID}`);
    expect(encodePosCode("paused_sale", ID.toUpperCase())).toBe(`NSP1:ps:${ID}`);
  });

  it("no arma un código con un id que no es UUID", () => {
    expect(() => encodePosCode("paused_sale", "123")).toThrow("pos_code_invalid_id");
  });

  it("parsea ida y vuelta", () => {
    expect(parsePosCode(encodePosCode("pending_charge", ID))).toEqual({ kind: "pending_charge", id: ID });
    expect(parsePosCode(encodePosCode("paused_sale", ID))).toEqual({ kind: "paused_sale", id: ID });
  });

  it("tolera el teclado en español del lector (Ñ por ':' y ' por '-') y mayúsculas", () => {
    const es = `NSP1Ñpsñ${ID.replace(/-/g, "'")}`;
    expect(parsePosCode(es)).toEqual({ kind: "paused_sale", id: ID });
    expect(parsePosCode(`nsp1:PC:${ID.toUpperCase()}`)).toEqual({ kind: "pending_charge", id: ID });
    expect(parsePosCode(`  NSP1:pc:${ID}  `)).toEqual({ kind: "pending_charge", id: ID });
  });

  it("rechaza otro prefijo, otra versión, otro tipo o un id inválido", () => {
    expect(parsePosCode(`NSP2:pc:${ID}`)).toBeNull();
    expect(parsePosCode(`ABC1:pc:${ID}`)).toBeNull();
    expect(parsePosCode(`NSP1:xx:${ID}`)).toBeNull();
    expect(parsePosCode(`NSP1:pc:${ID.slice(0, 35)}`)).toBeNull();
    expect(parsePosCode(`NSP1:pc:${ID}0`)).toBeNull();
    expect(parsePosCode(`NSP1:pc:zzzzzzzz-9a4d-4b6f-8e21-7c5d0a9b1e42`)).toBeNull();
    expect(parsePosCode("7790001001234")).toBeNull();
    expect(parsePosCode(`https://ninjapos.ar/?c=NSP1:pc:${ID}`)).toBeNull();
  });

  it("detecta lo que parece un QR interno aunque esté roto (no se busca como producto)", () => {
    expect(looksLikePosCode("NSP1:pc:roto")).toBe(true);
    expect(looksLikePosCode("NSP9Ñps")).toBe(true);
    expect(looksLikePosCode("NSPX123")).toBe(false);
    expect(looksLikePosCode("7790001001234")).toBe(false);
  });

  it("el diagnóstico del lector lo reconoce", () => {
    expect(inferFormat(`NSP1:ps:${ID}`)).toBe("QR de cobro (NinjaSoft)");
    expect(inferFormat("7790001001234")).toBe("EAN-13");
  });
});
