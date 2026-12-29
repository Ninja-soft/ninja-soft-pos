// Saneador de los SOAP grabados de ARCA (FIS-004 · ADR-233). Los valores
// "reales" de acá son inventados: hacen de token, sign, CUIT y nombres que
// devolvería ARCA, para probar que no sobreviven al saneador.
import { describe, expect, it } from "vitest";
import * as F from "../fixtures/arcaSoap";
import * as P from "../fixtures/padronA5";
import {
  ARCA_CUIT,
  CMS_PLACEHOLDER,
  SIGN_PLACEHOLDER,
  TOKEN_PLACEHOLDER,
  createSanitizer,
  cuitCheckDigit,
  fakeCuit,
  findLeaks,
  isFakeCuit,
  isValidCuit,
  shiftDateValue,
} from "../fixtures/arca/sanitize";
import { parseLoginCmsResponse, buildLoginCms } from "@/supabase/functions/_shared/arca/wsaa";
import {
  buildFECAESolicitar,
  parseFECAESolicitar,
  parseFECompConsultar,
  parseCaeaGrant,
  parseParam,
} from "@/supabase/functions/_shared/arca/wsfe";
import { buildGetPersonaV2, parsePersonaV2 } from "@/supabase/functions/_shared/arca/padron";

const REAL_CUIT = "20123456786"; // inventada, con dígito verificador válido
const RECEPTOR = "30712345671";
const TOKEN = "PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiIHN0YW5kYWxvbmU9InllcyI/Pgo8c3NvIHZlcnNpb249IjIuMCI+";
const SIGN = "bWkgZmlybWEgZGUgcHJ1ZWJh+/=";
const recordedAt = new Date("2026-12-27T15:00:00Z");
const sanitizer = () => createSanitizer({ emitterCuit: REAL_CUIT, recordedAt });

describe("CUIT del saneador", () => {
  it("las falsas son válidas, distintas y reconocibles", () => {
    expect(fakeCuit(0)).toBe("20000000001");
    expect(fakeCuit(1)).toBe("20000000028");
    const many = Array.from({ length: 30 }, (_, i) => fakeCuit(i));
    expect(new Set(many).size).toBe(30);
    for (const c of many) {
      expect(isValidCuit(c)).toBe(true);
      expect(isFakeCuit(c)).toBe(true);
    }
    expect(isValidCuit(REAL_CUIT)).toBe(true);
    expect(isFakeCuit(REAL_CUIT)).toBe(false);
    expect(isValidCuit("20123456780")).toBe(false);
    expect(cuitCheckDigit("2000000001")).toBeNull(); // resto 1: no hay CUIT con esa base
  });
});

