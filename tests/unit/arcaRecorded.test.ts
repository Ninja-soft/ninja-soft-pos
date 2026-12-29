// =============================================================================
// Fixtures SOAP grabados de ARCA (FIS-004 · ADR-233).
//
// 1) tests/fixtures/arca/recorded/: lo que grabó Lucas en homologación con
//    scripts/arca-record-fixtures.mjs (FIS-005). Vacía → se saltea.
// 2) Semilla sintética: el mismo grabador contra el ARCA falso, en una carpeta
//    temporal. Corre siempre y prueba el camino completo (grabar → sanear →
//    escribir → parsear).
// Cada archivo se parsea con wsaa.ts, wsfe.ts y padron.ts y se compara contra
// lo que dice el XML y contra el caso que se quiso grabar.
// =============================================================================
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recordFixtures, type Manifest, type ManifestEntry } from "@/scripts/arca/recorder";
import { createFakeArca } from "../fixtures/arca/fakeArca";
import { TOKEN_PLACEHOLDER, findLeaks, isFakeCuit } from "../fixtures/arca/sanitize";
import { parseLoginCmsResponse } from "@/supabase/functions/_shared/arca/wsaa";
import {
  parseCaeaGrant,
  parseFECAESolicitar,
  parseFECompConsultar,
  parseFECompUltimoAutorizado,
  parseFEDummy,
  parseParam,
} from "@/supabase/functions/_shared/arca/wsfe";
import { parsePersonaV2 } from "@/supabase/functions/_shared/arca/padron";
import { rawAll } from "@/supabase/functions/_shared/arca/xml";

const RECORDED = path.resolve(__dirname, "../fixtures/arca/recorded");

function readManifest(dir: string): Manifest | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as Manifest;
  } catch {
    return null;
  }
}

const count = (xml: string, tag: string) => rawAll(xml, tag).length;
const codes = (m: { code: string }[]) => m.map((x) => x.code);

/** Chequeos de un archivo grabado; `all` para cruzar casos (Consultar vs CAE). */
function checkEntry(dir: string, e: ManifestEntry, all: ManifestEntry[]) {
  const res = fs.readFileSync(path.join(dir, e.file), "utf8");
  const req = fs.readFileSync(path.join(dir, e.request), "utf8");
  expect(res.length).toBeGreaterThan(0);
  expect(findLeaks(res), `${e.file} sin sanear`).toEqual([]);
  expect(findLeaks(req), `${e.request} sin sanear`).toEqual([]);
  expect(e.file).toBe(`${e.op}-${e.caso}.xml`);

  switch (e.parser) {
    case "wsaa": {
      const r = parseLoginCmsResponse(res);
      if (e.caso.endsWith("-already") || e.caso.endsWith("-fault")) {
        expect(r.ok).toBe(false);
        if (!r.ok && e.caso.endsWith("-already")) expect(r.code).toMatch(/alreadyAuthenticated/i);
      } else {
        expect(r.ok).toBe(true);
        if (r.ok) {
          expect(r.ticket.token).toBe(TOKEN_PLACEHOLDER);
          expect(Number.isFinite(new Date(r.ticket.expirationTime).getTime())).toBe(true);
          expect(new Date(r.ticket.expirationTime).getTime()).toBeGreaterThan(new Date(r.ticket.generationTime).getTime());
        }
      }
      break;
    }
    case "FEDummy": {
      const r = parseFEDummy(res);
      expect([r.app, r.db, r.auth].every((x) => typeof x === "string" && x.length > 0)).toBe(true);
      break;
    }
    case "FECompUltimoAutorizado": {
      const r = parseFECompUltimoAutorizado(res);
      expect(r.errors).toEqual([]);
      expect(r.nro).toBeGreaterThanOrEqual(0);
      break;
    }
    case "FECAESolicitar": {
      const r = parseFECAESolicitar(res);
      expect(r.observaciones).toHaveLength(count(res, "Obs"));
      expect(r.errors).toHaveLength(count(res, "Err"));
      if (e.caso === "b-aprobado" || e.caso === "a-aprobado") {
        expect(r.resultado).toBe("A");
        expect(r.cae).toMatch(/^\d{14}$/);
        expect(r.caeVto).toMatch(/^\d{8}$/);
        expect(r.cbteDesde).toBe(e.meta?.nro);
      } else if (e.caso === "rechazo-10016") {
        expect([...codes(r.errors), ...codes(r.observaciones)]).toContain("10016");
        expect(r.cae).toBeNull();
      } else if (e.caso === "a-observaciones") {
        expect(r.observaciones.length).toBeGreaterThan(0);
        expect(r.observaciones.every((o) => o.code && o.msg)).toBe(true);
      } else {
        expect(r.resultado).toBe("R");
      }
      break;
    }
    case "FECompConsultar": {
      const r = parseFECompConsultar(res);
      expect(r.found).toBe(true);
      expect(r.cae).toMatch(/^\d{14}$/);
      // El CAE consultado es el mismo que dio FECAESolicitar (el saneador mapea igual en toda la sesión).
      const emitted = all.find((x) => x.op === "FECAESolicitar" && x.meta?.nro === e.meta?.nro && x.meta?.tipo === e.meta?.tipo);
      if (emitted) {
        const cae = parseFECAESolicitar(fs.readFileSync(path.join(dir, emitted.file), "utf8"));
        expect(r.cae).toBe(cae.cae);
        expect(r.impTotal).toBe(121);
      }
      break;
    }
    case "FEParamGetPtosVenta":
    case "FEParamGetTiposIva": {
      const table = e.parser === "FEParamGetPtosVenta" ? "ptos_venta" : "tipos_iva";
      const r = parseParam(table, res);
      expect(r.items).toHaveLength(count(res, table === "ptos_venta" ? "PtoVenta" : "IvaTipo"));
      expect(r.items.length + r.errors.length).toBeGreaterThan(0);
      if (table === "tipos_iva" && r.items.length) expect(r.items.map((i) => i.id)).toContain("5");
      break;
    }
    case "FECAEAConsultar": {
      const r = parseCaeaGrant(res);
      if (r.caea) {
        expect(r.caea).toMatch(/^\d{14}$/);
        expect(r.orden).toBe(e.meta?.orden);
        expect(Number(r.fchTopeInf)).toBeGreaterThan(Number(r.fchVigHasta));
      } else {
        expect(r.errors.length).toBeGreaterThan(0);
      }
      break;
    }
    case "padron": {
      const r = parsePersonaV2(res);
      if (e.caso === "persona") {
        expect(r.status).toBe("ok");
        if (r.status === "ok") {
          expect(isFakeCuit(r.persona.cuit)).toBe(true);
          expect(r.persona.razon_social).toMatch(/SANEAD/);
        }
      } else {
        expect(r.status).not.toBe("ok");
      }
      break;
    }
    default:
      throw new Error(`parser desconocido: ${String(e.parser)}`);
  }
}

