// @vitest-environment node
// FIS-010 (ADR-283): lógica pura del monitor fiscal y forma de la migración de
// arca_monitor_stats (alcance por negocio, SECURITY DEFINER, grants).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BATCH_RETRY_MAX,
  SERIES_STALE_MS,
  approvalRate,
  formatLatency,
  posOptions,
  retryBatch,
  seriesLight,
  type SeriesLike,
} from "@/lib/arca/monitor";

const NOW = Date.parse("2027-01-10T12:00:00Z");
const check = (over: Partial<SeriesLike> = {}): SeriesLike => ({
  status: "ok",
  local_last: 5,
  arca_last: 5,
  message: null,
  checked_at: new Date(NOW - 3600_000).toISOString(),
  ...over,
});

describe("seriesLight", () => {
  it("verde si coincide y es reciente", () => {
    expect(seriesLight(check(), NOW)).toMatchObject({ tone: "success", label: "Al día" });
  });
  it("ámbar si el chequeo ok es viejo o si dio error", () => {
    expect(seriesLight(check({ checked_at: new Date(NOW - SERIES_STALE_MS - 1).toISOString() }), NOW).tone).toBe("warning");
    const e = seriesLight(check({ status: "error", message: "sin_respuesta: timeout" }), NOW);
    expect(e).toMatchObject({ tone: "warning", label: "Sin chequear" });
    expect(e.hint).toContain("sin_respuesta: timeout");
  });
  it("rojo con desfasaje en cualquier sentido, con los números en la explicación", () => {
    const a = seriesLight(check({ status: "drift_ahead", arca_last: 7 }), NOW);
    expect(a.tone).toBe("danger");
    expect(a.hint).toContain("N° 7");
    expect(a.hint).toContain("N° 5");
    expect(seriesLight(check({ status: "drift_behind", arca_last: 3 }), NOW).tone).toBe("danger");
  });
});

describe("formato de métricas", () => {
  it("formatLatency", () => {
    expect(formatLatency(null)).toBeNull();
    expect(formatLatency(850)).toBe("850 ms");
    expect(formatLatency(1240)).toBe("1,2 s");
    expect(formatLatency(15_400)).toBe("15 s");
  });
  it("approvalRate", () => {
    expect(approvalRate(0, 0)).toBeNull();
    expect(approvalRate(3, 1)).toBe(75);
    expect(approvalRate(2, 0)).toBe(100);
  });
});

describe("retryBatch", () => {
  it("reprocesa de a uno, cuenta cola / frenados / fallos y no corta el lote", async () => {
    const fn = vi.fn(async (id: string) => {
      if (id === "c") throw new Error("invalid_status");
      return { status: id === "b" ? "requiere_accion" : "pendiente" };
    });
    const r = await retryBatch(["a", "b", "c", "d", "a"], fn);
    expect(r).toEqual({ queued: 2, blocked: 1, failed: 1, skipped: [] });
    expect(fn.mock.calls.map((c) => c[0])).toEqual(["a", "b", "c", "d"]);
  });
  it(`no pasa de ${BATCH_RETRY_MAX} por vez`, async () => {
    const ids = Array.from({ length: BATCH_RETRY_MAX + 3 }, (_, i) => `id${i}`);
    const fn = vi.fn(async () => ({ status: "pendiente" }));
    const r = await retryBatch(ids, fn);
    expect(fn).toHaveBeenCalledTimes(BATCH_RETRY_MAX);
    expect(r.queued).toBe(BATCH_RETRY_MAX);
    expect(r.skipped).toEqual(ids.slice(BATCH_RETRY_MAX));
  });
});

describe("posOptions", () => {
  const stores = [
    { id: "s1", afip_pos_number: 2, registers: [{ afip_pos_number: 5 }, { afip_pos_number: null }] },
    { id: "s2", afip_pos_number: 3, registers: [] },
  ];
  it("une sucursales, cajas y series, sin repetir y ordenado", () => {
    expect(posOptions(stores, [{ pto_vta: 9 }, { pto_vta: 2 }])).toEqual([2, 3, 5, 9]);
  });
  it("con sucursal elegida, sólo sus PV", () => {
    expect(posOptions(stores, [{ pto_vta: 9 }], "s1")).toEqual([2, 5]);
  });
});

describe("migración 20270210110000_fis010_arca_monitor_stats", () => {
  const sql = readFileSync(
    join(__dirname, "..", "..", "supabase", "migrations", "20270210110000_fis010_arca_monitor_stats.sql"),
    "utf8",
  ).replace(/\r\n/g, "\n");
  const grants = JSON.parse(
    readFileSync(join(__dirname, "..", "..", "supabase", "security", "grants.expected.json"), "utf8"),
  ) as { functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean; config: string }[] };

  it("SECURITY DEFINER, STABLE, search_path fijo y sin parámetro de negocio", () => {
    expect(sql).toMatch(/create or replace function public\.arca_monitor_stats\(\s*p_store_id uuid default null,\s*p_pto_vta integer default null\s*\)/);
    expect(sql).toContain("security definer");
    expect(sql).toContain("set search_path = public, pg_temp");
    expect(sql).toMatch(/\bstable\b/);
    expect(sql).not.toMatch(/p_tenant/);
  });

  it("toma el negocio activo y exige dueño/encargado, y filtra por sucursales visibles", () => {
    expect(sql).toContain("v_tenant uuid := current_tenant_id();");
    expect(sql).toContain("arca_can_manage()");
    expect(sql).toContain("e.tenant_id = v_tenant");
    expect(sql).toContain("d.tenant_id = v_tenant");
    expect(sql).toContain("user_allowed_store_ids()");
  });

  it("no escribe nada", () => {
    expect(sql).not.toMatch(/\b(insert into|update \w+ set|delete from)\b/i);
  });

  it("grants: sólo authenticated, igual en grants.expected.json", () => {
    expect(sql).toContain("revoke all on function public.arca_monitor_stats(uuid, integer) from public, anon, authenticated;");
    expect(sql).toContain("grant execute on function public.arca_monitor_stats(uuid, integer) to authenticated;");
    expect(grants.functions.find((f) => f.sig === "arca_monitor_stats(p_store_id uuid, p_pto_vta integer)")).toEqual({
      anon: false,
      authenticated: true,
      config: "search_path=public, pg_temp",
      secdef: true,
      sig: "arca_monitor_stats(p_store_id uuid, p_pto_vta integer)",
    });
  });
});

describe("Edge arca_wsfe · chequear_serie", () => {
  const edge = readFileSync(join(__dirname, "..", "..", "supabase", "functions", "arca_wsfe", "index.ts"), "utf8");
  const i = edge.indexOf('if (action === "chequear_serie")');
  const block = edge.slice(i, edge.indexOf('if (action === "test_conexion")', i));

  it("pasa por el guard de usuario (después de arca_edge_guard) y sólo para series conocidas", () => {
    expect(i).toBeGreaterThan(edge.indexOf('admin.rpc("arca_edge_guard"'));
    expect(block).toContain('.from("arca_series_checks")');
    expect(block).toContain('.eq("tenant_id", tenantId)');
    expect(block).toContain("serie_desconocida");
  });

  it("reusa la consulta y el registro de FIS-009 y audita", () => {
    expect(block).toContain("askUltimo(");
    expect(block).toContain('admin.rpc("arca_series_check_record"');
    expect(block).toContain('audit("arca_series_check_manual"');
    expect(block).not.toMatch(/arca_caea_series_sync|cbte_nro/);
  });
});