describe("sanitize", () => {
  it("WSAA: token y sign del ticket (XML escapado), CUIT y CN del certificado", () => {
    const raw = F.WSAA_LOGIN_OK().replace("20378923450", REAL_CUIT).replace("ninjaposhomo", "mi-alias-real");
    const s = sanitizer();
    const out = s.sanitize(raw);
    for (const v of [TOKEN, SIGN, REAL_CUIT, "mi-alias-real"]) expect(out).not.toContain(v);
    expect(out).toContain(ARCA_CUIT); // la de ARCA es pública
    expect(findLeaks(out)).toEqual([]);
    expect(() => s.assertClean(out)).not.toThrow();
    const r = parseLoginCmsResponse(out);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.ticket.token).toBe(TOKEN_PLACEHOLDER);
      expect(r.ticket.sign).toBe(SIGN_PLACEHOLDER);
      expect(r.ticket.destination).toContain("CUIT 20000000001");
    }
  });

  it("request de WSAA: el CMS no queda", () => {
    const out = sanitizer().sanitize(buildLoginCms("MIIC" + "A".repeat(200)));
    expect(out).toContain(`>${CMS_PLACEHOLDER}<`);
    expect(out).not.toContain("MIIC");
    expect(findLeaks(out)).toEqual([]);
  });

  it("request de WSFE: Token, Sign, CUIT del emisor y del receptor", () => {
    const xml = buildFECAESolicitar({ token: TOKEN, sign: SIGN, cuit: REAL_CUIT }, 1, 1, {
      ImpTotal: 121,
      ImpTotConc: 0,
      ImpNeto: 100,
      ImpOpEx: 0,
      ImpTrib: 0,
      ImpIVA: 21,
      Iva: [{ Id: 5, BaseImp: 100, Importe: 21 }],
      Tributos: [],
      Concepto: 1,
      DocTipo: 80,
      DocNro: RECEPTOR,
      CbteDesde: 8,
      CbteHasta: 8,
      CbteFch: "20261227",
      MonId: "PES",
      MonCotiz: 1,
      CondicionIVAReceptorId: 1,
    });
    const s = sanitizer();
    const out = s.sanitize(xml);
    for (const v of [TOKEN, SIGN, REAL_CUIT, RECEPTOR]) expect(out).not.toContain(v);
    expect(out).toContain("<ar:Cuit>20000000001</ar:Cuit>");
    const doc = out.match(/<ar:DocNro>(\d+)</)?.[1] ?? "";
    expect(isFakeCuit(doc)).toBe(true);
    expect(doc).not.toBe("20000000001");
    expect(out).toContain("<ar:CbteFch>20260127</ar:CbteFch>");
    expect(() => s.assertClean(out)).not.toThrow();
  });

  it("la misma CUIT y el mismo CAE dan el mismo reemplazo en toda la sesión", () => {
    const s = sanitizer();
    const cae = s.sanitize(F.CAE_APROBADO(15, "76499999999999").replace("30500000003", REAL_CUIT));
    const cons = s.sanitize(F.CONSULTA(15, "76499999999999", "121"));
    const a = parseFECAESolicitar(cae);
    const c = parseFECompConsultar(cons);
    expect(a.cae).toMatch(/^\d{14}$/);
    expect(a.cae).not.toBe("76499999999999");
    expect(c.cae).toBe(a.cae);
    expect(cae).toContain("<Cuit>20000000001</Cuit>");
    expect(cae + cons).not.toContain("76499999999999");
  });

  it("CUIT con guiones y DNI en DocNro", () => {
    const out = sanitizer().sanitize(`<Msg>La CUIT 20-12345678-6 no corresponde</Msg><DocNro>23456789</DocNro>`);
    expect(out).not.toContain("20-12345678-6");
    expect(out).toContain("20-00000000-1");
    expect(out).toContain("<DocNro>12345678</DocNro>");
  });

  it("fechas: corre los meses hasta enero de 2026 y no toca las de catálogo", () => {
    expect(shiftDateValue("20261227", -11)).toBe("20260127");
    expect(shiftDateValue("20270106", -11)).toBe("20260206");
    expect(shiftDateValue("20261231101501", -10)).toBe("20260228101501"); // día ajustado al mes
    expect(shiftDateValue("202612", -11)).toBe("202601");
    expect(shiftDateValue("2026-12-27T10:15:01.1234567-03:00", -11)).toBe("2026-01-27T10:15:01.1234567-03:00");
    expect(shiftDateValue("NULL", -11)).toBe("NULL");

    const s = sanitizer();
    expect(s.deltaMonths).toBe(-11);
    const caea = parseCaeaGrant(s.sanitize(F.CAEA_CONSULTA(202612, 2)));
    expect(caea.periodo).toBe(202601);
    expect(caea.fchVigDesde).toBe("20251116"); // el fixture es de octubre: corre igual

    const iva = parseParam("tipos_iva", s.sanitize(F.TIPOS_IVA));
    expect(iva.items[0]?.desde).toBe("20090220");
  });

  it("padrón: razón social, domicilio y CUIT", () => {
    const raw = P.RI_JURIDICA;
    const s = sanitizer();
    const out = s.sanitize(raw);
    for (const v of ["ACME", "MITRE 123", "ROSARIO", RECEPTOR]) expect(out).not.toContain(v);
    expect(findLeaks(out)).toEqual([]);
    const r = parsePersonaV2(out);
    expect(r.status).toBe("ok");
    if (r.status === "ok") {
      expect(isFakeCuit(r.persona.cuit)).toBe(true);
      expect(r.persona.razon_social).toBe("RAZON SOCIAL SANEADA");
      expect(r.persona.iva_condition).toBe("responsable_inscripto");
    }
    const req = s.sanitize(buildGetPersonaV2({ token: TOKEN, sign: SIGN, cuitRepresentada: REAL_CUIT }, RECEPTOR));
    expect(req).not.toContain(TOKEN);
    expect(req).toContain("<idPersona>");
    expect(findLeaks(req)).toEqual([]);
  });

  it("tags con mayúscula inicial, numeroDocumento y cn= en minúscula", () => {
    const raw = `<Nombre>JUANA</Nombre><RazonSocial>PEREZ SRL</RazonSocial><numeroDocumento>23456789</numeroDocumento><destination>SERIALNUMBER=CUIT ${REAL_CUIT}, cn=alias-real</destination>`;
    expect(findLeaks(raw)).toEqual(expect.arrayContaining(["nombre", "dni", "cn", "cuit"]));
    const out = sanitizer().sanitize(raw);
    for (const v of ["JUANA", "PEREZ SRL", "23456789", "alias-real", REAL_CUIT]) expect(out).not.toContain(v);
    expect(findLeaks(out)).toEqual([]);
  });

  it("findLeaks marca credenciales fuera de sus tags", () => {
    expect(findLeaks(`<Msg>${TOKEN}</Msg>`)).toContain("base64");
    expect(findLeaks(`<Msg>${"QUJD".repeat(20)}</Msg>`)).toContain("base64");
  });

  it("secretos extra (CN del certificado) no quedan en ningún lado", () => {
    const s = createSanitizer({ emitterCuit: REAL_CUIT, recordedAt, secrets: ["Ninja Pos Homologacion"] });
    const out = s.sanitize(`<Msg>Certificado Ninja Pos Homologacion vencido</Msg>`);
    expect(out).not.toContain("Ninja Pos Homologacion");
  });
});

