// Runner de N comprobantes consecutivos en homologación (FIS-006 · ADR-241).
// Nunca sale a la red: ARCA falso en proceso (tests/fixtures/arca/fakeArca.ts).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  KINDS_BY_EMISOR,
  buildFactura,
  buildPlan,
  percentile,
  reportMarkdown,
  runHomologacion,
  scrubText,
  type RunnerDeps,
} from "@/scripts/arca/runner";
import { HOMO_HOSTS } from "@/scripts/arca/recorder";
import { wsfeTimeoutsFromArgs } from "@/scripts/arca/chaos";
import { parseArgs, reportBase, writeReport } from "@/scripts/arca-homo-runner.mjs";
import { createFakeArca, type FakeArca } from "../fixtures/arca/fakeArca";
import * as F from "../fixtures/arcaSoap";
import { breakdownCloses, scaleBreakdown } from "@/supabase/functions/_shared/arca/comprobante";

const NOW = new Date("2026-12-15T15:00:00Z");

function deps(over: Partial<RunnerDeps> = {}, fake: FakeArca = createFakeArca({ approveA: true, echoConsulta: true })) {
  const tickets = new Map();
  const d: RunnerDeps = {
    fetch: fake.fetch,
    source: "dry-run",
    cuit: "30500000003",
    signTra: () => "CMS-DE-PRUEBA",
    tickets: { get: (s) => tickets.get(s) ?? null, set: (s, t) => void tickets.set(s, t) },
    count: 100,
    now: () => NOW,
    sleep: async () => {},
    retryDelayMs: 0,
    emitTimeoutMs: 50,
    queryTimeoutMs: 50,
    ...over,
  };
  return { d, fake };
}

const solicitudes = (fake: FakeArca) => fake.calls.filter((c) => c.op === "FECAESolicitar");

