// @vitest-environment node
// =============================================================================
// FIS-055 (ADR-237): botón de arrepentimiento.
//   · Reintegro por MP (puro): qué pagos van por la API, clave de idempotencia
//     fija y cuándo se marca el pedido reintegrado.
//   · Tope por IP de la página pública en el middleware.
//   · Guardas estáticas de la migración: sin INSERT directo de anon, RPC
//     pública con rate limit e IP confiable, SECURITY DEFINER con search_path
//     fijo y grants explícitos, audit_logs en cada paso, plazo de 10 días.
//   · Copy legal en un solo archivo, marcado "a validar".
// =============================================================================
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  mpRefundTargets,
  summarizeRefunds,
  withdrawalRefundIdempotencyKey,
  type RefundAttempt,
} from "@/supabase/functions/_shared/withdrawalRefund";
import { IpRateLimiter } from "@/lib/api/ipRateLimit";
import { isWithdrawalPath, limitWithdrawalPage, WITHDRAWAL_PAGE_IP_LIMIT_PER_MIN } from "@/lib/legal/edgeLimit";
import { WITHDRAWAL_COPY, WITHDRAWAL_LEGAL_STATUS, WITHDRAWAL_LINK_LABEL, WITHDRAWAL_TERM_DAYS } from "@/lib/legal/arrepentimiento";
import { mpRefundablePayments } from "@/modules/billing/withdrawal";
import { withdrawalErrorMessage } from "@/components/legal/WithdrawalForm";

const ROOT = path.resolve(__dirname, "..", "..");
const MIGRATION = fs
  .readFileSync(path.join(ROOT, "supabase", "migrations", "20270204160000_fis055_boton_arrepentimiento.sql"), "utf8")
  .replace(/\r\n/g, "\n");

