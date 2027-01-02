// PRD-30 (ADR-340): lógica pura de las membresías en el POS y en la ficha del
// cliente, sobre los datos de PRD-29 (ADR-339).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  creditCapacity,
  creditSessionsText,
  creditUsageText,
  currentCreditOf,
  describePack,
  dueLabel,
  membershipChipLabel,
  membershipDaysLeft,
  membershipErrorMessage,
  membershipUntilDDMM,
  openMemberships,
  packShapeFromForm,
  renewState,
} from "@/modules/packs/membership";
import type { CustomerPackCredit, ServicePack } from "@/modules/packs/api";

const TZ = "America/Argentina/Buenos_Aires";

function pack(over: Partial<ServicePack> = {}): ServicePack {
  return {
    id: "p1",
    name: "Pase libre",
    product_id: null,
    sessions: 8,
    price: 25000,
    validity_days: null,
    is_active: true,
    sort: 0,
    notes: null,
    period: "month",
    sessions_per_period: 8,
    renewable: true,
    ...over,
  };
}

function credit(over: Partial<CustomerPackCredit> = {}): CustomerPackCredit {
  return {
    id: "c1",
    pack_id: "p1",
    pack_name: "Pase libre",
    product_id: null,
    sessions_total: 8,
    sessions_used: 3,
    sessions_left: 5,
    expires_at: "2027-02-15T03:00:00Z",
    expired: false,
    sale_id: "s1",
    created_at: "2027-01-15T12:00:00Z",
    membership_id: "m1",
    membership_status: "active",
    unlimited: false,
    valid_from: "2027-01-15T12:00:00Z",
    not_started: false,
    ...over,
  };
}

describe("fechas de la membresía", () => {
  it("'activa hasta' es el día anterior al fin exclusivo (medianoche local)", () => {
    // Vendida el 15/1: vale hasta el 14/2 inclusive (fin = 15/2 00:00 ART = 03:00 UTC).
    expect(membershipUntilDDMM("2027-02-15T03:00:00Z", TZ)).toBe("14/02");
    expect(
      membershipChipLabel({ status: "active", current_period_end: "2027-02-15T03:00:00Z", timezone: TZ }),
    ).toBe("Membresía activa hasta 14/02");
  });

  it("zona inválida cae en Argentina", () => {
    expect(membershipUntilDDMM("2027-02-15T03:00:00Z", "Nope/Nada")).toBe("14/02");
  });

  it("pausada no muestra fecha", () => {
    expect(membershipChipLabel({ status: "paused", current_period_end: "2027-02-15T03:00:00Z", timezone: TZ })).toBe(
      "Membresía pausada",
    );
  });

  it("días que faltan y etiqueta de vencimiento", () => {
    const now = new Date("2027-02-10T12:00:00Z");
    expect(membershipDaysLeft("2027-02-15T03:00:00Z", now)).toBe(5);
    expect(dueLabel("2027-02-15T03:00:00Z", now)).toBe("en 5 días");
    expect(dueLabel("2027-02-10T20:00:00Z", now)).toBe("en 1 día");
    expect(dueLabel("2027-02-09T03:00:00Z", now)).toBe("terminó");
  });
});

describe("sesiones: la ilimitada no se lee de sessions_left", () => {
  it("la ilimitada (sessions_left = 1 por diseño) cubre cualquier cantidad", () => {
    const c = credit({ unlimited: true, sessions_total: 4, sessions_used: 3, sessions_left: 1 });
    expect(creditCapacity(c)).toBe(Number.POSITIVE_INFINITY);
    expect(creditSessionsText(c)).toBe("ilimitadas");
    expect(creditSessionsText(c, 0)).toBe("ilimitadas");
    expect(creditUsageText(c)).toBe("3 usadas · ilimitadas");
  });

  it("la limitada usa el saldo real", () => {
    const c = credit();
    expect(creditCapacity(c)).toBe(5);
    expect(creditSessionsText(c)).toBe("5 restantes");
    expect(creditSessionsText(c, 1)).toBe("1 restante");
    expect(creditUsageText(c)).toBe("3 de 8 usadas");
  });

  it("crédito del período en curso: no toma una renovación que no empezó", () => {
    const future = credit({ id: "c2", not_started: true });
    expect(currentCreditOf("m1", [future])).toBeNull();
    expect(currentCreditOf("m1", [future, credit()])?.id).toBe("c1");
    expect(currentCreditOf("m2", [credit()])).toBeNull();
  });

  it("vigentes = activas y pausadas", () => {
    const list = [
      { id: "a", status: "active" as const },
      { id: "b", status: "paused" as const },
      { id: "c", status: "expired" as const },
      { id: "d", status: "cancelled" as const },
    ];
    expect(openMemberships(list).map((m) => m.id)).toEqual(["a", "b"]);
    expect(openMemberships(null)).toEqual([]);
  });
});

