// @vitest-environment node
// =============================================================================
// PAY-15 (ADR-290) · payment_transactions_v y payment_tx_state
// (migración 20270211130000_pay15_estado_transacciones).
//
//   1. Paridad SQL = TS: payment_tx_state contra lib/payments/txState.ts sobre
//      las filas de tests/fixtures/txStateCases.ts.
//   2. Estados derivados de datos reales: iniciada, rechazada, anulada,
//      vencido → aprobado tarde (PAY-26), reintegro total y parcial (Talo y
//      devolución desde el panel del procesador), conciliada (línea de
//      liquidación y payments.reconciled_at), disputa abierta y perdida.
//   3. Aislamiento: el dueño de otro negocio no ve las transacciones; el
//      cajero no ve ninguna (disputas y liquidaciones son de dueño /
//      encargado); anon no tiene SELECT.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { txState } from "@/lib/payments/txState";
import { TX_STATE_CASES } from "../fixtures/txStateCases";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `ptx-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const NUM_BASE = 880000 + Math.floor(Math.random() * 9000) * 10;

type TxRow = {
  source: string;
  id: string;
  tenant_id: string;
  intent_id: string | null;
  payment_id: string | null;
  sale_id: string | null;
  provider_key: string;
  amount: number;
  refunded: number;
  state: string;
  card_brand: string | null;
  card_last4: string | null;
  in_dispute: boolean;
  settled_at: string | null;
};

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown>) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

const ctx = {} as {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  storeA: string;
  storeB: string;
  owner: SupabaseClient;
  cashier: SupabaseClient;
  ownerB: SupabaseClient;
  userIds: string[];
  ids: Record<string, string>;
};

async function makeUser(email: string, tenantId: string, role: string) {
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  ctx.userIds.push(id);
  await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await ctx.admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return client;
}

async function storeOf(tenantId: string, name: string): Promise<string> {
  const { data, error } = await ctx.admin.from("stores").insert({ tenant_id: tenantId, name, is_default: true }).select("id").single();
  if (error || !data) throw error ?? new Error("store");
  return (data as { id: string }).id;
}

async function intent(key: string, tenant: string, status: string, amount = 1000, provider = "mercadopago") {
  const { data, error } = await ctx.admin
    .from("mp_payment_intents")
    .insert({ tenant_id: tenant, amount, provider_key: provider, status })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error(`intent ${key}`);
  ctx.ids[key] = (data as { id: string }).id;
  return ctx.ids[key]!;
}

let saleSeq = 0;
async function sale(tenant: string, store: string, total: number): Promise<string> {
  saleSeq += 1;
  const { data, error } = await ctx.admin
    .from("sales")
    .insert({ tenant_id: tenant, store_id: store, number: NUM_BASE + saleSeq, subtotal: total, total })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("sale");
  return (data as { id: string }).id;
}

async function insert(table: string, row: Record<string, unknown>) {
  const { error } = await ctx.admin.from(table).insert(row as never);
  if (error) throw new Error(`${table}: ${error.message}`);
}

async function viewAs(c: SupabaseClient): Promise<{ rows: TxRow[]; error: { message: string } | null }> {
  const { data, error } = await c.from("payment_transactions_v" as never).select("*");
  return { rows: (data ?? []) as unknown as TxRow[], error: error as { message: string } | null };
}

async function byId(c: SupabaseClient = ctx.owner): Promise<Map<string, TxRow>> {
  const { rows, error } = await viewAs(c);
  expect(error).toBeNull();
  return new Map(rows.map((r) => [r.id, r]));
}

describe.skipIf(!enabled)("PAY-15 · payment_transactions_v", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.ids = {};
    const { data: tenants, error } = await ctx.admin
      .from("tenants")
      .insert([
        { name: `PTx A ${STAMP}`, slug: `${STAMP}-a`, status: "active" },
        { name: `PTx B ${STAMP}`, slug: `${STAMP}-b`, status: "active" },
      ])
      .select("id");
    if (error || !tenants) throw error ?? new Error("tenants");
    ctx.tenantA = (tenants[0] as { id: string }).id;
    ctx.tenantB = (tenants[1] as { id: string }).id;
    ctx.storeA = await storeOf(ctx.tenantA, `Local A ${STAMP}`);
    ctx.storeB = await storeOf(ctx.tenantB, `Local B ${STAMP}`);

    ctx.owner = await makeUser(`owner-a-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.cashier = await makeUser(`cajero-a-${STAMP}@test.local`, ctx.tenantA, "cashier");
    ctx.ownerB = await makeUser(`owner-b-${STAMP}@test.local`, ctx.tenantB, "owner");

    const A = ctx.tenantA;
    await intent("pending", A, "pending");
    await intent("rejected", A, "rejected");
    await intent("cancelled", A, "cancelled");
    await intent("late", A, "expired");

    // Talo: reintegro total y parcial (Cobros QR / devolución de mercadería).
    const taloFull = await intent("taloFull", A, "approved", 1000, "talo");
    await insert("talo_refunds", {
      tenant_id: A, intent_id: taloFull, payment_id: `talo-${STAMP}-1`, kind: "full", refund_type: "FULL", amount: 1000, status: "refunded",
    });
    const taloPartial = await intent("taloPartial", A, "approved", 1000, "talo");
    await insert("talo_refunds", {
      tenant_id: A, intent_id: taloPartial, payment_id: `talo-${STAMP}-2`, kind: "return", refund_type: "PARTIAL", amount: 300, status: "refunded",
    });
    // Un sobrepago devuelto (excess) y uno fallido no cuentan.
    await insert("talo_refunds", {
      tenant_id: A, intent_id: taloPartial, payment_id: `talo-${STAMP}-2`, kind: "excess", refund_type: "PARTIAL", amount: 50, status: "refunded",
    });
    await insert("talo_refunds", {
      tenant_id: A, intent_id: taloPartial, payment_id: `talo-${STAMP}-2`, kind: "return", refund_type: "PARTIAL", amount: 200, status: "failed",
    });

    // QR con venta y pago (reference = intent), conciliado por la liquidación.
    // Proveedor sin feature de plan (clover): el trigger payments_assert_method
    // gatea el pago 'qr' por el proveedor del intent y el negocio no tiene plan.
    const settled = await intent("settled", A, "approved", 1500, "clover");
    const settledSale = await sale(A, ctx.storeA, 1500);
    ctx.ids.settledSale = settledSale;
    await ctx.admin.from("mp_payment_intents").update({ sale_id: settledSale }).eq("id", settled);
    const { data: pay, error: payErr } = await ctx.admin
      .from("payments")
      .insert({ tenant_id: A, sale_id: settledSale, method: "qr", amount: 1500, reference: settled } as never)
      .select("id")
      .single();
    if (payErr || !pay) throw payErr ?? new Error("payment");
    ctx.ids.settledPayment = (pay as { id: string }).id;
    await insert("settlement_lines", {
      tenant_id: A, provider_key: "mercadopago", line_key: `${STAMP}-l1`, external_id: `${STAMP}-l1`,
      operation_at: new Date().toISOString(), gross: 1500, fee: 0, taxes: 0, net: 1500,
      intent_id: settled, payment_id: ctx.ids.settledPayment, match_status: "matched",
      matched_at: "2026-12-30T12:00:00Z", card_brand: "Visa", last4: "4242",
    });

    // Contracargo abierto (sobre una conciliada) y uno perdido.
    const disputed = await intent("disputed", A, "approved");
    await insert("settlement_lines", {
      tenant_id: A, provider_key: "mercadopago", line_key: `${STAMP}-l2`, external_id: `${STAMP}-l2`,
      operation_at: new Date().toISOString(), gross: 1000, fee: 0, taxes: 0, net: 1000,
      intent_id: disputed, match_status: "matched", matched_at: new Date().toISOString(),
    });
    await insert("payment_disputes", {
      tenant_id: A, provider_key: "mercadopago", kind: "chargeback", dispute_key: `${STAMP}-cb1`,
      provider_payment_id: `${STAMP}-p1`, intent_id: disputed, amount: 1000, status: "open",
    });
    const lost = await intent("lost", A, "approved");
    await insert("payment_disputes", {
      tenant_id: A, provider_key: "mercadopago", kind: "chargeback", dispute_key: `${STAMP}-cb2`,
      provider_payment_id: `${STAMP}-p2`, intent_id: lost, amount: 1000, status: "lost", resolved_at: new Date().toISOString(),
    });

    // Devolución total hecha desde el panel de MP (origin provider) y una del
    // POS (origin pos: ya contada por mp_refunds, no se suma).
    const panel = await intent("panelRefund", A, "approved");
    await insert("payment_disputes", {
      tenant_id: A, provider_key: "mercadopago", kind: "refund", dispute_key: `${STAMP}-rf1`,
      provider_payment_id: `${STAMP}-p3`, intent_id: panel, amount: 1000, status: "refunded", origin: "provider",
    });
    const posOrigin = await intent("posOrigin", A, "approved");
    await insert("payment_disputes", {
      tenant_id: A, provider_key: "mercadopago", kind: "refund", dispute_key: `${STAMP}-rf2`,
      provider_payment_id: `${STAMP}-p4`, intent_id: posOrigin, amount: 1000, status: "refunded", origin: "pos",
    });

    // Tarjeta de terminal no integrada (sin intent), marcada como conciliada.
    const cardSale = await sale(A, ctx.storeA, 800);
    ctx.ids.cardSale = cardSale;
    const { data: card, error: cardErr } = await ctx.admin
      .from("payments")
      .insert({
        tenant_id: A, sale_id: cardSale, method: "debit", amount: 800,
        card_voucher: { marca: "Mastercard", ultimos4: "5555 1234", lote: "1", cupon: "2" },
        reconciled_at: "2026-12-29T10:00:00Z",
      } as never)
      .select("id")
      .single();
    if (cardErr || !card) throw cardErr ?? new Error("card payment");
    ctx.ids.card = (card as { id: string }).id;
    // Medio sin procesador (other, sin feature de plan): no es una transacción de cobro.
    const { data: cash, error: cashErr } = await ctx.admin
      .from("payments")
      .insert({ tenant_id: A, sale_id: cardSale, method: "other", amount: 1 } as never)
      .select("id")
      .single();
    if (cashErr || !cash) throw cashErr ?? new Error("other payment");
    ctx.ids.cash = (cash as { id: string }).id;

    // Negocio B.
    await intent("bApproved", ctx.tenantB, "approved", 777);
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      await admin.from("payment_disputes").delete().eq("tenant_id", t);
      await admin.from("settlement_lines").delete().eq("tenant_id", t);
      await admin.from("talo_refunds").delete().eq("tenant_id", t);
      await admin.from("payments").delete().eq("tenant_id", t);
      await admin.from("mp_payment_intents").delete().eq("tenant_id", t);
      await admin.from("sales").delete().eq("tenant_id", t);
      await admin.from("tenant_users").delete().eq("tenant_id", t);
      await admin.from("stores").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds ?? []) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  });

  it("paridad: payment_tx_state (SQL) = txState (TS) en todas las filas de ejemplo", async () => {
    for (const c of TX_STATE_CASES) {
      const { data, error } = await rpc(ctx.owner, "payment_tx_state", {
        p_intent_status: c.input.intentStatus,
        p_amount: c.input.amount,
        p_refunded: c.input.refunded,
        p_open_dispute: c.input.openDispute,
        p_chargeback_lost: c.input.chargebackLost,
        p_settled: c.input.settled,
      });
      expect(error, JSON.stringify(c.input)).toBeNull();
      expect(data, JSON.stringify(c.input)).toBe(txState(c.input));
      expect(data, JSON.stringify(c.input)).toBe(c.expected);
    }
  });

  it("anon no ejecuta payment_tx_state ni lee la vista", async () => {
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const fn = await rpc(anon, "payment_tx_state", {
      p_intent_status: "approved", p_amount: 1, p_refunded: 0, p_open_dispute: false, p_chargeback_lost: false, p_settled: false,
    });
    expect(fn.error?.message ?? "").toMatch(/permission denied/);
    const view = await viewAs(anon);
    expect(view.error?.message ?? "").toMatch(/permission denied/);
    expect(view.rows).toEqual([]);
  });

  it("estados iniciales: iniciada, rechazada, anulada (cancelado y vencido)", async () => {
    const m = await byId();
    expect(m.get(ctx.ids.pending!)?.state).toBe("iniciada");
    expect(m.get(ctx.ids.rejected!)?.state).toBe("rechazada");
    expect(m.get(ctx.ids.cancelled!)?.state).toBe("anulada");
    expect(m.get(ctx.ids.late!)?.state).toBe("anulada");
    expect(m.get(ctx.ids.pending!)).toMatchObject({ source: "intent", intent_id: ctx.ids.pending, refunded: 0, in_dispute: false, settled_at: null });
  });

  it("vencido que se aprueba tarde (PAY-26) pasa a autorizada", async () => {
    const { error } = await ctx.admin.from("mp_payment_intents").update({ status: "approved" }).eq("id", ctx.ids.late!).eq("status", "expired");
    expect(error).toBeNull();
    const m = await byId();
    expect(m.get(ctx.ids.late!)?.state).toBe("autorizada");
  });

  it("reintegros: total → reversada; parcial → sigue autorizada con lo devuelto", async () => {
    const m = await byId();
    expect(m.get(ctx.ids.taloFull!)).toMatchObject({ state: "reversada", refunded: 1000, provider_key: "talo" });
    // 300 hechos; el excess (50) y el fallido (200) no cuentan.
    expect(m.get(ctx.ids.taloPartial!)).toMatchObject({ state: "autorizada", refunded: 300 });
    // Devolución desde el panel de MP: reversada. La de origin 'pos' no se suma.
    expect(m.get(ctx.ids.panelRefund!)).toMatchObject({ state: "reversada", refunded: 1000 });
    expect(m.get(ctx.ids.posOrigin!)).toMatchObject({ state: "autorizada", refunded: 0 });
  });

  it("conciliada por la liquidación, con pago y venta; el pago del intent no se duplica", async () => {
    const m = await byId();
    const row = m.get(ctx.ids.settled!);
    expect(row).toMatchObject({
      source: "intent",
      state: "conciliada",
      payment_id: ctx.ids.settledPayment,
      sale_id: ctx.ids.settledSale,
      card_brand: "Visa",
      card_last4: "4242",
    });
    expect(new Date(row!.settled_at!).toISOString()).toBe("2026-12-30T12:00:00.000Z");
    expect(m.has(ctx.ids.settledPayment!)).toBe(false);
  });

  it("disputas: abierta → en_disputa (gana a conciliada); contracargo perdido → reversada", async () => {
    const m = await byId();
    expect(m.get(ctx.ids.disputed!)).toMatchObject({ state: "en_disputa", in_dispute: true });
    expect(m.get(ctx.ids.disputed!)?.settled_at).not.toBeNull();
    expect(m.get(ctx.ids.lost!)).toMatchObject({ state: "reversada", in_dispute: false });
  });

  it("tarjeta sin intent: fila 'payment' conciliada con marca y últimos 4; un medio sin procesador no aparece", async () => {
    const m = await byId();
    const row = m.get(ctx.ids.card!);
    expect(row).toMatchObject({
      source: "payment",
      intent_id: null,
      payment_id: ctx.ids.card,
      sale_id: ctx.ids.cardSale,
      state: "conciliada",
      card_brand: "Mastercard",
      card_last4: "1234",
    });
    expect(m.has(ctx.ids.cash!)).toBe(false);
  });

  it("columnas: sin datos de tarjeta salvo marca y últimos 4", async () => {
    const { rows } = await viewAs(ctx.owner);
    expect(rows.length).toBeGreaterThan(0);
    expect(Object.keys(rows[0]!).sort()).toEqual(
      [
        "amount", "card_brand", "card_last4", "created_at", "id", "in_dispute", "intent_id", "intent_status", "method",
        "payment_id", "provider_key", "refunded", "sale_id", "settled_at", "source", "state", "store_id", "tenant_id", "updated_at",
      ].sort(),
    );
  });

  it("aislamiento: cada dueño ve sólo su negocio; el cajero no ve transacciones", async () => {
    const a = await viewAs(ctx.owner);
    expect(a.error).toBeNull();
    expect(a.rows.every((r) => r.tenant_id === ctx.tenantA)).toBe(true);
    expect(a.rows.some((r) => r.id === ctx.ids.bApproved)).toBe(false);

    const filtered = await ctx.owner.from("payment_transactions_v" as never).select("id").eq("tenant_id", ctx.tenantB);
    expect(filtered.error).toBeNull();
    expect(filtered.data ?? []).toEqual([]);

    const b = await viewAs(ctx.ownerB);
    expect(b.error).toBeNull();
    expect(b.rows.map((r) => r.id)).toEqual([ctx.ids.bApproved]);
    expect(b.rows[0]).toMatchObject({ state: "autorizada", amount: 777 });

    const cashier = await viewAs(ctx.cashier);
    expect(cashier.error).toBeNull();
    expect(cashier.rows).toEqual([]);
  });

  it("la vista no se escribe desde el cliente", async () => {
    const { error } = await ctx.owner.from("payment_transactions_v" as never).delete().eq("id", ctx.ids.pending!);
    expect(error?.message ?? "").toMatch(/permission denied|cannot delete/);
  });

  it("agrupar por estado no da error (aceptación de la tarjeta)", async () => {
    const { rows, error } = await viewAs(ctx.owner);
    expect(error).toBeNull();
    const counts = rows.reduce<Record<string, number>>((acc, r) => ((acc[r.state] = (acc[r.state] ?? 0) + 1), acc), {});
    expect(Object.keys(counts).sort()).toEqual(
      ["anulada", "autorizada", "conciliada", "en_disputa", "iniciada", "rechazada", "reversada"],
    );
  });
});
