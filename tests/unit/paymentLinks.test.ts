// @vitest-environment node
// PAY-25 (ADR-300) · Links de pago reutilizables de Mercado Pago.
//   · Lógica pura de la Edge pública mp_payment_link y del webhook
//     (supabase/functions/_shared/paymentLink.ts).
//   · Helpers de la UI (modules/payments/paymentLinks.ts).
//   · Feature links_pago: copy, comparación de planes y gating server-side.
//   · Contrato de la migración 20270212160000, de grants.expected.json, del
//     manifiesto de roles y del registro de Edges públicas.
// Lo que pasa contra la base (usos, vencimiento, pago duplicado, RLS) está en
// tests/integration/rls-payment-links.test.ts; el webhook, en
// tests/unit/mpWebhooks.test.ts ("PAY-25").
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkoutAmount,
  isLinkId,
  isMpPaymentId,
  linkNotificationUrl,
  linkPaymentAmountOk,
  linkPreferenceBody,
  parseEnvHint,
  paymentLinkState as edgeState,
  pickInitPoint,
} from "@/supabase/functions/_shared/paymentLink";
import {
  paymentLinkErrorMessage,
  paymentLinkState,
  paymentLinkUrl,
  paymentLinkWhatsappMessage,
  publicLinkClosedMessage,
  usesLabel,
  validatePaymentLinkForm,
} from "@/modules/payments/paymentLinks";
import { FEATURE_INFO, featureInfo, featureRequires } from "@/lib/saas/featureInfo";
import { diffPlans, type ComparableFeature, type ComparablePlan } from "@/lib/saas/planComparison";
import { RPC_ROLE_MANIFEST } from "@/tests/fixtures/rpcRoleManifest";

const ROOT = join(__dirname, "..", "..");
const src = (p: string) => readFileSync(join(ROOT, p), "utf8").replace(/\r\n/g, "\n");
const sql = src("supabase/migrations/20270212160000_pay25_links_reutilizables.sql");
const code = sql.replace(/--.*$/gm, "");
const ws = (s: string) => s.replace(/\s+/g, " ").trim();
const body = (name: string) => {
  const i = code.indexOf(`create or replace function ${name}(`);
  expect(i, name).toBeGreaterThanOrEqual(0);
  const end = code.indexOf("$$;", code.indexOf("$$", i) + 2);
  return code.slice(i, end);
};

const NOW = new Date("2027-01-10T12:00:00Z");
const LINK = "5a5a5a5a-1111-4222-8333-444444444444";
const base = { status: "active" as "active" | "exhausted" | "cancelled", expires_at: "2027-02-01T00:00:00Z", max_uses: null as number | null, uses_count: 0, deleted_at: null };

describe("PAY-25 · estado efectivo del link (servidor y UI)", () => {
  it.each([edgeState, paymentLinkState])("vivo, vencido, agotado y anulado", (fn) => {
    expect(fn(base, NOW)).toBe("active");
    expect(fn({ ...base, expires_at: "2027-01-10T11:59:59Z" }, NOW)).toBe("expired");
    expect(fn({ ...base, expires_at: "no-es-fecha" }, NOW)).toBe("expired");
    expect(fn({ ...base, max_uses: 3, uses_count: 3 }, NOW)).toBe("exhausted");
    expect(fn({ ...base, max_uses: 3, uses_count: 2 }, NOW)).toBe("active");
    expect(fn({ ...base, status: "exhausted" }, NOW)).toBe("exhausted");
    expect(fn({ ...base, status: "cancelled", deleted_at: "2027-01-01T00:00:00Z" }, NOW)).toBe("cancelled");
    // Anulado gana sobre vencido; vencido gana sobre agotado.
    expect(fn({ ...base, status: "cancelled", expires_at: "2026-01-01T00:00:00Z" }, NOW)).toBe("cancelled");
    expect(fn({ ...base, status: "exhausted", expires_at: "2026-01-01T00:00:00Z" }, NOW)).toBe("expired");
  });
});