describe("definición del pack", () => {
  it("describe pack clásico y membresía", () => {
    expect(describePack(pack({ period: null, sessions_per_period: null, sessions: 4, validity_days: 60 }))).toBe(
      "4 sesiones · vence a los 60 días",
    );
    expect(describePack(pack())).toBe("Membresía mensual · 8 sesiones por mes");
    expect(describePack(pack({ period: "week", sessions_per_period: null, renewable: false }))).toBe(
      "Membresía semanal · sesiones ilimitadas · no renovable",
    );
  });

  it("forma de la membresía: sin vigencia en días y sessions copia las del período", () => {
    const base = { sessions: "4", validityDays: "30", period: "month" as const, renewable: true };
    expect(packShapeFromForm({ ...base, kind: "membership", sessionsPerPeriod: "8" })).toEqual({
      ok: true,
      value: { sessions: 8, validity_days: null, period: "month", sessions_per_period: 8, renewable: true },
    });
    // Ilimitada: sessions_per_period NULL, sessions = 1 (NOT NULL > 0).
    expect(packShapeFromForm({ ...base, kind: "membership", sessionsPerPeriod: "" })).toMatchObject({
      ok: true,
      value: { sessions: 1, sessions_per_period: null, validity_days: null },
    });
    expect(packShapeFromForm({ ...base, kind: "membership", sessionsPerPeriod: "0" }).ok).toBe(false);
    expect(packShapeFromForm({ ...base, kind: "membership", sessionsPerPeriod: "2.5" }).ok).toBe(false);
  });

  it("forma del pack clásico: sin período", () => {
    const base = { period: "month" as const, sessionsPerPeriod: "8", renewable: false };
    expect(packShapeFromForm({ ...base, kind: "pack", sessions: "4", validityDays: "" })).toEqual({
      ok: true,
      value: { sessions: 4, validity_days: null, period: null, sessions_per_period: null, renewable: true },
    });
    expect(packShapeFromForm({ ...base, kind: "pack", sessions: "0", validityDays: "" }).ok).toBe(false);
    expect(packShapeFromForm({ ...base, kind: "pack", sessions: "4", validityDays: "-1" }).ok).toBe(false);
  });
});

describe("renovar con un toque", () => {
  it("renueva con el pack activo", () => {
    const r = renewState({ pack_id: "p1", status: "active" }, [pack()]);
    expect(r.ok && r.pack.id).toBe("p1");
  });
  it("no renueva si el pack no está activo, no es renovable o la membresía está pausada", () => {
    expect(renewState({ pack_id: "p1", status: "active" }, [pack({ is_active: false })])).toEqual({
      ok: false,
      reason: "pack_missing",
    });
    expect(renewState({ pack_id: "p1", status: "active" }, [pack({ renewable: false })])).toEqual({
      ok: false,
      reason: "not_renewable",
    });
    expect(renewState({ pack_id: "p1", status: "paused" }, [pack()])).toEqual({ ok: false, reason: "paused" });
    expect(renewState({ pack_id: null, status: "active" }, [pack()])).toEqual({ ok: false, reason: "pack_missing" });
  });
});

describe("errores del servidor", () => {
  it("traduce los de PRD-29", () => {
    expect(membershipErrorMessage("feature_not_in_plan: membresias")).toMatch(/no están incluidas/);
    expect(membershipErrorMessage("membership_not_renewable")).toMatch(/no se renueva/);
    expect(membershipErrorMessage("membership_not_active")).toMatch(/no está activa/);
    expect(membershipErrorMessage("membership_period_not_started")).toMatch(/todavía no empezó/);
    expect(membershipErrorMessage("otra cosa")).toBeNull();
  });
});

describe("controles estáticos", () => {
  const root = process.cwd();
  const read = (p: string) => readFileSync(join(root, p), "utf8");

  it("la UI gatea con la feature membresias (el servidor sigue siendo la barrera)", () => {
    for (const f of [
      "components/packs/ServicePacksManager.tsx",
      "components/pos/SellPackModal.tsx",
      "components/customers/CustomerMembershipsSection.tsx",
      "app/(app)/pos/page.tsx",
      "app/(app)/clientes/page.tsx",
    ]) {
      expect(read(f), f).toMatch(/["']membresias["']/);
    }
  });

  it("el POS cuenta la ilimitada con creditCapacity, no con sessions_left", () => {
    const page = read("app/(app)/pos/page.tsx");
    expect(page).toMatch(/m\.set\(c\.id, creditCapacity\(c\)\)/);
    expect(page).not.toMatch(/m\.set\(c\.id, c\.sessions_left\)/);
  });

  it("el cobro refresca saldos y membresías", () => {
    const sale = read("modules/pos/screen/usePosSale.ts");
    expect(sale).toContain('queryKey: ["customer-pack-credits"]');
    expect(sale).toContain('queryKey: ["customer-memberships"]');
  });
});
