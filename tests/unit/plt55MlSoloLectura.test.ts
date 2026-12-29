// PLT-55 · H170: una cuenta de ecommerce nueva arranca en sólo lectura.
// Checklist del Gestor y texto del botón. El corte real está en el worker
// (tests/unit/mercadolibre.test.ts) y en ml_account_set_writes
// (tests/integration/rls-mercadolibre.test.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sendSummary, setupSteps, showSetup, zeroWarning } from "@/lib/mercadolibre/gestor";

const base = { status: "active", storeId: "s", rulesCount: 1, invoiceMode: "on_paid", invoiceConfirmed: false, webhookSeen: true };

describe("PLT-55 · checklist de escritura", () => {
  it("cuenta en sólo lectura: el paso queda pendiente y el checklist se ve aunque tenga más de 30 días", () => {
    const steps = setupSteps({ ...base, writesEnabled: false });
    expect(steps.filter((s) => !s.done).map((s) => s.key)).toEqual(["writes"]);
    expect(steps.find((s) => s.key === "writes")!.hint).toMatch(/Revisá los vínculos y habilitá la escritura/);
    const now = Date.parse("2026-12-29T12:00:00-03:00");
    expect(showSetup(steps, "2026-01-01T12:00:00-03:00", now)).toBe(true);
  });

  it("cuenta habilitada o anterior a PLT-55 (sin dato): el paso está hecho y no cambia nada", () => {
    expect(setupSteps({ ...base, writesEnabled: true }).every((s) => s.done)).toBe(true);
    expect(setupSteps(base).every((s) => s.done)).toBe(true);
    const now = Date.parse("2026-12-29T12:00:00-03:00");
    expect(showSetup(setupSteps(base), "2026-12-28T12:00:00-03:00", now)).toBe(false);
  });

  it("aviso de publicaciones que quedarían con 0", () => {
    expect(zeroWarning(0)).toBe("Ninguna publicación vinculada queda con stock 0.");
    expect(zeroWarning(1)).toBe("1 publicación vinculada va a quedar con stock 0 (o alguna variación) en Mercado Libre.");
    expect(zeroWarning(7)).toBe("7 publicaciones vinculadas van a quedar con stock 0 (o alguna variación) en Mercado Libre.");
    expect(sendSummary(3, true, true)).toBe("Se va a mandar stock y precio de 3 publicaciones vinculadas.");
    expect(sendSummary(1, false, true)).toBe("Se va a mandar precio de 1 publicación vinculada.");
    expect(sendSummary(2, false, false)).toMatch(/no se manda nada/);
  });
});

describe("PLT-55 · migración", () => {
  const sql = readFileSync(path.join(process.cwd(), "supabase/migrations/20270207260000_plt55_ml_writes_enabled.sql"), "utf8");

  it("las cuentas existentes quedan en true y las nuevas arrancan en false", () => {
    const add = sql.indexOf("add column if not exists writes_enabled boolean not null default true");
    const flip = sql.indexOf("alter column writes_enabled set default false");
    expect(add).toBeGreaterThan(-1);
    expect(flip).toBeGreaterThan(add);
  });

  it("sólo el dueño habilita, queda auditado y la RPC del worker es sólo de service_role", () => {
    expect(sql).toMatch(/stock_my_role\(\) is distinct from 'owner'/);
    expect(sql).toMatch(/'ml_writes_enabled'/);
    expect(sql).toMatch(/revoke all on function ml_account_writes_enabled\(uuid\) from public, anon, authenticated;/);
    expect(sql).toMatch(/grant execute on function ml_account_writes_enabled\(uuid\) to service_role;/);
    expect(sql).not.toMatch(/is_internal\(\)/);
  });
});
