// @vitest-environment node
// =============================================================================
// PRD-15 (ADR-312): depósito por defecto según el motivo de devolución.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos (guard de host local).
// audit_logs es inmutable (ADR-083): el cleanup no la toca.
//
// Escenario: negocio A con `depositos` e `importacion_excel` (dueño y cajero);
// negocio B sin `depositos`. El cajero vende en SU turno y devuelve:
//   * motivo "Fallado" (destino merma) con el depósito Devoluciones → la unidad
//     reingresa a la sucursal y queda en Devoluciones (el salón no cambia);
//   * motivo sin depósito (merma) → como hoy: no reingresa (regresión);
//   * depósito elegido en la línea → pisa al motivo.
// El trigger del motivo valida negocio, archivo y la feature.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(URL_ ?? "");
const enabled = Boolean(URL_ && ANON && SERVICE && isLocal);

const STAMP = `p15-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  owner: SupabaseClient;
  cashier: SupabaseClient;
  ownerB: SupabaseClient;
  userIds: string[];
  store: string;
  product: string;
  devolucion: string;
  merma: string;
  reserva: string;
  reasonFallado: string;
  reasonSinDeposito: string;
  reasonReventa: string;
  reasonB: string;
  whB: string;
  register: string;
  shift: string;
  sale: string;
  saleItem: string;
};
const ctx = {} as Ctx;

async function makeUser(admin: SupabaseClient, email: string, tenantId: string, role: string) {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  await admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await admin
    .from("tenant_users")
    .insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<{ data: unknown; error: { message: string } | null }>;

async function storeQty(): Promise<number> {
  const { data } = await ctx.admin
    .from("product_stock" as never)
    .select("qty")
    .eq("store_id", ctx.store)
    .eq("product_id", ctx.product)
    .is("variant_id", null)
    .maybeSingle();
  return Number((data as unknown as { qty: number } | null)?.qty ?? 0);
}

async function whQty(warehouseId: string): Promise<number> {
  const { data } = await ctx.admin
    .from("warehouse_stock" as never)
    .select("qty")
    .eq("warehouse_id", warehouseId)
    .eq("product_id", ctx.product)
    .maybeSingle();
  return Number((data as unknown as { qty: number } | null)?.qty ?? 0);
}

async function principalQty(): Promise<number> {
  const { data, error } = await rpc(ctx.owner, "warehouse_stock_overview", { p_store_id: ctx.store });
  if (error) throw new Error(error.message);
  const row = (data as { product_id: string; principal_qty: number }[]).find((r) => r.product_id === ctx.product);
  return Number(row?.principal_qty ?? 0);
}

async function returnOne(reasonId: string, lineWarehouse?: string | null) {
  return rpc(ctx.cashier, "return_sale_v2", {
    p_sale_id: ctx.sale,
    p_items: [{ sale_item_id: ctx.saleItem, quantity: 1, ...(lineWarehouse ? { warehouse_id: lineWarehouse } : {}) }],
    p_reason_id: reasonId,
    p_refund: "cash",
    p_cash_shift_id: ctx.shift,
  });
}

async function returnItem(returnId: string) {
  const { data } = await ctx.admin
    .from("sale_return_items" as never)
    .select("restock, warehouse_id")
    .eq("return_id", returnId)
    .single();
  return data as unknown as { restock: string; warehouse_id: string | null };
}

async function createReason(c: SupabaseClient, label: string, dest: string, warehouseId: string | null) {
  const r = await c
    .from("return_reasons")
    .insert({ label, stock_destination: dest, warehouse_id: warehouseId } as never)
    .select("id")
    .single();
  return r as unknown as { data: { id: string } | null; error: { message: string } | null };
}

describe.skipIf(!enabled)("PRD-15 · depósito por defecto según el motivo (ADR-312)", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    const tenants = await admin
      .from("tenants")
      .insert([
        { name: `P15 ${STAMP}`, slug: `a-${STAMP}`, status: "active" },
        { name: `P15B ${STAMP}`, slug: `b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (tenants.error || !tenants.data) throw tenants.error ?? new Error("tenants");
    ctx.tenant = tenants.data.find((t) => t.slug === `a-${STAMP}`)!.id;
    ctx.tenantB = tenants.data.find((t) => t.slug === `b-${STAMP}`)!.id;

    const { error: addonErr } = await admin.from("subscription_addons").insert(
      ["depositos", "importacion_excel"].map((key) => ({
        tenant_id: ctx.tenant,
        addon_key: key,
        status: "active",
        source: "granted",
      })),
    );
    if (addonErr) throw addonErr;

    const owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    const cashier = await makeUser(admin, `cajero-${STAMP}@test.local`, ctx.tenant, "cashier");
    const ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.owner = owner.client;
    ctx.cashier = cashier.client;
    ctx.ownerB = ownerB.client;
    ctx.userIds.push(owner.id, cashier.id, ownerB.id);

    const st = await owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    ctx.store = (st.data as unknown as { id: string }).id;
    const stB = await ownerB.client.from("stores").insert({ name: "Otra" } as never).select("id").single();
    if (stB.error || !stB.data) throw stB.error ?? new Error("storeB");
    const storeB = (stB.data as unknown as { id: string }).id;

    const prod = await admin
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Remera ${STAMP}`, sku: `REM-${STAMP}`, price: 100, cost: 50, stock: 10 })
      .select("id")
      .single();
    if (prod.error || !prod.data) throw prod.error ?? new Error("product");
    ctx.product = prod.data.id;

    for (const [key, name, kind] of [
      ["devolucion", "Devoluciones", "devolucion"],
      ["merma", "Rotos", "merma"],
      ["reserva", "Reserva", "reserva"],
    ] as const) {
      const w = await rpc(owner.client, "warehouse_save", { p_id: null, p_store_id: ctx.store, p_name: name, p_kind: kind });
      if (w.error) throw new Error(`warehouse_save: ${w.error.message}`);
      ctx[key] = w.data as string;
    }

    // Depósito del negocio B (sin la feature) puesto por service_role para probar el gating.
    const whB = (await admin
      .from("warehouses" as never)
      .insert({ tenant_id: ctx.tenantB, store_id: storeB, name: "Dev B", kind: "devolucion" } as never)
      .select("id")
      .single()) as unknown as { data: { id: string } | null; error: { message: string } | null };
    if (whB.error || !whB.data) throw new Error(`whB: ${whB.error?.message ?? "sin fila"}`);
    ctx.whB = whB.data.id;

    const reg = await owner.client
      .from("cash_registers")
      .insert({ store_id: ctx.store, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (reg.error || !reg.data) throw reg.error ?? new Error("caja");
    ctx.register = (reg.data as unknown as { id: string }).id;
    const sh = await rpc(cashier.client, "open_cash_shift", { p_register_id: ctx.register, p_opening_amount: 1000 });
    if (sh.error) throw new Error(sh.error.message);
    ctx.shift = sh.data as string;

    const sale = await rpc(cashier.client, "create_sale", {
      p_items: [{ product_id: ctx.product, quantity: 4, unit_price: 100, discount: 0 }],
      p_payments: [{ method: "cash", amount: 400 }],
      p_cash_shift_id: ctx.shift,
    });
    if (sale.error) throw new Error(`create_sale: ${sale.error.message}`);
    const saleData = sale.data as { sale_id?: string; id?: string } | string;
    ctx.sale = typeof saleData === "string" ? saleData : (saleData.sale_id ?? saleData.id)!;
    const { data: items } = await admin.from("sale_items").select("id").eq("sale_id", ctx.sale);
    ctx.saleItem = (items ?? [])[0]!.id as string;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    for (const t of [ctx.tenant, ctx.tenantB]) {
      await admin.from("return_reasons").update({ warehouse_id: null } as never).eq("tenant_id", t);
      await admin.from("warehouse_stock" as never).delete().eq("tenant_id", t);
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      // audit_logs es inmutable (ADR-083): si el negocio no se puede borrar
      // por sus auditorías, queda (datos de prueba con sello único).
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("el dueño crea motivos con y sin depósito (queda auditado)", async () => {
    const f = await createReason(ctx.owner, `Fallado ${STAMP}`, "loss", ctx.devolucion);
    expect(f.error).toBeNull();
    ctx.reasonFallado = f.data!.id;
    const s = await createReason(ctx.owner, `Sin depósito ${STAMP}`, "loss", null);
    expect(s.error).toBeNull();
    ctx.reasonSinDeposito = s.data!.id;
    const r = await createReason(ctx.owner, `Reventa ${STAMP}`, "resale", null);
    expect(r.error).toBeNull();
    ctx.reasonReventa = r.data!.id;

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action, after_data")
      .eq("tenant_id", ctx.tenant)
      .eq("entity_id", ctx.reasonFallado)
      .eq("action", "return_reason_warehouse_set");
    expect(audit ?? []).toHaveLength(1);
    expect((audit![0]!.after_data as { warehouse_id: string }).warehouse_id).toBe(ctx.devolucion);
  });

  it("devolución con el motivo Fallado: entra al depósito Devoluciones", async () => {
    const storeBefore = await storeQty();
    const salonBefore = await principalQty();
    const r = await returnOne(ctx.reasonFallado);
    expect(r.error).toBeNull();
    const res = r.data as { return_id: string; stock_destination: string; warehouse_id: string | null };
    expect(res.stock_destination).toBe("loss");
    expect(res.warehouse_id).toBe(ctx.devolucion);
    // Reingresa a la sucursal, queda en Devoluciones y el salón no cambia.
    expect(await storeQty()).toBe(storeBefore + 1);
    expect(await whQty(ctx.devolucion)).toBe(1);
    expect(await principalQty()).toBe(salonBefore);
    expect(await returnItem(res.return_id)).toEqual({ restock: "stock", warehouse_id: ctx.devolucion });

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("after_data")
      .eq("tenant_id", ctx.tenant)
      .eq("action", "return_restock")
      .contains("after_data", { return_id: res.return_id });
    expect(audit ?? []).toHaveLength(1);
    expect(audit![0]!.after_data).toMatchObject({ warehouse_id: ctx.devolucion, warehouse_source: "reason" });

    const mm = await rpc(ctx.admin, "product_stock_mismatches", { p_tenant: ctx.tenant });
    expect(mm.error).toBeNull();
    expect(mm.data ?? []).toEqual([]);
  });

  it("regresión: con el motivo sin depósito el comportamiento no cambia", async () => {
    const storeBefore = await storeQty();
    const devBefore = await whQty(ctx.devolucion);
    const r = await returnOne(ctx.reasonSinDeposito);
    expect(r.error).toBeNull();
    const res = r.data as { return_id: string; warehouse_id: string | null };
    expect(res.warehouse_id).toBeNull();
    expect(await storeQty()).toBe(storeBefore);
    expect(await whQty(ctx.devolucion)).toBe(devBefore);
    expect(await returnItem(res.return_id)).toEqual({ restock: "discard", warehouse_id: null });
  });

  it("el depósito elegido en la línea pisa al motivo", async () => {
    const storeBefore = await storeQty();
    const r = await returnOne(ctx.reasonReventa, ctx.reserva);
    expect(r.error).toBeNull();
    const res = r.data as { return_id: string };
    expect(await storeQty()).toBe(storeBefore + 1);
    expect(await whQty(ctx.reserva)).toBe(1);
    expect(await returnItem(res.return_id)).toEqual({ restock: "stock", warehouse_id: ctx.reserva });
  });

  it("un depósito de otro negocio en la línea se rechaza sin tocar nada", async () => {
    const r = await returnOne(ctx.reasonReventa, ctx.whB);
    expect(r.error?.message).toMatch(/warehouse_not_found/);
  });

  it("el trigger rechaza depósitos de otro negocio, archivados y sin la feature", async () => {
    const other = await ctx.owner
      .from("return_reasons")
      .update({ warehouse_id: ctx.whB } as never)
      .eq("id", ctx.reasonSinDeposito);
    expect(other.error?.message).toMatch(/return_reason_warehouse_invalid/);

    await ctx.admin
      .from("warehouses" as never)
      .update({ deleted_at: new Date().toISOString() } as never)
      .eq("id", ctx.merma);
    const archived = await ctx.owner
      .from("return_reasons")
      .update({ warehouse_id: ctx.merma } as never)
      .eq("id", ctx.reasonSinDeposito);
    expect(archived.error?.message).toMatch(/return_reason_warehouse_archived/);

    const b = await createReason(ctx.ownerB, `Fallado B ${STAMP}`, "loss", ctx.whB);
    expect(b.error?.message).toMatch(/feature_not_in_plan: depositos/);
    // Sin depósito el negocio B crea el motivo como siempre.
    const bOk = await createReason(ctx.ownerB, `Fallado B2 ${STAMP}`, "loss", null);
    expect(bOk.error).toBeNull();
    ctx.reasonB = bOk.data!.id;
  });

  it("import_return_reasons: columna Depósito (dry-run y apply)", async () => {
    const rows = [
      { _row: 2, label: `Import ${STAMP}`, code: null, stock_destination: "review", sort: null, is_active: null, warehouse: "Devoluciones", warehouse_store: null },
      { _row: 3, label: `Import mal ${STAMP}`, code: null, stock_destination: "review", sort: null, is_active: null, warehouse: "No existe", warehouse_store: null },
    ];
    const dry = await rpc(ctx.owner, "import_return_reasons", { p_rows: rows, p_apply: false });
    expect(dry.error).toBeNull();
    expect(dry.data).toMatchObject({ created: 1, errors: 1 });
    const app = await rpc(ctx.owner, "import_return_reasons", { p_rows: rows.slice(0, 1), p_apply: true, p_file_name: "m.xlsx" });
    expect(app.error).toBeNull();
    const { data } = await ctx.admin
      .from("return_reasons")
      .select("warehouse_id")
      .eq("tenant_id", ctx.tenant)
      .eq("label", `Import ${STAMP}`)
      .single();
    expect((data as unknown as { warehouse_id: string }).warehouse_id).toBe(ctx.devolucion);

    // "Ninguno" lo quita.
    const clear = await rpc(ctx.owner, "import_return_reasons", {
      p_rows: [{ ...rows[0], warehouse: "Ninguno" }],
      p_apply: true,
      p_file_name: "m2.xlsx",
    });
    expect(clear.error).toBeNull();
    expect(clear.data).toMatchObject({ updated: 1 });
    const { data: after } = await ctx.admin
      .from("return_reasons")
      .select("warehouse_id")
      .eq("tenant_id", ctx.tenant)
      .eq("label", `Import ${STAMP}`)
      .single();
    expect((after as unknown as { warehouse_id: string | null }).warehouse_id).toBeNull();
  });
});
