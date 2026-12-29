// @vitest-environment node
// =============================================================================
// PLT-53 (H168, ADR-254): nota de crédito financiera
// (financial_credit_note_create, migración 20270207270000).
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos. No llama a
// ARCA: el worker se simula con las RPC de service_role.
//
// Escenario (negocio A: facturación, cuenta corriente y contabilidad):
//   · Venta a cuenta de $10.000 (21 %) al cliente X, facturada B con CAE.
//   · El cajero (sin sales.credit_note) no puede; el dueño hace una NC del
//     10 %: $1.000 de crédito imputado a la factura, NC B asociada en la cola,
//     IVA prorrateado, asiento contable y sin mover stock. Reintento con la
//     misma clave → la misma nota. Superar lo que queda de la factura → error.
//   · NC sin factura: sólo a un cliente con cuenta corriente; sale sin venta,
//     con la alícuota general, visible para A y no para B.
// Negocio B (otro dueño) no ve nada de A ni le puede acreditar. Negocio C sin
// cuenta corriente en el plan → feature_not_in_plan.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `plt53-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type RpcRes = { data: unknown; error: { message: string; code?: string; details?: string } | null };
type Line = { kind: string; base: number; amount: number; arca_id: number | null; rate: number | null };
type NoteRes = {
  ok: boolean;
  duplicate: boolean;
  id: string;
  amount: number;
  letter: string | null;
  tax_lines: Line[];
  movement_id: string;
  fiscal_document_id: string | null;
  fiscal_status: string | null;
  balance: number;
};

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  tenantC: string;
  owner: User;
  cashier: User;
  ownerB: User;
  ownerC: User;
  userIds: string[];
  storeId: string;
  productId: string;
  custX: string;
  custY: string;
  custC: string;
  saleId: string;
  invoiceId: string;
  note: NoteRes;
  freeNote: NoteRes;
};

const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

async function makeUser(email: string, tenantId: string, role: string): Promise<User> {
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
  return { id, client };
}

async function newTenant(name: string, addons: string[]) {
  const { data, error } = await ctx.admin
    .from("tenants")
    .insert({ name, slug: `${name.toLowerCase().replace(/\s+/g, "-")}-${STAMP}`, status: "active" })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("tenant");
  const id = (data as { id: string }).id;
  if (addons.length) {
    const { error: aErr } = await ctx.admin
      .from("subscription_addons")
      .insert(addons.map((k) => ({ tenant_id: id, addon_key: k, status: "active", source: "granted" })) as never);
    if (aErr) throw aErr;
  }
  return id;
}

async function customer(tenantId: string, name: string, creditLimit = 0) {
  const { data, error } = await ctx.admin
    .from("customers")
    .insert({ tenant_id: tenantId, name, iva_condition: "consumidor_final", credit_limit: creditLimit } as never)
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("customer");
  return (data as { id: string }).id;
}

async function stockState() {
  const { data } = await ctx.admin.from("products").select("stock").eq("id", ctx.productId).single();
  const { count } = await ctx.admin
    .from("stock_movements")
    .select("id", { count: "exact", head: true })
    .eq("product_id", ctx.productId);
  return { stock: Number((data as { stock: number }).stock), movements: count ?? 0 };
}

const cents = (v: number | string) => Math.round(Number(v) * 100);