describe("PAY-25 · monto del checkout y antifraude del webhook", () => {
  it("monto fijo: ignora el del cuerpo", () => {
    expect(checkoutAmount(2500, 1)).toEqual({ ok: true, amount: 2500 });
    expect(checkoutAmount("1999.999", undefined)).toEqual({ ok: true, amount: 2000 });
  });

  it("monto abierto: entre $1 y el tope, redondeado al centavo", () => {
    expect(checkoutAmount(null, 150.555)).toEqual({ ok: true, amount: 150.56 });
    expect(checkoutAmount(null, "300")).toEqual({ ok: true, amount: 300 });
    for (const bad of [0, 0.5, -1, "abc", null, undefined, Infinity, 100_000_000]) {
      expect(checkoutAmount(null, bad)).toEqual({ ok: false, error: "invalid_amount" });
    }
  });

  it("webhook: fijo exige el monto exacto (±1 centavo); abierto acepta cualquier monto válido", () => {
    expect(linkPaymentAmountOk(2500, 2500)).toBe(true);
    expect(linkPaymentAmountOk(2500.01, "2500")).toBe(true);
    expect(linkPaymentAmountOk(2499, 2500)).toBe(false);
    expect(linkPaymentAmountOk(777.5, null)).toBe(true);
    expect(linkPaymentAmountOk(0, null)).toBe(false);
    expect(linkPaymentAmountOk(Number.NaN, null)).toBe(false);
  });

  it("ids: uuid de link y id numérico de pago de MP", () => {
    expect(isLinkId(LINK)).toBe(true);
    expect(isLinkId("x")).toBe(false);
    expect(isMpPaymentId("70000000001")).toBe(true);
    expect(isMpPaymentId("70000000001/../x")).toBe(false);
    expect(parseEnvHint("test")).toBe("test");
    expect(parseEnvHint("staging")).toBeNull();
  });

  it("preferencia: external_reference = link, aviso a mp_webhook?link y vence con el link", () => {
    const url = linkNotificationUrl("https://x.supabase.co", LINK, "prod");
    expect(url).toBe(`https://x.supabase.co/functions/v1/mp_webhook?link=${LINK}&env=prod`);
    const pref = linkPreferenceBody({ linkId: LINK, title: "Seña", amount: 2500, expiresAt: "2027-02-01T00:00:00Z", notificationUrl: url, now: NOW });
    expect(pref).toMatchObject({
      external_reference: LINK,
      notification_url: url,
      binary_mode: true,
      expires: true,
      expiration_date_to: "2027-02-01T00:00:00.000Z",
      items: [{ title: "Seña", quantity: 1, unit_price: 2500, currency_id: "ARS" }],
    });
    expect(pickInitPoint("test", { init_point: "a", sandbox_init_point: "b" })).toBe("b");
    expect(pickInitPoint("prod", { init_point: "a", sandbox_init_point: "b" })).toBe("a");
  });
});

describe("PAY-25 · helpers de la UI", () => {
  it("formulario: título, monto, usos y vencimiento", () => {
    const f = { title: " Seña ", openAmount: false, amount: "2500", limitUses: true, maxUses: "1", expiresAt: "2027-01-20T23:59" };
    const ok = validatePaymentLinkForm(f, NOW);
    expect(ok).toMatchObject({ ok: true, title: "Seña", amount: 2500, maxUses: 1 });
    expect(validatePaymentLinkForm({ ...f, openAmount: true, limitUses: false }, NOW)).toMatchObject({ ok: true, amount: null, maxUses: null });
    expect(validatePaymentLinkForm({ ...f, title: "  " }, NOW)).toEqual({ ok: false, error: "Poné un título" });
    expect(validatePaymentLinkForm({ ...f, amount: "0" }, NOW)).toMatchObject({ ok: false });
    expect(validatePaymentLinkForm({ ...f, maxUses: "1.5" }, NOW)).toMatchObject({ ok: false });
    expect(validatePaymentLinkForm({ ...f, expiresAt: "2027-01-01T00:00" }, NOW)).toMatchObject({ ok: false });
    expect(validatePaymentLinkForm({ ...f, expiresAt: "2028-06-01T00:00" }, NOW)).toMatchObject({ ok: false });
  });

  it("textos: usos, URL pública, WhatsApp y página cerrada", () => {
    expect(usesLabel({ uses_count: 1, max_uses: null })).toBe("1 uso");
    expect(usesLabel({ uses_count: 3, max_uses: 10 })).toBe("3 de 10 usos");
    expect(paymentLinkUrl("https://app.ninja/", LINK)).toBe(`https://app.ninja/pagar/l/${LINK}`);
    expect(paymentLinkWhatsappMessage({ title: "Seña", amount: "$ 2.500", url: "u", business: "Kiosco" })).toBe(
      "Hola! Te paso el link para pagar Seña ($ 2.500) de Kiosco con Mercado Pago: u",
    );
    expect(publicLinkClosedMessage("active")).toBeNull();
    expect(publicLinkClosedMessage("expired")).toMatch(/venció/);
    expect(publicLinkClosedMessage("exhausted")).toMatch(/no acepta más pagos/);
    expect(publicLinkClosedMessage("not_found")).toMatch(/No encontramos/);
    expect(paymentLinkErrorMessage(new Error("feature_not_in_plan: links_pago"))).toMatch(/no están incluidos en tu plan/);
    expect(paymentLinkErrorMessage(new Error("forbidden"))).toMatch(/dueño o el encargado/);
  });
});

