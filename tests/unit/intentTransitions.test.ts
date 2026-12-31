// @vitest-environment node
// PAY-26 (ADR-282): las Edges de cobro aceptan 'expired' como estado de origen
// de una aprobación verificada, así un pago tardío sobre un intent vencido por
// payment_intents_expire_sweep queda registrado en vez de perderse. Se prueba
// la from-list de cada proveedor, que cada Edge use la regla compartida y que
// la migración sume esos proveedores al barrido sin aflojar los permisos.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canReceiveApproval,
  INTENT_FROM_RULES,
  intentUpdateFrom,
  LATE_APPROVAL_FROM,
  type IntentFromProvider,
} from "@/supabase/functions/_shared/intentTransitions";

const ROOT = join(__dirname, "..", "..");
const src = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const WEBHOOK_TERMINALS: Record<IntentFromProvider, string[]> = {
  talo: ["rejected", "cancelled"],
  ualabis: ["rejected", "cancelled"],
  viumi: ["rejected", "cancelled"],
  directo: ["rejected", "cancelled"],
  gocuotas: ["rejected", "cancelled"],
  getnet: ["rejected"],
  pagos360: [],
  mercadopago_point: [],
};

describe("PAY-26 · from-list por proveedor", () => {
  it("cubre a todos los proveedores del ticket", () => {
    expect(Object.keys(INTENT_FROM_RULES).sort()).toEqual(Object.keys(WEBHOOK_TERMINALS).sort());
    expect(LATE_APPROVAL_FROM).toEqual(["pending", "expired"]);
  });

  for (const provider of Object.keys(WEBHOOK_TERMINALS) as IntentFromProvider[]) {
    it(`${provider}: approved acredita desde pending y expired; el resto sólo desde pending`, () => {
      expect(intentUpdateFrom(provider, "approved", "webhook")).toEqual([
        "pending",
        "expired",
        ...WEBHOOK_TERMINALS[provider],
      ]);
      expect(intentUpdateFrom(provider, "approved", "status")).toEqual(["pending", "expired"]);
      expect(intentUpdateFrom(provider, "approved", "cron")).toEqual(["pending", "expired"]);
      for (const next of ["rejected", "cancelled", "expired"]) {
        for (const via of ["webhook", "status", "cron"] as const) {
          expect(intentUpdateFrom(provider, next, via)).toEqual(["pending"]);
        }
      }
      // Un approved nunca se vuelve a aplicar (idempotencia del update condicional).
      expect(intentUpdateFrom(provider, "approved", "webhook")).not.toContain("approved");
    });
  }

  it("canReceiveApproval: sólo pending y expired se re-consultan", () => {
    expect(canReceiveApproval("pending")).toBe(true);
    expect(canReceiveApproval("expired")).toBe(true);
    for (const s of ["approved", "rejected", "cancelled", null, undefined, ""]) {
      expect(canReceiveApproval(s)).toBe(false);
    }
  });
});

describe("PAY-26 · cada Edge usa la regla compartida", () => {
  const SERVERS: [IntentFromProvider, string][] = [
    ["talo", "supabase/functions/_shared/talo_server.ts"],
    ["ualabis", "supabase/functions/_shared/ualabis_server.ts"],
    ["viumi", "supabase/functions/_shared/viumi_server.ts"],
    ["directo", "supabase/functions/_shared/directo_server.ts"],
    ["gocuotas", "supabase/functions/_shared/gocuotas_server.ts"],
  ];
  for (const [provider, file] of SERVERS) {
    it(`${file} arma su from-list con intentUpdateFrom("${provider}")`, () => {
      const code = src(file);
      expect(code).toContain(`intentUpdateFrom("${provider}", d.status, via)`);
      expect(code).not.toMatch(/\["pending", "rejected", "cancelled"\]/);
    });
  }

  it("getnet: webhook, poll y checkout propio aceptan expired al aprobar", () => {
    expect(src("supabase/functions/_shared/getnetWebhookHandler.ts")).toContain('intentUpdateFrom("getnet", d.status, "webhook")');
    const poll = src("supabase/functions/getnet/index.ts");
    expect(poll).toContain("if (!canReceiveApproval(row.status)) return local();");
    expect(poll).toContain('intentUpdateFrom("getnet", d.status, "status")');
    const checkout = src("supabase/functions/getnet_checkout/index.ts");
    expect(checkout.match(/update\(\{ status: "approved"[^)]*\}\)\s*\.eq\("id", row\.id\)\s*\.in\("status", \[\.\.\.LATE_APPROVAL_FROM\]\)/g)).toHaveLength(2);
    // Cobrar con tarjeta sigue exigiendo un intent pendiente.
    expect(checkout).toContain('if (row.status !== "pending") return json({ error: "intent_not_pending"');
  });

  it("pagos360, nave y mp_point re-consultan un intent vencido", () => {
    const p360 = src("supabase/functions/_shared/pagos360_server.ts");
    expect(p360).toContain("if (!canReceiveApproval(row.status)) return local;");
    expect(p360).toContain('intentUpdateFrom("pagos360", "approved", "status")');
    expect(src("supabase/functions/_shared/nave_server.ts")).toContain("if (!canReceiveApproval(row.status)) {");
    const point = src("supabase/functions/mp_point/index.ts");
    expect(point).toContain('const late = row.status === "expired" && action === "status";');
    expect(point).toContain('if (row.status !== "pending" && !late) return local();');
  });
});

describe("PAY-26 · migración 20270210100000_pay26_expire_sweep_providers", () => {
  const sql = src("supabase/migrations/20270210100000_pay26_expire_sweep_providers.sql");
  const original = src("supabase/migrations/20270119100200_intents_expire_sweep.sql");
  const providers = (s: string) => {
    const m = s.match(/i\.provider_key in \(([^)]*)\)/);
    return [...(m?.[1] ?? "").matchAll(/'([a-z_0-9]+)'/g)].map((x) => x[1]);
  };

  it("suma los proveedores nuevos y conserva los de PAY-01", () => {
    const list = providers(sql);
    for (const p of providers(original)) expect(list).toContain(p);
    for (const p of [
      "talo",
      "ualabis",
      "viumi",
      "directo",
      "gocuotas",
      "getnet",
      "pagos360",
      "nave",
      "nave_point",
      "mercadopago_point",
    ]) {
      expect(list).toContain(p);
    }
  });

  it("mantiene SECURITY DEFINER, search_path fijo y grants sólo a service_role", () => {
    expect(sql).toMatch(/create or replace function public\.payment_intents_expire_sweep\(\)/);
    expect(sql).toMatch(/security definer\s+set search_path = public, pg_temp/);
    expect(sql).toContain(
      "revoke all on function public.payment_intents_expire_sweep() from public, anon, authenticated;",
    );
    expect(sql).toContain("grant execute on function public.payment_intents_expire_sweep() to service_role;");
  });

  it("conserva las exclusiones de PAY-01 y la ventana de 4 días (cupón y Talo)", () => {
    expect(sql).toContain("when i.provider_key in ('mp_cupon', 'talo') then interval '4 days'");
    expect(sql).toContain("else interval '72 hours'");
    for (const t of ["pending_charges pc", "paused_sale_payments psp", "ml_perception_charges mpc"]) {
      expect(sql).toContain(t);
    }
    expect(sql).toContain("for update of i skip locked");
    expect(sql).toContain("'payment_intents_expired'");
  });
});
