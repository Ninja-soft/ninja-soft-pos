// =============================================================================
// FIS-009 (ADR-243): conciliación periódica de numeración por serie.
// Contra el ARCA falso en proceso (FIS-004 · ADR-233); nunca sale a la red.
// La clasificación ok / drift_ahead / drift_behind la hace la base
// (arca_series_check_record) y la prueba tests/integration/fis009-arca-series-checks.test.ts;
// acá: ventana, qué se le pide a ARCA y qué se graba en cada caso.
// =============================================================================
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createWsfeClient } from "@/supabase/functions/_shared/arca/client";
import {
  runSeriesChecks,
  seriesCheckWindow,
  type SeriesCheckDeps,
  type SeriesRecordStatus,
  type SeriesToCheck,
} from "@/supabase/functions/_shared/arca/seriesCheck";
import type { AuthOutcome } from "@/supabase/functions/_shared/arca/worker";
import { createFakeArca } from "../fixtures/arca/fakeArca";
import * as F from "../fixtures/arcaSoap";

const AUTH_OK: AuthOutcome = { ok: true, auth: { token: "T", sign: "S", cuit: "30500000003" } };
const serie = (over: Partial<SeriesToCheck> = {}): SeriesToCheck => ({
  tenant_id: "00000000-0000-0000-0000-00000000000a",
  environment: "produccion",
  pto_vta: 3,
  cbte_tipo: 6,
  local_last: 10,
  auth_mode: "propio",
  ...over,
});

/** Simula la clasificación de arca_series_check_record con el último local de la serie. */
function harness(initialLast: Record<string, number>, auth: AuthOutcome = AUTH_OK) {
  const arca = createFakeArca({ initialLast });
  const recorded: { key: string; arcaLast: number | null; error: string | null }[] = [];
  const authCalls: string[] = [];
  const deps: SeriesCheckDeps = {
    auth: async (s) => {
      authCalls.push(`${s.tenant_id}:${s.environment}`);
      return auth;
    },
    wsfe: () => createWsfeClient({ fetch: arca.fetch, endpoints: { wsaa: "http://localhost/wsaa", wsfe: "http://localhost/wsfe" }, queryTimeoutMs: 200 }),
    record: async (s, arcaLast, error) => {
      recorded.push({ key: `${s.pto_vta}-${s.cbte_tipo}`, arcaLast, error });
      if (arcaLast == null) return "error";
      const st: SeriesRecordStatus = arcaLast > s.local_last ? "drift_ahead" : arcaLast < s.local_last ? "drift_behind" : "ok";
      return st;
    },
  };
  return { arca, deps, recorded, authCalls };
}

describe("FIS-009 · ventana del chequeo", () => {
  it("minutos 7-8 y 37-38; nunca el resto", () => {
    const at = (m: number) => new Date(Date.UTC(2027, 0, 5, 14, m, 3));
    expect([7, 8, 37, 38].map((m) => seriesCheckWindow(at(m)))).toEqual([true, true, true, true]);
    expect([0, 6, 9, 30, 36, 39, 59].some((m) => seriesCheckWindow(at(m)))).toBe(false);
  });
});