describe("PAY-25 · feature links_pago", () => {
  it("copy en featureInfo: Pro, depende de Mercado Pago (mismo plan)", () => {
    expect(featureInfo("links_pago")).toMatchObject({ minPlan: "Pro" });
    expect(featureRequires("links_pago")).toEqual(["mercado_pago"]);
    expect(FEATURE_INFO.links_pago?.minPlan).toBe(FEATURE_INFO.mercado_pago?.minPlan);
  });

  it("la comparación de planes la muestra como diferencia Start → Pro (derivada de la matriz)", () => {
    const features: ComparableFeature[] = [{ key: "links_pago", label: "Links de pago reutilizables", grupo: "integraciones", is_basic: false, sort: 182 }];
    const start: ComparablePlan = { key: "start", name: "Start", sort: 1, modules: { links_pago: false } };
    const pro: ComparablePlan = { key: "pro", name: "Pro", sort: 2, modules: { links_pago: true } };
    expect(JSON.stringify(diffPlans(start, pro, features))).toContain("links_pago");
  });

  it("migración: key OPTIONAL, desde Pro, sólo donde falta", () => {
    expect(ws(code)).toContain("'integraciones', false, 182)");
    expect(ws(code)).toContain("case when p.key in ('pro', 'business', 'enterprise') then true when p.key = 'start' then false");
    expect(ws(code)).toContain("not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'links_pago')");
  });

  it("gating server-side: alta (RPC y trigger) y Edge pública", () => {
    expect(body("payment_link_create")).toContain("tenant_has_feature_for(v_tenant, 'links_pago')");
    expect(body("payment_link_create")).toContain("tenant_has_feature_for(v_tenant, 'mercado_pago')");
    expect(body("trg_payment_links_guard")).toContain("tenant_has_feature_for(new.tenant_id, 'links_pago')");
    expect(body("trg_payment_links_guard")).toContain("tenant_has_feature_for(new.tenant_id, 'mercado_pago')");
    const edge = src("supabase/functions/mp_payment_link/index.ts");
    expect(edge).toContain('rpc("tenant_has_feature_for", { p_tenant: link.tenant_id, p_key: key })');
    expect(src("supabase/functions/_shared/paymentLink.ts")).toContain('["links_pago", "mercado_pago"]');
    // Un pago que ya entró se registra aunque el plan haya bajado (la plata entró).
    expect(body("_payment_link_record")).not.toContain("tenant_has_feature");
  });
});