describe.skipIf(!enabled)("PLT-53 · nota de crédito financiera", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.tenant = await newTenant(`NC A ${STAMP}`, ["facturacion_afip", "cuenta_corriente", "contabilidad"]);
    ctx.tenantB = await newTenant(`NC B ${STAMP}`, ["cuenta_corriente"]);
    ctx.tenantC = await newTenant(`NC C ${STAMP}`, []);
    ctx.owner = await makeUser(`owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(`caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.ownerB = await makeUser(`ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.ownerC = await makeUser(`ownerc-${STAMP}@test.local`, ctx.tenantC, "owner");

    const tax = await rpc(ctx.owner.client, "tax_settings_save", { p: { iva_condition: "responsable_inscripto", cuit: "30-50000000-3" } });
    if (tax.error) throw new Error(tax.error.message);

    const { data: store, error: sErr } = await ctx.owner.client
      .from("stores")
      .insert({ name: "Centro", afip_pos_number: 3 } as never)
      .select("id")
      .single();
    if (sErr || !store) throw sErr ?? new Error("store");
    ctx.storeId = (store as { id: string }).id;
    const { data: reg, error: rErr } = await ctx.owner.client
      .from("cash_registers")
      .insert({ store_id: ctx.storeId, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (rErr || !reg) throw rErr ?? new Error("register");
    const sh = await rpc(ctx.cashier.client, "open_cash_shift", { p_register_id: (reg as { id: string }).id, p_opening_amount: 0 });
    if (sh.error) throw new Error(sh.error.message);

    const { data: prod, error: pErr } = await ctx.admin
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Prod ${STAMP}`, price: 10000, tax_rate_code: "21", stock: 10 } as never)
      .select("id")
      .single();
    if (pErr || !prod) throw pErr ?? new Error("product");
    ctx.productId = (prod as { id: string }).id;

    ctx.custX = await customer(ctx.tenant, `X ${STAMP}`, 50000);
    ctx.custY = await customer(ctx.tenant, `Y ${STAMP}`);
    ctx.custC = await customer(ctx.tenantC, `C ${STAMP}`);

    // ARCA prendido en homologación (sin llamar a ARCA).
    const cert = await rpc(ctx.admin, "arca_certificate_store", {
      p_tenant: ctx.tenant,
      p_user: ctx.owner.id,
      p: {
        environment: "homologacion",
        status: "active",
        cert_pem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
        key_enc: "v1:QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=",
        cuit: "30500000003",
        not_after: "2030-01-01T00:00:00Z",
      },
    });
    if (cert.error) throw new Error(cert.error.message);
    const arca = await rpc(ctx.owner.client, "arca_settings_save", { p: { enabled: true } });
    if (arca.error) throw new Error(arca.error.message);
    const acc = await rpc(ctx.owner.client, "acc_setup", { p: {} });
    if (acc.error) throw new Error(acc.error.message);
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenant, ctx.tenantB, ctx.tenantC].filter(Boolean)) {
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      await admin.from("audit_logs").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("venta a cuenta de $10.000 facturada B con CAE", async () => {
    const r = await rpc(ctx.cashier.client, "create_sale", {
      p_items: [{ product_id: ctx.productId, quantity: 1, unit_price: 10000, discount: 0 }],
      p_payments: [{ method: "account", amount: 10000 }],
      p_customer_id: ctx.custX,
    });
    expect(r.error).toBeNull();
    ctx.saleId = (r.data as { sale_id: string }).sale_id;
    const { data: docs } = await ctx.admin
      .from("fiscal_documents")
      .select("id, origin, cbte_tipo")
      .eq("sale_id", ctx.saleId);
    expect(docs).toEqual([expect.objectContaining({ origin: "sale", cbte_tipo: 6 })]);
    ctx.invoiceId = (docs as { id: string }[])[0]!.id;
    await rpc(ctx.admin, "arca_claim", { p_tenant: ctx.tenant, p_ids: [ctx.invoiceId] });
    await rpc(ctx.admin, "arca_mark_sending", {
      p_doc: ctx.invoiceId,
      p: { cbte_nro: 21, cbte_fch: "2026-12-28", concepto: 1, doc_tipo: 99, doc_nro: "0" },
    });
    const ok = await rpc(ctx.admin, "arca_apply_result", {
      p_doc: ctx.invoiceId,
      p: { outcome: "aprobado", cbte_nro: 21, cbte_fch: "2026-12-28", cae: "76412345678901", cae_vto: "2027-01-07" },
    });
    expect(ok.data).toMatchObject({ status: "aprobado" });
  });

  it("un cajero sin la capacidad recibe error y no escribe nada", async () => {
    const r = await rpc(ctx.cashier.client, "financial_credit_note_create", {
      p_customer: ctx.custX,
      p_sale: ctx.saleId,
      p_pct: 10,
      p_reason: "Bonificación por pronto pago",
    });
    expect(r.error?.message).toMatch(/forbidden_capability/);
    const { count } = await ctx.admin
      .from("financial_credit_notes")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenant);
    expect(count).toBe(0);
  });

  it("NC del 10 % sobre $10.000: crédito de $1.000 imputado a la factura, NC B asociada, IVA prorrateado y sin stock", async () => {
    const before = await stockState();
    const r = await rpc(ctx.owner.client, "financial_credit_note_create", {
      p_customer: ctx.custX,
      p_sale: ctx.saleId,
      p_pct: 10,
      p_reason: "Bonificación por pronto pago",
      p_idempotency_key: `k1-${STAMP}`,
    });
    expect(r.error).toBeNull();
    const note = r.data as NoteRes;
    ctx.note = note;
    expect(note).toMatchObject({ ok: true, duplicate: false, amount: 1000, letter: "B", fiscal_status: "pendiente" });
    expect(Number(note.balance)).toBe(9000);
    // 21 %: base 826,45 + IVA 173,55 = 1.000 exacto.
    const iva = note.tax_lines.filter((l) => l.kind === "iva");
    expect(iva).toHaveLength(1);
    expect([Number(iva[0]!.base), Number(iva[0]!.amount)]).toEqual([826.45, 173.55]);
    expect(note.tax_lines.reduce((a, l) => a + (l.kind === "iva" ? cents(l.base) : 0) + cents(l.amount), 0)).toBe(100000);

    const { data: mov } = await ctx.admin
      .from("customer_account_movements")
      .select("kind, delta, sale_id, financial_credit_id")
      .eq("id", note.movement_id)
      .single();
    expect(mov).toMatchObject({ kind: "adjust_credit", sale_id: ctx.saleId, financial_credit_id: note.id });
    expect(Number((mov as { delta: number }).delta)).toBe(-1000);
    const { data: alloc } = await ctx.admin
      .from("customer_account_allocations")
      .select("amount, charge_id")
      .eq("payment_id", note.movement_id);
    expect((alloc ?? []).map((a) => Number((a as { amount: number }).amount))).toEqual([1000]);

    const { data: doc } = await ctx.admin
      .from("fiscal_documents")
      .select("origin, sale_id, assoc_document_id, cbte_tipo, pto_vta, imp_total, status, financial_credit_id")
      .eq("id", note.fiscal_document_id!)
      .single();
    expect(doc).toMatchObject({
      origin: "financial_credit",
      sale_id: ctx.saleId,
      assoc_document_id: ctx.invoiceId,
      cbte_tipo: 8,
      pto_vta: 3,
      status: "pendiente",
      financial_credit_id: note.id,
    });
    expect(Number((doc as { imp_total: number }).imp_total)).toBe(1000);

    // La foto del worker: total de la nota, su desglose y la factura asociada.
    const snap = (await rpc(ctx.admin, "arca_snapshot", { p_doc: note.fiscal_document_id })).data as {
      sale: { total: number };
      tax_lines: Line[];
      assoc: { cbte_tipo: number; pto_vta: number; cbte_nro: number } | null;
    };
    expect(Number(snap.sale.total)).toBe(1000);
    expect(snap.tax_lines.map((l) => [Number(l.base), Number(l.amount)])).toEqual([[826.45, 173.55]]);
    expect(snap.assoc).toMatchObject({ cbte_tipo: 6, pto_vta: 3, cbte_nro: 21 });

    expect(await stockState()).toEqual(before);
    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("action, entity_id")
      .eq("tenant_id", ctx.tenant)
      .eq("action", "financial_credit_note_created");
    expect(logs).toEqual([{ action: "financial_credit_note_created", entity_id: note.id }]);
  });

  it("idempotente: la misma clave devuelve la misma nota sin escribir otra", async () => {
    const r = await rpc(ctx.owner.client, "financial_credit_note_create", {
      p_customer: ctx.custX,
      p_sale: ctx.saleId,
      p_pct: 10,
      p_reason: "Bonificación por pronto pago",
      p_idempotency_key: `k1-${STAMP}`,
    });
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ duplicate: true, id: ctx.note.id, amount: 1000 });
    const { count } = await ctx.admin
      .from("customer_account_movements")
      .select("id", { count: "exact", head: true })
      .eq("financial_credit_id", ctx.note.id);
    expect(count).toBe(1);
    const other = await rpc(ctx.owner.client, "financial_credit_note_create", {
      p_customer: ctx.custY,
      p_amount: 10,
      p_reason: "Otra cosa",
      p_idempotency_key: `k1-${STAMP}`,
    });
    expect(other.error?.message).toMatch(/idempotency_conflict/);
  });

  it("superar lo que la factura todavía no tiene acreditado da error", async () => {
    const r = await rpc(ctx.owner.client, "financial_credit_note_create", {
      p_customer: ctx.custX,
      p_sale: ctx.saleId,
      p_amount: 9000.01,
      p_reason: "Se pasa por un centavo",
    });
    expect(r.error?.message).toMatch(/amount_exceeds_balance/);
    const both = await rpc(ctx.owner.client, "financial_credit_note_create", {
      p_customer: ctx.custX,
      p_sale: ctx.saleId,
      p_amount: 100,
      p_pct: 1,
      p_reason: "Las dos cosas",
    });
    expect(both.error?.message).toMatch(/amount_or_pct/);
    const other = await rpc(ctx.owner.client, "financial_credit_note_create", {
      p_customer: ctx.custY,
      p_sale: ctx.saleId,
      p_amount: 100,
      p_reason: "Cliente equivocado",
    });
    expect(other.error?.message).toMatch(/customer_mismatch/);
  });

  it("asiento: Devoluciones 826,45 + IVA DF 173,55 contra Deudores 1.000", async () => {
    const { data: entry } = await ctx.admin
      .from("acc_entries")
      .select("id")
      .eq("tenant_id", ctx.tenant)
      .eq("source_type", "cc_movement")
      .eq("source_id", ctx.note.movement_id)
      .is("deleted_at", null)
      .single();
    expect(entry).not.toBeNull();
    const { data: lines } = await ctx.admin
      .from("acc_entry_lines")
      .select("debit, credit")
      .eq("entry_id", (entry as { id: string }).id);
    const debits = (lines ?? []).map((l) => Number((l as { debit: number }).debit)).filter((x) => x > 0).sort((a, b) => a - b);
    const credits = (lines ?? []).map((l) => Number((l as { credit: number }).credit)).filter((x) => x > 0);
    expect(debits).toEqual([173.55, 826.45]);
    expect(credits).toEqual([1000]);
  });

  it("con NC financiera: la devolución no pasa lo que queda de la factura y la venta no se anula", async () => {
    const { data: items } = await ctx.admin.from("sale_items").select("id").eq("sale_id", ctx.saleId);
    const itemId = (items as { id: string }[])[0]!.id;
    const before = await stockState();
    const ret = await rpc(ctx.cashier.client, "return_sale_v2", {
      p_sale_id: ctx.saleId,
      p_items: [{ sale_item_id: itemId, quantity: 1 }],
      p_refund: "cash",
    });
    expect(ret.error?.message).toMatch(/return_exceeds_credit_balance/);
    expect(await stockState()).toEqual(before);
    const v = await rpc(ctx.owner.client, "void_sale", { p_sale_id: ctx.saleId, p_reason: "Error de carga" });
    expect(v.error?.message).toMatch(/sale_has_credit_notes/);
    const { data: sale } = await ctx.admin.from("sales").select("status").eq("id", ctx.saleId).single();
    expect(sale).toMatchObject({ status: "completed" });
  });

  it("sin factura: sólo a un cliente con cuenta corriente; sale sin venta, con la alícuota general", async () => {
    const no = await rpc(ctx.owner.client, "financial_credit_note_create", {
      p_customer: ctx.custY,
      p_amount: 500,
      p_reason: "Ajuste comercial",
    });
    expect(no.error?.message).toMatch(/customer_without_account/);
    const pct = await rpc(ctx.owner.client, "financial_credit_note_create", {
      p_customer: ctx.custX,
      p_pct: 5,
      p_reason: "Porcentaje sin factura",
    });
    expect(pct.error?.message).toMatch(/pct_requires_sale/);

    const r = await rpc(ctx.owner.client, "financial_credit_note_create", {
      p_customer: ctx.custX,
      p_amount: 605,
      p_reason: "Ajuste comercial",
      p_store: ctx.storeId,
    });
    expect(r.error).toBeNull();
    const note = r.data as NoteRes;
    ctx.freeNote = note;
    expect(note).toMatchObject({ amount: 605, letter: "B" });
    expect(note.tax_lines.map((l) => [Number(l.base), Number(l.amount), l.arca_id])).toEqual([[500, 105, 5]]);
    const { data: doc } = await ctx.admin
      .from("fiscal_documents")
      .select("origin, sale_id, assoc_document_id, cbte_tipo, pto_vta, status")
      .eq("id", note.fiscal_document_id!)
      .single();
    expect(doc).toMatchObject({ origin: "financial_credit", sale_id: null, assoc_document_id: null, cbte_tipo: 8, pto_vta: 3, status: "pendiente" });
    const snap = (await rpc(ctx.admin, "arca_snapshot", { p_doc: note.fiscal_document_id })).data as {
      sale: { id: string | null; total: number };
      assoc: unknown;
    };
    expect(snap.sale.id).toBeNull();
    expect(Number(snap.sale.total)).toBe(605);
    expect(snap.assoc).toBeNull();
    // El dueño lo ve (RLS por la nota); el cajero también, como la NC de su negocio.
    const mine = await ctx.owner.client.from("fiscal_documents" as never).select("id").eq("id", note.fiscal_document_id!);
    expect(mine.data ?? []).toHaveLength(1);
  });

  it("aislamiento: otro negocio no ve las notas ni sus comprobantes y no puede acreditarle a un cliente ajeno", async () => {
    for (const table of ["financial_credit_notes", "fiscal_documents"]) {
      const r = await ctx.ownerB.client.from(table as never).select("id").eq("tenant_id", ctx.tenant);
      expect(r.data ?? [], table).toHaveLength(0);
    }
    const byId = await ctx.ownerB.client.from("financial_credit_notes" as never).select("id").in("id", [ctx.note.id, ctx.freeNote.id]);
    expect(byId.data ?? []).toHaveLength(0);
    const r = await rpc(ctx.ownerB.client, "financial_credit_note_create", {
      p_customer: ctx.custX,
      p_amount: 10,
      p_reason: "Intento cruzado",
    });
    expect(r.error?.message).toMatch(/customer_not_found|forbidden/);
    const withSale = await rpc(ctx.ownerB.client, "financial_credit_note_create", {
      p_customer: ctx.custX,
      p_sale: ctx.saleId,
      p_pct: 10,
      p_reason: "Intento cruzado",
    });
    expect(withSale.error).not.toBeNull();
    // Nadie escribe la tabla por el Data API.
    const direct = await ctx.owner.client
      .from("financial_credit_notes" as never)
      .insert({ tenant_id: ctx.tenant, customer_id: ctx.custX, amount: 1, reason: "directo" } as never);
    expect(direct.error).not.toBeNull();
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const a = await rpc(anon, "financial_credit_note_create", { p_customer: ctx.custX, p_amount: 1, p_reason: "anon" });
    expect(a.error).not.toBeNull();
  });

  it("sin cuenta corriente en el plan: feature_not_in_plan", async () => {
    const r = await rpc(ctx.ownerC.client, "financial_credit_note_create", {
      p_customer: ctx.custC,
      p_amount: 10,
      p_reason: "Sin plan",
    });
    expect(r.error?.message).toMatch(/feature_not_in_plan: cuenta_corriente/);
  });
});