describe("FIS-009 · runSeriesChecks contra el ARCA falso", () => {
  it("serie al día: ok; ARCA con más números: drift_ahead; ARCA con menos: drift_behind", async () => {
    const h = harness({ "3-6": 10, "3-11": 15, "4-6": 2 });
    const r = await runSeriesChecks(h.deps, [
      serie(),
      serie({ cbte_tipo: 11, local_last: 12 }),
      serie({ pto_vta: 4, local_last: 5 }),
    ]);
    expect(r).toMatchObject({ checked: 3, ok: 1, drift_ahead: 1, drift_behind: 1, error: 0 });
    expect(h.recorded).toEqual([
      { key: "3-6", arcaLast: 10, error: null },
      { key: "3-11", arcaLast: 15, error: null },
      { key: "4-6", arcaLast: 2, error: null },
    ]);
    // Sólo consulta: nunca pide CAE ni toca la numeración.
    expect(h.arca.calls.map((c) => c.op)).toEqual(["FECompUltimoAutorizado", "FECompUltimoAutorizado", "FECompUltimoAutorizado"]);
    expect(h.arca.last.get("3-11")).toBe(15);
  });

  it("serie nueva en ARCA (sin comprobantes): último 0", async () => {
    const h = harness({});
    const r = await runSeriesChecks(h.deps, [serie({ local_last: 0 })]);
    expect(r.ok).toBe(1);
    expect(h.recorded[0]).toEqual({ key: "3-6", arcaLast: 0, error: null });
  });

  it("error de ARCA, HTTP 5xx y timeout se graban como error con el motivo", async () => {
    const h = harness({ "3-6": 10 });
    h.arca.enqueue("FECompUltimoAutorizado", { xml: F.ULTIMO_ERR("600", "ValidacionDeToken: No validaron las firmas digitales") });
    h.arca.enqueue("FECompUltimoAutorizado", { status: 503, body: "Service Unavailable" });
    h.arca.enqueue("FECompUltimoAutorizado", { timeout: true });
    const r = await runSeriesChecks(h.deps, [serie(), serie(), serie()]);
    expect(r).toMatchObject({ checked: 3, error: 3, ok: 0 });
    expect(h.recorded.every((x) => x.arcaLast === null && typeof x.error === "string" && x.error.length > 0)).toBe(true);
    expect(h.recorded[0]!.error).toMatch(/^600: /);
  });

  it("respuesta sin CbteNro: error, no se asume 0", async () => {
    const h = harness({ "3-6": 10 });
    h.arca.enqueue("FECompUltimoAutorizado", { xml: F.ULTIMO(10, 3, 6).replace(/<(\w+:)?CbteNro>\d+<\/(\w+:)?CbteNro>/, "") });
    const r = await runSeriesChecks(h.deps, [serie()]);
    expect(r.error).toBe(1);
    expect(h.recorded[0]!.error).toMatch(/^sin_nro/);
  });

  it("sin acceso (certificado faltante): error sin llamar a WSFE", async () => {
    const h = harness({ "3-6": 10 }, { ok: false, kind: "action", code: "certificado_faltante", message: "Falta el certificado de este ambiente" });
    const r = await runSeriesChecks(h.deps, [serie()]);
    expect(r.error).toBe(1);
    expect(h.recorded[0]!.error).toBe("certificado_faltante: Falta el certificado de este ambiente");
    expect(h.arca.calls).toHaveLength(0);
  });

  it("falla de la base al grabar: cuenta como error y sigue con la próxima", async () => {
    const h = harness({ "3-6": 10, "3-11": 4 });
    let n = 0;
    const record = h.deps.record;
    h.deps.record = async (s, a, e) => {
      if (n++ === 0) throw new Error("db caída");
      return record(s, a, e);
    };
    const r = await runSeriesChecks(h.deps, [serie(), serie({ cbte_tipo: 11, local_last: 4 })]);
    expect(r).toMatchObject({ checked: 2, error: 1, ok: 1 });
  });

  it("respeta el presupuesto: después del deadline no empieza series nuevas", async () => {
    const h = harness({ "3-6": 10 });
    let t = 1_000;
    h.deps.nowMs = () => (t += 600);
    h.deps.deadline = 2_000;
    const r = await runSeriesChecks(h.deps, [serie(), serie(), serie()]);
    expect(r.checked).toBe(1);
    expect(r.skipped).toBe(2);
  });

  it("busy (carrera con el worker) se cuenta aparte y no es error", async () => {
    const h = harness({ "3-6": 10 });
    h.deps.record = async () => "busy";
    const r = await runSeriesChecks(h.deps, [serie()]);
    expect(r).toMatchObject({ checked: 1, busy: 1, error: 0 });
  });
});

describe("FIS-009 · cableado", () => {
  const root = path.resolve(__dirname, "..", "..");
  const edge = fs.readFileSync(path.join(root, "supabase/functions/arca_wsfe/index.ts"), "utf8");
  const mig = fs.readFileSync(path.join(root, "supabase/migrations/20270205130000_fis009_arca_series_checks.sql"), "utf8");

  it("la Edge chequea series sólo en modo cron, en la ventana y con lo que queda del presupuesto", () => {
    expect(edge).toMatch(/const seriesDeadline = t0 \+ CRON_BUDGET_MS - 12_000;/);
    expect(edge).toMatch(/if \(seriesCheckWindow\(new Date\(\)\)\)/);
    expect(edge).toMatch(/runSeriesCron\(admin, seriesDeadline\)/);
    expect(edge).toMatch(/arca_series_to_check", \{ p_limit: 20 \}/);
    expect(edge).toMatch(/arca_series_check_record/);
  });

  it("sin cron nuevo: la migración no programa jobs y arca_any_due despierta en el minuto 7 de cada media hora", () => {
    expect(mig).not.toMatch(/cron\.schedule/);
    expect(mig).toMatch(/extract\(minute from now\(\)\)::integer % 30 = 7/);
    // Sólo informa: no actualiza fiscal_documents ni arca_caea_series.
    expect(mig).not.toMatch(/update\s+(public\.)?fiscal_documents/i);
    expect(mig).not.toMatch(/(update|insert into)\s+(public\.)?arca_caea_series/i);
  });
});