describe("corrida contra el ARCA falso", () => {
  it("100 de 100 consecutivos, con todos los casos de la tarjeta", async () => {
    const { d, fake } = deps();
    const r = await runHomologacion(d);
    expect(r.summary).toBe("100/100 consecutivos");
    expect(r.consecutive).toBe(true);
    expect(r.approved).toBe(100);
    expect(r.stopped).toBeNull();
    expect(new Set(r.items.map((i) => i.case))).toEqual(new Set(KINDS_BY_EMISOR.ri));
    // Cada serie: del último previo + 1, sin huecos, y ARCA termina donde terminó el runner.
    for (const s of r.series) {
      const nros = r.items.filter((i) => i.tipo === s.tipo).map((i) => i.nro);
      expect(nros).toEqual(Array.from({ length: s.count }, (_, k) => s.before + 1 + k));
      expect(s.after).toBe(s.to);
    }
    expect(r.series.map((s) => s.tipo).sort((a, b) => a - b)).toEqual([1, 3, 6, 8]);
    // Último + CAE + consulta por comprobante (más el cierre por serie).
    expect(solicitudes(fake)).toHaveLength(100);
    expect(fake.calls.filter((c) => c.op === "FECompConsultar")).toHaveLength(100);
    expect(fake.calls.filter((c) => c.op === "FECompUltimoAutorizado")).toHaveLength(100 + r.series.length);
  });

  it("sólo habla con homologación y el reporte no lleva CUIT, token ni sign", async () => {
    const { d, fake } = deps({ count: 20 });
    const r = await runHomologacion(d);
    for (const c of fake.calls) expect(HOMO_HOSTS.has(new URL(c.url).hostname)).toBe(true);
    const out = JSON.stringify(r) + reportMarkdown(r);
    expect(out).not.toContain("30500000003");
    expect(out).not.toMatch(/<token>|<sign>|CMS-DE-PRUEBA/i);
  });

  it("las NC acreditan una factura previa del lote con CbtesAsoc y no más que su total", async () => {
    const { d, fake } = deps({ count: 40 });
    const r = await runHomologacion(d);
    const ncs = r.items.filter((i) => i.case === "nc_parcial" || i.case === "nc_total");
    expect(ncs.length).toBeGreaterThan(0);
    const reqs = solicitudes(fake);
    for (const nc of ncs) {
      const orig = r.items.find((i) => i.tipo === nc.asoc!.tipo && i.nro === nc.asoc!.nro)!;
      expect(orig.idx).toBeLessThan(nc.idx);
      expect(nc.tipo).toBe(orig.tipo === 1 ? 3 : 8);
      if (nc.case === "nc_total") expect(nc.total).toBe(orig.total);
      else expect(nc.total).toBeLessThan(orig.total);
      const body = reqs[nc.idx]!.body;
      expect(body).toContain(`<ar:CbteAsoc><ar:Tipo>${orig.tipo}</ar:Tipo><ar:PtoVta>1</ar:PtoVta><ar:Nro>${orig.nro}</ar:Nro>`);
    }
    // Cada factura se acredita a lo sumo una vez.
    const keys = ncs.map((n) => `${n.asoc!.tipo}-${n.asoc!.nro}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("servicios lleva concepto 2 y fechas; la B identificada, DNI y total sobre el tope", async () => {
    const { d, fake } = deps({ count: 9 });
    const r = await runHomologacion(d);
    const reqs = solicitudes(fake);
    const serv = r.items.find((i) => i.case === "servicios")!;
    expect(reqs[serv.idx]!.body).toMatch(/<ar:Concepto>2<\/ar:Concepto>.*<ar:FchServDesde>20261201<\/ar:FchServDesde><ar:FchServHasta>20261215<\/ar:FchServHasta><ar:FchVtoPago>20261215<\/ar:FchVtoPago>/);
    const ident = r.items.find((i) => i.case === "cf_identificado")!;
    expect(ident.total).toBeGreaterThanOrEqual(10_000_000);
    expect(reqs[ident.idx]!.body).toContain("<ar:DocTipo>96</ar:DocTipo><ar:DocNro>20111222</ar:DocNro>");
    const perc = r.items.find((i) => i.case === "percepcion_iibb")!;
    expect(reqs[perc.idx]!.body).toMatch(/<ar:Tributo><ar:Id>7<\/ar:Id>/);
    const internos = r.items.find((i) => i.case === "internos")!;
    expect(reqs[internos.idx]!.body).toMatch(/<ar:Tributo><ar:Id>4<\/ar:Id>/);
    const ex = r.items.find((i) => i.case === "exento_no_gravado")!;
    expect(reqs[ex.idx]!.body).not.toContain("<ar:ImpOpEx>0.00</ar:ImpOpEx>");
    expect(reqs[ex.idx]!.body).not.toContain("<ar:ImpTotConc>0.00</ar:ImpTotConc>");
  });

  it("monotributo: sólo C (Factura C y NC C)", async () => {
    const { d } = deps({ count: 30, emisor: "monotributo" });
    const r = await runHomologacion(d);
    expect(r.summary).toBe("30/30 consecutivos");
    expect(new Set(r.items.map((i) => i.tipo))).toEqual(new Set([11, 13]));
  });
});

describe("reintentos y reconciliación", () => {
  it("un 10016 inyectado se reconcilia con el último autorizado y sigue", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    fake.enqueue("FECAESolicitar", { xml: F.CAE_NUMERACION });
    const { d } = deps({}, fake);
    const r = await runHomologacion(d);
    expect(r.summary).toBe("100/100 consecutivos");
    expect(r.retries.numbering).toBe(1);
    expect(r.items[0]!.retries).toBe(1);
    expect(solicitudes(fake)).toHaveLength(101);
  });

  it("un 501 se reintenta con el mismo número", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    fake.enqueue("FECAESolicitar", { xml: F.CAE_TRANSITORIO });
    const { d } = deps({ count: 10 }, fake);
    const r = await runHomologacion(d);
    expect(r.consecutive).toBe(true);
    expect(r.retries.transient).toBe(1);
  });

  it("timeout sin autorización: consulta, no lo encuentra y reusa el número", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    fake.enqueue("FECAESolicitar", { timeout: true });
    const { d } = deps({ count: 10 }, fake);
    const r = await runHomologacion(d);
    expect(r.consecutive).toBe(true);
    expect(r.retries.transport).toBe(1);
    const nros = solicitudes(fake).slice(0, 2).map((c) => c.body.match(/<ar:CbteDesde>(\d+)</)![1]);
    expect(nros).toEqual(["1", "1"]);
  });

  it("timeout con ARCA que sí lo autorizó: se reconcilia con FECompConsultar sin duplicar", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    // El fetch deja pasar el pedido (ARCA autoriza) y después no contesta.
    let first = true;
    const fetch: RunnerDeps["fetch"] = async (url, init) => {
      const r = await fake.fetch(url, init);
      if (first && init.headers.SOAPAction?.includes("FECAESolicitar")) {
        first = false;
        return { status: 504, text: async () => "gateway timeout" };
      }
      return r;
    };
    const { d } = deps({ count: 10, fetch }, fake);
    const r = await runHomologacion(d);
    expect(r.consecutive).toBe(true);
    expect(r.retries.reconciled).toBe(1);
    expect(r.items[0]!.reconciled).toBe(true);
    expect(solicitudes(fake)).toHaveLength(10);
  });

  it("timeout y ARCA lo autoriza después de la consulta: se reconcilia como propio, no como otro proceso", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    let first = true;
    const fetch: RunnerDeps["fetch"] = async (url, init) => {
      const r = await fake.fetch(url, init);
      if (first && init.headers.SOAPAction?.includes("FECAESolicitar")) {
        first = false;
        // La primera consulta todavía no lo ve.
        fake.enqueue("FECompConsultar", { xml: F.ULTIMO_ERR("602", "No existen datos") });
        return { status: 504, text: async () => "gateway timeout" };
      }
      return r;
    };
    const { d } = deps({ count: 10, fetch }, fake);
    const r = await runHomologacion(d);
    expect(r.summary).toBe("10/10 consecutivos");
    expect(r.items[0]).toMatchObject({ nro: 1, reconciled: true, msSolicitar: -1 });
    expect(solicitudes(fake)).toHaveLength(10);
  });

  it("--chaos: timeouts cortos de FIS-008 y un timeout con commit se reconcilia sin duplicar", async () => {
    const t = wsfeTimeoutsFromArgs(["--count", "5", "--chaos", "--chaos-emit-ms=60"]);
    expect(t).toMatchObject({ chaos: true, emitTimeoutMs: 60 });
    expect(parseArgs(["--chaos", "--chaos-emit-ms=60"]).chaos).toBe(true);
    expect(() => parseArgs(["--chaos-emit-ms", "60"])).toThrow(/--chaos-emit-ms=N/);
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    fake.enqueue("FECAESolicitar", { timeout: true, commit: true });
    const { d } = deps({ count: 5, chaos: true, emitTimeoutMs: t.emitTimeoutMs, queryTimeoutMs: t.queryTimeoutMs }, fake);
    const r = await runHomologacion(d);
    expect(r.summary).toBe("5/5 consecutivos");
    expect(r.chaos).toBe(true);
    expect(r.retries.reconciled).toBe(1);
    expect(solicitudes(fake)).toHaveLength(5);
    expect(reportMarkdown(r)).toContain("modo caos");
  });

  it("sin respuesta más allá de los reintentos: corta como transporte", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    for (let i = 0; i < 5; i++) fake.enqueue("FECAESolicitar", { status: 503, body: "down" });
    const { d } = deps({ count: 5, maxRetries: 2 }, fake);
    const r = await runHomologacion(d);
    expect(r.consecutive).toBe(false);
    expect(r.stopped?.kind).toBe("transporte");
    expect(r.approved).toBe(0);
  });
});

describe("cortes", () => {
  it("un rechazo de datos corta con el motivo", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    const { d } = deps({ count: 10 }, fake);
    // Las primeras 3 pasan; la cuarta vuelve rechazada.
    const fetch: RunnerDeps["fetch"] = async (url, init) => {
      if (init.headers.SOAPAction?.includes("FECAESolicitar") && solicitudes(fake).length === 3) {
        fake.enqueue("FECAESolicitar", { xml: F.CAE_ERR("10048", "El campo ImpTotal no se corresponde con la suma de los importes") });
      }
      return fake.fetch(url, init);
    };
    const r = await runHomologacion({ ...d, fetch });
    expect(r.approved).toBe(3);
    expect(r.consecutive).toBe(false);
    expect(r.stopped).toMatchObject({ idx: 3, stage: "FECAESolicitar", kind: "rechazo" });
    expect(r.stopped!.codes.map((c) => c.code)).toEqual(["10048"]);
    expect(r.stopped!.reason).toContain("10048");
    expect(r.summary).toMatch(/^CORTÓ en 3\/10: ARCA rechazó/);
    expect(reportMarkdown(r)).toContain("## Corte");
  });

  it("un rechazo con observaciones (resultado R) corta", async () => {
    // Sin approveA el falso rechaza la Factura A con observaciones.
    const { d } = deps({ count: 5 }, createFakeArca({ echoConsulta: true }));
    const r = await runHomologacion(d);
    expect(r.approved).toBe(2);
    expect(r.stopped).toMatchObject({ case: "a_ri", kind: "rechazo" });
    expect(r.stopped!.codes.map((c) => c.code)).toEqual(["10013", "10242"]);
  });

  it("un error de configuración (600) corta sin reintentar", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    fake.enqueue("FECAESolicitar", { xml: F.CAE_ERR("600", "ValidacionDeToken: No aparecio CUIT en lista de relaciones") });
    const { d } = deps({ count: 3 }, fake);
    const r = await runHomologacion(d);
    expect(r.stopped).toMatchObject({ kind: "configuracion", stage: "FECAESolicitar" });
    expect(solicitudes(fake)).toHaveLength(1);
  });

  it("si otro proceso emite en la serie, corta como integración", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    const fetch: RunnerDeps["fetch"] = async (url, init) => {
      if (init.headers.SOAPAction?.includes("FECompUltimoAutorizado") && solicitudes(fake).length === 4) fake.last.set("1-6", (fake.last.get("1-6") ?? 0) + 1);
      return fake.fetch(url, init);
    };
    const { d } = deps({ count: 20, mix: ["cf"], fetch }, fake);
    const r = await runHomologacion(d);
    expect(r.approved).toBe(4);
    expect(r.stopped).toMatchObject({ kind: "integracion", stage: "FECompUltimoAutorizado" });
  });

  it("una diferencia con FECompConsultar corta", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    fake.enqueue("FECompConsultar", { xml: F.CONSULTA(1, "76410000000001", "999.99") });
    const { d } = deps({ count: 3 }, fake);
    const r = await runHomologacion(d);
    expect(r.approved).toBe(0);
    expect(r.stopped).toMatchObject({ stage: "FECompConsultar", kind: "integracion" });
    expect(r.stopped!.reason).toContain("total 999.99");
  });

  it("WSAA con un TA ya emitido que no está guardado: corta y explica", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    fake.enqueue("loginCms", { xml: F.WSAA_FAULT_ALREADY, status: 500 });
    const { d } = deps({ count: 3 }, fake);
    const r = await runHomologacion(d);
    expect(r.stopped).toMatchObject({ stage: "WSAA", kind: "configuracion" });
    expect(solicitudes(fake)).toHaveLength(0);
  });

  it("con un ticket vigente guardado no pide otro a WSAA", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    const { d } = deps({ count: 2 }, fake);
    d.tickets.set("wsfe", { token: "T", sign: "S", generationTime: "", expirationTime: "2026-12-16T00:00:00Z", destination: null });
    const r = await runHomologacion(d);
    expect(r.consecutive).toBe(true);
    expect(fake.calls.some((c) => c.op === "loginCms")).toBe(false);
  });
});

describe("plan determinístico", () => {
  it("la misma semilla da el mismo plan y otra semilla otro", () => {
    const a = buildPlan({ count: 100, seed: 7, emisor: "ri" });
    expect(buildPlan({ count: 100, seed: 7, emisor: "ri" })).toEqual(a);
    expect(buildPlan({ count: 100, seed: 8, emisor: "ri" })).not.toEqual(a);
  });

  it("los primeros casos recorren la mezcla y las NC apuntan a facturas previas, una vez cada una", () => {
    const plan = buildPlan({ count: 100, seed: 1, emisor: "ri" });
    expect(plan.slice(0, 9).map((p) => p.kind)).toEqual(KINDS_BY_EMISOR.ri);
    const used = new Set<number>();
    for (const p of plan.filter((x) => x.asocIdx != null)) {
      const orig = plan[p.asocIdx!]!;
      expect(orig.idx).toBeLessThan(p.idx);
      expect(orig.kind.startsWith("nc")).toBe(false);
      expect(p.letter).toBe(orig.letter);
      expect(used.has(orig.idx)).toBe(false);
      used.add(orig.idx);
    }
  });

  it("una NC sin factura previa pasa a ser factura a consumidor final", () => {
    const plan = buildPlan({ count: 3, seed: 1, emisor: "ri", mix: ["nc_total"] });
    expect(plan.map((p) => p.kind)).toEqual(["cf", "nc_total", "cf"]);
  });

  it("rechaza casos que no aplican al emisor", () => {
    expect(() => buildPlan({ count: 3, seed: 1, emisor: "monotributo", mix: ["a_ri"] })).toThrow(/no aplica/);
  });

  it("los importes de todos los casos cierran como exige ARCA", () => {
    for (const emisor of ["ri", "monotributo"] as const) {
      for (const p of buildPlan({ count: 300, seed: 3, emisor })) {
        if (p.kind.startsWith("nc")) continue;
        const b = buildFactura(p, { receptorCuitA: "30500000003", dni: "20111222", cfThreshold: 10_000_000 }, "20261215");
        expect(breakdownCloses(b.breakdown), `${emisor} ${p.kind}`).toBe(true);
      }
    }
  });

  it("las NC parciales y totales también cierran", () => {
    const plan = buildPlan({ count: 300, seed: 5, emisor: "ri" });
    const ctx = { receptorCuitA: "30500000003", dni: "20111222", cfThreshold: 10_000_000 };
    for (const p of plan.filter((x) => x.asocIdx != null)) {
      const full = buildFactura(plan[p.asocIdx!]!, ctx, "20261215").breakdown;
      const target = p.kind === "nc_total" ? full.ImpTotal : Math.max(0.01, Math.round(full.ImpTotal * 100 * p.fraction!) / 100);
      expect(breakdownCloses(scaleBreakdown(full, target)), `${p.kind} de ${plan[p.asocIdx!]!.kind}`).toBe(true);
    }
  });

  it("el corte no lleva CUIT ni DNI que repita ARCA", async () => {
    const fake = createFakeArca({ approveA: true, echoConsulta: true });
    fake.enqueue("FECAESolicitar", { xml: F.CAE_ERR("10069", "El receptor 20111222 o la CUIT 30-50000000-3 / 30712345671 no es valido") });
    const { d } = deps({ count: 2 }, fake);
    const r = await runHomologacion(d);
    const out = JSON.stringify(r.stopped);
    expect(out).not.toMatch(/20111222|30712345671|30-50000000-3/);
    expect(scrubText("total 10005935.58")).toBe("total 10005935.58");
  });

  it("percentil", () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95)).toBe(95);
  });
});

describe("CLI", () => {
  it("parsea las opciones de la tarjeta", () => {
    expect(parseArgs(["--count", "100", "--pv", "7", "--mix", "cf,nc_total", "--dry-run", "--seed", "3"])).toMatchObject({
      count: 100,
      pv: 7,
      mix: ["cf", "nc_total"],
      dryRun: true,
      seed: 3,
    });
    expect(parseArgs(["--mix", "all"]).mix).toBeNull();
    expect(() => parseArgs(["--count", "0"])).toThrow();
    expect(() => parseArgs(["--count", "1001"])).toThrow();
    expect(() => parseArgs(["--mix", "factura_x"])).toThrow(/desconocido/);
    expect(() => parseArgs(["--emisor", "exento"])).toThrow();
    expect(() => parseArgs(["--prod"])).toThrow(/desconocida/);
  });

  it("el reporte se escribe fuera del repo y nunca dentro", async () => {
    const { d } = deps({ count: 3 });
    const r = await runHomologacion(d);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arca-runner-test-"));
    const base = writeReport(dir, r, reportMarkdown(r));
    expect(path.basename(base)).toBe(reportBase(new Date(r.startedAt)));
    expect(JSON.parse(fs.readFileSync(`${base}.json`, "utf8")).summary).toBe("3/3 consecutivos");
    expect(fs.readFileSync(`${base}.md`, "utf8")).toContain("**3/3 consecutivos**");
    expect(() => writeReport(path.join(process.cwd(), "tmp-reporte"), r, "")).toThrow(/fuera del repo/);
    expect(fs.existsSync(path.join(process.cwd(), "tmp-reporte"))).toBe(false);
  });
});
