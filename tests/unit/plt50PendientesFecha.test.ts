// F24 · H161 · PLT-50: comprobantes pendientes de cuenta corriente a una fecha de corte.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dmy, localDate, pendingKindLabel } from "@/lib/reports/gestion";

const SQL = readFileSync(join(process.cwd(), "supabase/migrations/20270207230000_plt50_pendientes_fecha_corte.sql"), "utf8");
const BODY = SQL.replace(/^\s*--.*$/gm, "");

describe("account_pending_at (migración)", () => {
  it("controla capacidad, plan y sucursales en el servidor", () => {
    expect(BODY).toMatch(/_report_guard\('reports\.view', 'cuenta_corriente'\)/);
    expect(BODY).toMatch(/report_store_filter\(p_store\)/);
    expect(BODY).toMatch(/m\.tenant_id = v_tenant/);
    // Nunca el atajo de staff interno en un reporte del negocio.
    expect(BODY).not.toMatch(/is_internal\(\)/);
  });

  it("corta por la fecha del comprobante y la del cobro que imputa, no la de la fila de imputación", () => {
    expect(BODY).toMatch(/m\.created_at < v_cut/);
    expect(BODY).toMatch(/pm\.created_at < v_cut/);
    expect(BODY).toMatch(/cm\.created_at < v_cut/);
    expect(BODY).not.toMatch(/a\.created_at/);
    expect(BODY).toMatch(/at time zone 'America\/Argentina\/Buenos_Aires'/);
    expect(BODY).toMatch(/o\.pending <> 0/);
  });

  it("grants explícitos: sólo authenticated", () => {
    expect(SQL).toMatch(/revoke all on function public\.account_pending_at\(date, uuid, uuid\) from public, anon;/);
    expect(SQL).toMatch(/grant execute on function public\.account_pending_at\(date, uuid, uuid\) to authenticated;/);
    expect(SQL).toMatch(/security definer\s+set search_path = public, pg_temp/);
  });
});

describe("Helpers de Pendientes a fecha", () => {
  it("tipo de comprobante", () => {
    expect(pendingKindLabel("charge")).toBe("Cargo");
    expect(pendingKindLabel("payment")).toBe("Cobro sin imputar");
    expect(pendingKindLabel("otra_cosa")).toBe("otra cosa");
    expect(pendingKindLabel(null)).toBe("Otro");
  });

  it("fechas de negocio sin correr el día", () => {
    expect(dmy("2026-10-01")).toBe("01/10/2026");
    expect(dmy(null)).toBe("");
    const d = localDate("2026-10-01")!;
    expect([d.getFullYear(), d.getMonth(), d.getDate()]).toEqual([2026, 9, 1]);
    expect(localDate("x")).toBeNull();
  });
});
