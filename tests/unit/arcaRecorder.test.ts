// Grabador de fixtures de ARCA (FIS-004 · ADR-233): sólo homologación,
// casos que no se pudieron grabar y escritura. Nunca sale a la red: ARCA falso.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HOMO_ENDPOINTS, assertHomologacion, recordFixtures, recordingFetch, type Exchange, type RecorderDeps } from "@/scripts/arca/recorder";
import { dirWriter, isInside, parseArgs } from "@/scripts/arca-record-fixtures.mjs";
import { createFakeArca } from "../fixtures/arca/fakeArca";
import * as F from "../fixtures/arcaSoap";
import { DEFAULT_ENDPOINTS } from "@/supabase/functions/_shared/arca/config";
import { PADRON_ENDPOINTS } from "@/supabase/functions/_shared/arca/padron";

function deps(over: Partial<RecorderDeps> = {}) {
  const files = new Map<string, string>();
  const tickets = new Map();
  const d: RecorderDeps = {
    fetch: createFakeArca().fetch,
    source: "dry-run",
    cuit: "30500000003",
    signTra: () => "CMS-DE-PRUEBA",
    tickets: { get: (s) => tickets.get(s) ?? null, set: (s, t) => void tickets.set(s, t) },
    now: new Date("2026-10-13T13:00:00Z"),
    clear: () => files.clear(),
    write: (n, c) => void files.set(n, c),
    ...over,
  };
  return { d, files, tickets };
}

describe("sólo homologación", () => {
  it("acepta los endpoints de homologación y rechaza producción y cualquier otro host", () => {
    for (const u of Object.values(HOMO_ENDPOINTS)) {
      expect(new URL(u).hostname).toMatch(/homo\.afip\.gov\.ar$/);
      expect(() => assertHomologacion(u)).not.toThrow();
    }
    for (const u of [
      DEFAULT_ENDPOINTS.produccion.wsaa,
      DEFAULT_ENDPOINTS.produccion.wsfe,
      PADRON_ENDPOINTS.produccion,
      "http://wswhomo.afip.gov.ar/wsfev1/service.asmx",
      "https://wswhomo.afip.gov.ar.evil.com/x",
      "http://localhost:8080/wsfe",
      "no es una url",
    ]) {
      expect(() => assertHomologacion(u)).toThrow(/sólo habla con homologación/);
    }
  });

  it("recordingFetch corta antes de salir a la red si la URL es de producción", async () => {
    const inner = vi.fn();
    const log: Exchange[] = [];
    const f = recordingFetch(inner, log);
    await expect(f(DEFAULT_ENDPOINTS.produccion.wsfe, { method: "POST", headers: {}, body: "<x/>" })).rejects.toThrow();
    expect(inner).not.toHaveBeenCalled();
    expect(log).toHaveLength(0);
  });
});