describe("PAY-25 · migración", () => {
  it("un intent por pago de MP: índice único + chequeo previo + lock", () => {
    expect(ws(code)).toContain(
      "create unique index if not exists mpi_link_payment_uq on mp_payment_intents (tenant_id, mp_payment_id) where purpose in ('payment_link', 'extra_payment');",
    );
    for (const fn of ["_payment_link_record", "_mp_intent_extra_payment"]) {
      expect(body(fn)).toContain("on conflict (tenant_id, mp_payment_id) where purpose in ('payment_link', 'extra_payment') do nothing");
      expect(body(fn)).toMatch(/where tenant_id = v_\w\.tenant_id and mp_payment_id = v_pid/);
    }
    expect(body("_payment_link_record")).toContain("from payment_links where id = p_link for update");
    expect(body("_mp_intent_extra_payment")).toContain("from mp_payment_intents where id = p_intent for update");
  });

  it("el trigger cuenta los usos y agota el link; un pago de más se marca y avisa", () => {
    const t = body("trg_mpi_payment_link_paid");
    expect(t).toContain("uses_count = uses_count + 1");
    expect(ws(t)).toContain("when status = 'active' and max_uses is not null and uses_count + 1 >= max_uses then 'exhausted'");
    expect(t).toContain("perform _mp_payment_review_notify(");
    const r = body("_payment_link_record");
    for (const reason of ["link_cancelled", "link_expired", "link_exhausted"]) expect(r).toContain(`'${reason}'`);
    expect(ws(code)).toMatch(/after insert on mp_payment_intents for each row when \(new\.purpose = 'payment_link' and new\.status = 'approved'/);
  });

  it("nunca paga una venta ni toca create_sale", () => {
    expect(sql).not.toMatch(/function\s+(public\.)?create_sale/);
    expect(sql).not.toMatch(/insert into sales\b/);
    expect(ws(body("trg_mpi_account_link_guard"))).toContain(
      "if new.purpose <> 'sale' and new.sale_id is not null and old.sale_id is null then raise exception 'qr_already_charged'",
    );
    expect(sql).toContain("check (purpose in ('sale', 'account_collection', 'payment_link', 'extra_payment'))");
  });

  it("auditoría: alta, baja, pago, agotado, pago extra y revisión", () => {
    for (const a of [
      "payment_link_created",
      "payment_link_cancelled",
      "payment_link_paid",
      "payment_link_exhausted",
      "payment_link_extra_payment",
      "mp_extra_payment_recorded",
      "mp_payment_review_resolved",
    ]) {
      expect(sql).toContain(`'${a}'`);
    }
  });

  it("RLS de payment_links: dueño o encargado del negocio, staff sólo con internal_scope()", () => {
    expect(ws(code)).toContain(
      "using ( (select internal_scope()) or (tenant_id = (select current_tenant_id()) and (select is_tenant_manager())) );",
    );
    expect(code).not.toMatch(/is_internal\(\)/);
    expect(code).toContain("revoke all on payment_links from anon, authenticated;");
    expect(code).toContain("grant select on payment_links to authenticated;");
  });

  it("SECURITY DEFINER con search_path fijo y grants explícitos", () => {
    const defs = code.match(/create or replace function [\s\S]*?\$\$;/g) ?? [];
    expect(defs.length).toBe(10);
    for (const d of defs) {
      expect(d).toContain("security definer");
      expect(d).toContain("set search_path = public, pg_temp");
    }
    for (const fn of ["_payment_link_record(uuid, text, numeric, timestamptz, text)", "_mp_intent_extra_payment(uuid, text, numeric)"]) {
      expect(code).toContain(`revoke all on function ${fn} from public, anon, authenticated;`);
      expect(code).toContain(`grant execute on function ${fn} to service_role;`);
    }
    for (const fn of ["payment_link_create(text, numeric, integer, timestamptz, uuid)", "payment_link_cancel(uuid)", "mp_payment_review_resolve(uuid)"]) {
      expect(code).toContain(`revoke all on function ${fn} from public, anon;`);
      expect(code).toContain(`grant execute on function ${fn} to authenticated;`);
    }
  });

  it("toda FK nueva con su índice (SEC-19)", () => {
    for (const idx of [
      "payment_links_tenant_idx",
      "payment_links_store_id_fk_idx",
      "payment_links_secret_store_id_fk_idx",
      "mp_payment_intents_link_id_fk_idx",
      "mp_payment_intents_parent_intent_id_fk_idx",
    ]) {
      expect(code).toContain(`create index if not exists ${idx}`);
    }
  });

  it("grants.expected.json, manifiesto de roles y registro de Edges públicas", () => {
    const g = JSON.parse(src("supabase/security/grants.expected.json")) as {
      functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean }[];
      tables: { name: string; anon: string; authenticated: string; rls: boolean; policies: number }[];
    };
    const by = new Map(g.functions.map((f) => [f.sig, f]));
    const internal = [
      "_payment_link_record(p_link uuid, p_mp_payment_id text, p_amount numeric, p_paid_at timestamp with time zone, p_env text)",
      "_mp_intent_extra_payment(p_intent uuid, p_mp_payment_id text, p_amount numeric)",
      "_mp_payment_review_notify(p_tenant uuid, p_reason text, p_amount numeric, p_mp_payment_id text)",
      "trg_mpi_payment_link_paid()",
      "trg_payment_links_guard()",
      "trg_payment_links_audit()",
    ];
    for (const s of internal) expect(by.get(s), s).toMatchObject({ anon: false, authenticated: false, secdef: true });
    const rpcs = [
      "payment_link_create(p_title text, p_amount numeric, p_max_uses integer, p_expires_at timestamp with time zone, p_store_id uuid)",
      "payment_link_cancel(p_link uuid)",
      "mp_payment_review_resolve(p_intent uuid)",
    ];
    for (const s of rpcs) {
      expect(by.get(s), s).toMatchObject({ anon: false, authenticated: true, secdef: true });
      expect(RPC_ROLE_MANIFEST[s], s).toMatchObject({ min: "manager" });
    }
    expect(g.tables.find((t) => t.name === "payment_links")).toMatchObject({ anon: "", authenticated: "s", rls: true, policies: 1 });

    const reg = JSON.parse(src("supabase/security/public-edges.json")) as { functions: { name: string; auth: string[] }[] };
    expect(reg.functions.find((f) => f.name === "mp_payment_link")?.auth).toEqual(["link_token"]);
  });
});