/** Cuerpo de `create or replace function public.<name>(` hasta su `$$;`. */
function fnBody(name: string): string {
  const start = MIGRATION.indexOf(`create or replace function public.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  const end = MIGRATION.indexOf("\n$$;", start);
  return MIGRATION.slice(start, end);
}

const plan = {
  payments: [
    { id: "p1", method: "mp_preapproval", external_id: "123456", amount_cents: 1500000 },
    { id: "p2", method: "mp_checkout", external_id: " 987 ", amount_cents: 200 },
    { id: "p3", method: "transfer", external_id: null, amount_cents: 5000 },
    { id: "p4", method: "mp_checkout", external_id: "abc", amount_cents: 100 },
  ],
};

const ok = (id: string, outcome: RefundAttempt["result"]["outcome"] = "approved"): RefundAttempt => ({
  paymentId: id,
  mpPaymentId: "1",
  result: { outcome, refundId: outcome === "approved" || outcome === "in_process" ? `r-${id}` : null, mpStatus: null, code: null, detail: null },
});

describe("reintegro por Mercado Pago", () => {
  it("sólo los pagos de MP con id numérico van por la API; el resto queda manual", () => {
    const { targets, manual } = mpRefundTargets(plan);
    expect(targets).toEqual([
      { paymentId: "p1", mpPaymentId: "123456", amountCents: 1500000 },
      { paymentId: "p2", mpPaymentId: "987", amountCents: 200 },
    ]);
    expect(manual.map((p) => p.id)).toEqual(["p3", "p4"]);
    expect(mpRefundablePayments({ refund_plan: { payments: plan.payments as never, charges: [], total_cents: 0 } }).map((p) => p.id)).toEqual([
      "p1",
      "p2",
    ]);
  });

  it("plan vacío o mal formado no rompe", () => {
    expect(mpRefundTargets(null)).toEqual({ targets: [], manual: [] });
    expect(mpRefundTargets({ payments: "x" })).toEqual({ targets: [], manual: [] });
  });

  it("la clave de idempotencia es la misma en cada reintento", () => {
    expect(withdrawalRefundIdempotencyKey("req", "pay")).toBe("wdr-req-pay");
    expect(withdrawalRefundIdempotencyKey("req", "pay")).toBe(withdrawalRefundIdempotencyKey("req", "pay"));
  });

  it("marca reintegrado sólo si MP devolvió todo y no hay pagos manuales", () => {
    expect(summarizeRefunds([ok("p1"), ok("p2", "in_process")], 0)).toMatchObject({ allOk: true, markRefunded: true, refundIds: ["r-p1", "r-p2"] });
    expect(summarizeRefunds([ok("p1")], 1)).toMatchObject({ allOk: true, markRefunded: false });
    const s = summarizeRefunds([ok("p1"), ok("p2", "failed")], 0);
    expect(s).toMatchObject({ allOk: false, markRefunded: false });
    expect(s.failed.map((a) => a.paymentId)).toEqual(["p2"]);
    expect(summarizeRefunds([ok("p1", "error")], 0).markRefunded).toBe(false);
    expect(summarizeRefunds([], 0).markRefunded).toBe(false);
  });
});

describe("página pública: tope por IP en el middleware", () => {
  it("sólo cuenta /arrepentimiento", () => {
    expect(isWithdrawalPath("/arrepentimiento")).toBe(true);
    expect(isWithdrawalPath("/arrepentimiento/")).toBe(true);
    expect(isWithdrawalPath("/login")).toBe(false);
    expect(limitWithdrawalPage("/login", new Headers())).toBeNull();
  });

  it("pasado el tope por IP contesta 429", () => {
    const l = new IpRateLimiter(WITHDRAWAL_PAGE_IP_LIMIT_PER_MIN);
    const h = new Headers({ "x-forwarded-for": "203.0.113.9" });
    const now = 1_000_000;
    for (let i = 0; i < WITHDRAWAL_PAGE_IP_LIMIT_PER_MIN; i++) expect(limitWithdrawalPage("/arrepentimiento", h, now, l)).toBeNull();
    const res = limitWithdrawalPage("/arrepentimiento", h, now, l);
    expect(res?.status).toBe(429);
    // Otra IP sigue entrando.
    expect(limitWithdrawalPage("/arrepentimiento", new Headers({ "x-forwarded-for": "203.0.113.10" }), now, l)).toBeNull();
  });
});

describe("migración 20270204160000", () => {
  it("la tabla no da ningún privilegio a anon ni escritura a authenticated", () => {
    expect(MIGRATION).toContain("alter table public.platform_withdrawal_requests enable row level security;");
    expect(MIGRATION).toContain("revoke all on table public.platform_withdrawal_requests from public, anon, authenticated;");
    expect(MIGRATION).toContain("grant select on table public.platform_withdrawal_requests to authenticated;");
    expect(MIGRATION).not.toMatch(/grant [^;]*(insert|update|delete)[^;]* on table public\.platform_withdrawal_requests to (anon|authenticated)/i);
    expect(MIGRATION).not.toMatch(/on table public\.platform_withdrawal_requests to anon/);
    // Lectura sólo del staff con el header del panel interno (nunca is_internal()).
    expect(MIGRATION).toContain(
      "using ((select internal_scope()) and (select platform_staff_billing_role()) in ('cobranzas', 'admin', 'super_admin'));",
    );
    expect(MIGRATION).not.toMatch(/is_internal\(\)/);
  });

  it("toda función nueva es SECURITY DEFINER con search_path fijo y grants explícitos", () => {
    const names = [...MIGRATION.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThanOrEqual(12);
    for (const n of names) {
      const body = fnBody(n);
      expect(body, n).toMatch(/set search_path = public, (extensions, )?pg_temp/);
      if (n !== "_withdrawal_html") expect(body, n).toContain("security definer");
      expect(MIGRATION, n).toMatch(new RegExp(`revoke all on function public\\.${n}\\(`));
    }
  });

  it("sólo public_withdrawal_request se le da a anon, con rate limit e IP confiable", () => {
    const grantsToAnon = [...MIGRATION.matchAll(/grant execute on function public\.([a-z_]+)\([^)]*\) to anon/g)].map((m) => m[1]);
    expect(grantsToAnon).toEqual(["public_withdrawal_request"]);
    const body = fnBody("public_withdrawal_request");
    expect(body).toContain("_public_request_ip()");
    expect(body).not.toContain("x-forwarded-for");
    expect(body).toMatch(/_public_rate_hit\('public_withdrawal_request:ip', v_ip, 5, interval '10 minutes'\)/);
    expect(body).toMatch(/_public_rate_hit\('public_withdrawal_request:email', v_email, 3, interval '10 minutes'\)/);
    expect(body).toMatch(/_public_rate_hit\('public_withdrawal_request:all', 'all', 300, interval '10 minutes'\)/);
    expect(body).toContain("p_website"); // honeypot
    expect(body).toContain("insert into audit_logs");
    expect(body).toContain("_withdrawal_notify_received");
  });

  it("el plazo es de 10 días corridos y se mide a la fecha del pedido", () => {
    expect(WITHDRAWAL_TERM_DAYS).toBe(10);
    expect(fnBody("platform_withdrawal_contract")).toContain("platform_ar_date(contracted_at) + 10");
    const resolve = fnBody("internal_withdrawal_resolve");
    expect(resolve).toContain("platform_ar_date(v_req.created_at) <= v_c.deadline_date");
    expect(resolve).toContain("raise exception 'out_of_term'");
    expect(resolve).toContain("raise exception 'in_term'");
  });

  it("cada paso escribe audit_logs", () => {
    for (const action of ["withdrawal_requested", "withdrawal_cancel_scheduled", "withdrawal_rejected", "withdrawal_approved", "withdrawal_refunded"]) {
      expect(MIGRATION, action).toContain(`'${action}'`);
    }
  });

  it("el reintegro es idempotente y deja la NC pendiente de H130", () => {
    const body = fnBody("_withdrawal_apply_refund");
    expect(body).toContain("if v_req.status = 'refunded' then\n    return v_req;");
    for (const k of ["'wdr-void:'", "'wdr-rev:'", "'wdr-nc:'"]) expect(body, k).toContain(k);
    expect(body).toContain("on conflict (idempotency_key) do nothing");
    expect(body).toContain("'credit_note', 'withdrawal'");
    expect(MIGRATION).toContain("check (concept in ('interest_collected', 'interest_month', 'interest_waiver', 'withdrawal'))");
  });

  it("los guards de rol van primero", () => {
    expect(fnBody("internal_withdrawal_resolve")).toMatch(/declare\n\s+v_role\s+text := platform_assert_billing_operator\(\);/);
    expect(fnBody("internal_withdrawal_mark_refunded")).toMatch(/declare\n\s+v_role text := platform_assert_billing_operator\(\);/);
    expect(fnBody("owner_withdraw_subscription")).toMatch(/begin\n\s+if v_tid is null or not is_tenant_owner\(\) then/);
  });

  it("revisión: lock del dueño, NC sólo de lo cobrado, plan desactualizado y pedido del dueño sin rechazo por contrato", () => {
    expect(fnBody("owner_withdraw_subscription")).toContain("pg_advisory_xact_lock(hashtextextended('platform_withdrawal:'");
    const refund = fnBody("_withdrawal_apply_refund");
    expect(refund).toContain("v_charge.status in ('paid', 'partially_paid')");
    expect(refund).toContain("raise exception 'plan_outdated'");
    expect(fnBody("internal_withdrawal_resolve")).toContain("raise exception 'owner_request_has_contract'");
    expect(fnBody("internal_withdrawal_requests")).toContain("perform platform_assert_billing_operator();");
  });
});

describe("copy legal", () => {
  it("el link se llama como pide la Res. 424/2020 y el texto queda marcado a validar", () => {
    expect(WITHDRAWAL_LINK_LABEL.toLowerCase()).toBe("botón de arrepentimiento");
    expect(WITHDRAWAL_LEGAL_STATUS).toMatch(/abogado/);
    expect(WITHDRAWAL_COPY.intro).toMatch(/10 días corridos/);
    expect(WITHDRAWAL_COPY.rights.join(" ")).toMatch(/24 horas/);
  });

  it("los errores de la RPC se traducen", () => {
    expect(withdrawalErrorMessage("rate_limited")).toBe(WITHDRAWAL_COPY.errors.rate_limited);
    expect(withdrawalErrorMessage("invalid_doc")).toBe(WITHDRAWAL_COPY.errors.invalid_doc);
    expect(withdrawalErrorMessage("boom")).toBe(WITHDRAWAL_COPY.errors.generic);
  });
});