describe("assertClean / findLeaks", () => {
  it("detectan lo que quedó sin sanear y no muestran el valor", () => {
    const s = sanitizer();
    s.sanitize(F.CAE_APROBADO(1).replace("30500000003", REAL_CUIT)); // la sesión conoce los originales
    const sucio = buildFECAESolicitar({ token: TOKEN, sign: SIGN, cuit: REAL_CUIT }, 1, 6, {
      ImpTotal: 121,
      ImpTotConc: 0,
      ImpNeto: 100,
      ImpOpEx: 0,
      ImpTrib: 0,
      ImpIVA: 21,
      Iva: [],
      Tributos: [],
      Concepto: 1,
      DocTipo: 99,
      DocNro: "0",
      CbteDesde: 1,
      CbteHasta: 1,
      CbteFch: "20261227",
      MonId: "PES",
      MonCotiz: 1,
    });
    expect(findLeaks(sucio).sort()).toEqual(["base64", "cuit", "sign", "token"]);
    let msg = "";
    try {
      s.assertClean(sucio);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/sin sanear/);
    for (const v of [TOKEN, SIGN, REAL_CUIT]) expect(msg).not.toContain(v);
    expect(findLeaks(F.WSAA_LOGIN_OK())).toEqual(expect.arrayContaining(["token", "sign", "cuit"]));
    expect(findLeaks(P.RI_JURIDICA)).toEqual(expect.arrayContaining(["cuit", "nombre"]));
    expect(findLeaks(F.CAE_APROBADO(1))).toEqual(expect.arrayContaining(["cae"]));
  });
});