function checkDir(dir: string, m: Manifest) {
  const listed = new Set(m.entries.flatMap((e) => [e.file, e.request]));
  const onDisk = fs.readdirSync(dir).filter((f) => f.endsWith(".xml"));
  expect(onDisk.filter((f) => !listed.has(f)), "archivos que no están en el manifest").toEqual([]);
  // El manifest tampoco puede traer datos sensibles.
  expect(findLeaks(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"))).toEqual([]);
}

// --- 1) grabados en homologación ----------------------------------------------------
const recorded = readManifest(RECORDED);
describe("fixtures grabados en homologación (tests/fixtures/arca/recorded)", () => {
  if (!recorded || recorded.entries.length === 0) {
    it.skip("sin fixtures grabados: correr node scripts/arca-record-fixtures.mjs con el certificado de homologación (FIS-005, docs/33 §7)", () => {});
    return;
  }
  it("manifest y carpeta coinciden, sin datos sensibles", () => checkDir(RECORDED, recorded));
  for (const e of recorded.entries) {
    it(`${e.file} parsea y coincide con lo esperado`, () => checkEntry(RECORDED, e, recorded.entries));
  }
});

// --- 2) semilla sintética (dry-run del grabador) --------------------------------------
const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), "arca-recorded-seed-"));
const seed = await recordFixtures({
  fetch: createFakeArca().fetch,
  source: "dry-run",
  cuit: "30500000003",
  signTra: () => "CMS-DE-PRUEBA",
  tickets: (() => {
    const m = new Map();
    return { get: (s: string) => m.get(s) ?? null, set: (s: string, t: unknown) => void m.set(s, t) };
  })(),
  now: new Date("2026-10-13T13:00:00Z"),
  clear: () => {},
  write: (name, content) => fs.writeFileSync(path.join(seedDir, name), content),
});

describe("semilla sintética (dry-run del grabador contra el ARCA falso)", () => {
  it("graba los casos de la tarjeta y deja el 501 como sintético", () => {
    const files = seed.entries.map((e) => e.file);
    expect(files.length).toBeGreaterThanOrEqual(10);
    expect(files).toEqual(
      expect.arrayContaining([
        "FEDummy-ok.xml",
        "loginCms-wsfe.xml",
        "FECompUltimoAutorizado-b.xml",
        "FECAESolicitar-b-aprobado.xml",
        "FECAESolicitar-a-observaciones.xml",
        "FECAESolicitar-rechazo-10016.xml",
        "FECompConsultar-b.xml",
        "FEParamGetPtosVenta-lista.xml",
        "FEParamGetTiposIva-lista.xml",
        "FECAEAConsultar-quincena.xml",
        "getPersona_v2-persona.xml",
      ]),
    );
    expect(seed.skipped.map((s) => s.caso)).toContain("FECAESolicitar-error-501");
    expect(seed.source).toBe("dry-run");
  });
  it("manifest y carpeta coinciden, sin datos sensibles", () => checkDir(seedDir, seed));
  for (const e of seed.entries) {
    it(`${e.file} parsea y coincide con lo esperado`, () => checkEntry(seedDir, e, seed.entries));
  }
});