describe("recordFixtures", () => {
  it("con el ticket guardado no hay loginCms que grabar y el resto se graba igual", async () => {
    const { d, files, tickets } = deps();
    tickets.set("wsfe", { token: "T".repeat(40), sign: "S".repeat(40), expirationTime: "2099-01-01T00:00:00-03:00", generationTime: "", destination: null });
    const m = await recordFixtures(d);
    expect(m.skipped.map((s) => s.caso)).toContain("loginCms-wsfe");
    expect(files.has("FECAESolicitar-b-aprobado.xml")).toBe(true);
    expect([...files.values()].join("")).not.toContain("T".repeat(40));
  });

  it("WSAA coe.alreadyAuthenticated sin ticket: graba el fault y saltea WSFE", async () => {
    const fake = createFakeArca();
    fake.enqueue("loginCms", { xml: F.WSAA_FAULT_ALREADY, status: 500 });
    const { d, files } = deps({ fetch: fake.fetch, padronCuit: null });
    const m = await recordFixtures(d);
    expect(files.has("loginCms-wsfe-already.xml")).toBe(true);
    expect(m.skipped.map((s) => s.caso)).toEqual(expect.arrayContaining(["wsfe", "getPersona_v2"]));
    expect(fake.calls.some((c) => c.op === "FECAESolicitar")).toBe(false);
  });

  it("si ARCA no aprueba la B, no se graba ni se consulta y el 10016 sigue", async () => {
    const fake = createFakeArca();
    fake.enqueue("FECAESolicitar", { xml: F.CAE_TRANSITORIO });
    const { d, files } = deps({ fetch: fake.fetch });
    const m = await recordFixtures(d);
    expect(files.has("FECAESolicitar-b-aprobado.xml")).toBe(false);
    expect(files.has("FECompConsultar-b.xml")).toBe(false);
    expect(files.has("FECAESolicitar-rechazo-10016.xml")).toBe(true);
    expect(m.skipped.find((s) => s.caso === "FECAESolicitar-b-aprobado")?.reason).toMatch(/501/);
  });

  it("si no se grabó nada no borra los fixtures existentes", async () => {
    const fake = createFakeArca();
    fake.enqueue("FEDummy", { status: 503, body: "caído" });
    fake.enqueue("loginCms", { status: 503, body: "caído" });
    fake.enqueue("loginCms", { status: 503, body: "caído" });
    const clear = vi.fn();
    const write = vi.fn();
    const { d } = deps({ fetch: fake.fetch, clear, write });
    const m = await recordFixtures(d);
    expect(m.entries).toHaveLength(0);
    expect(clear).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("un 503 de FEDummy queda como no grabado", async () => {
    const fake = createFakeArca();
    fake.enqueue("FEDummy", { status: 503, body: "Service Unavailable" });
    const { d, files } = deps({ fetch: fake.fetch });
    const m = await recordFixtures(d);
    expect(files.has("FEDummy-ok.xml")).toBe(false);
    expect(m.skipped.find((s) => s.caso === "FEDummy-ok")?.reason).toMatch(/http_503/);
  });

  it("los secretos del certificado no llegan a los archivos", async () => {
    const fake = createFakeArca();
    fake.enqueue("FEDummy", { xml: F.FEDUMMY_OK.replace("<AppServer>OK", "<AppServer>OK Ninja Homo Alias") });
    const { d, files } = deps({ fetch: fake.fetch, secrets: ["Ninja Homo Alias"] });
    await recordFixtures(d);
    expect([...files.values()].join("")).not.toContain("Ninja Homo Alias");
  });
});

describe("CLI", () => {
  it("parseArgs", () => {
    expect(parseArgs(["--dry-run", "--pv", "3", "--no-padron"])).toMatchObject({ dryRun: true, pv: 3, padron: false });
    expect(() => parseArgs(["--pv", "0"])).toThrow();
    expect(() => parseArgs(["--out"])).toThrow(/Falta el valor/);
    expect(() => parseArgs(["--prod"])).toThrow(/desconocida/);
  });

  it("dirWriter.clear sólo borra lo que deja el grabador", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arca-writer-"));
    fs.writeFileSync(path.join(dir, "viejo.xml"), "x");
    fs.writeFileSync(path.join(dir, "manifest.json"), "{}");
    fs.writeFileSync(path.join(dir, ".gitkeep"), "");
    const w = dirWriter(dir);
    w.clear();
    w.write("nuevo.xml", "<a/>");
    expect(fs.readdirSync(dir).sort()).toEqual([".gitkeep", "nuevo.xml"]);
  });

  it("dirWriter.clear no borra XML ajenos (carpeta sin manifest)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arca-writer-"));
    fs.writeFileSync(path.join(dir, "ajeno.xml"), "x");
    expect(() => dirWriter(dir).clear()).toThrow(/no son del grabador/);
    expect(fs.existsSync(path.join(dir, "ajeno.xml"))).toBe(true);
  });

  it("isInside detecta rutas dentro del repo", () => {
    const root = path.resolve("/repo");
    expect(isInside(root, path.join(root, "certs", "homo.key"))).toBe(true);
    expect(isInside(root, path.resolve("/otra/homo.key"))).toBe(false);
  });
});
