// @vitest-environment node
// =============================================================================
// PRD-18 · reversión de importaciones de stock, listas, sucursales, garantías
// y motivos (ADR-308, migración 20270214100000_prd18_reversion_importaciones):
//   • import_stock / import_price_lists / import_stores / import_warranty_plans
//     / import_return_reasons aplicados dejan un lote con la imagen previa.
//   • Stock: deshacer NUNCA reescribe el saldo: genera un movimiento
//     compensatorio (reason = import_revert) por la diferencia que aplicó el
//     lote, así lo vendido o ajustado después se respeta.
//   • Listas: vuelve el precio anterior; el precio de lista creado se borra;
//     el programado se cancela; lo cambiado después se omite.
//   • Sucursales, garantías y motivos: lo creado pasa a baja lógica.
//   • Cajero no revierte; otro negocio no ve el lote.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd18-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  owner: User;
  cashier: User;
  ownerB: User;
  userIds: string[];
  storeId: string;
  productId: string;
  product2Id: string;
  listId: string;
  batchStock: string;
};
const ctx = {} as Ctx;

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

type ImportRes = { applied: boolean; created: number; updated: number; errors: number; batch_id?: string; rows: unknown[] };
type RevertRes = {
  applied: boolean;
  already_reverted: boolean;
  status: string;
  reverted: number;
  skipped_changed: number;
  skipped_missing: number;
  skipped_in_use: number;
  errors: number;
  warnings: number;
  rows: { row_id: string; entity_id: string; label: string | null; action: string; status: string; message: string | null }[];
};

const SKU = `SKU-${STAMP}`;

async function makeUser(admin: SupabaseClient, email: string, tenantId: string, role: string): Promise<User> {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  await admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

async function apply(fn: string, rows: Record<string, unknown>[], file = "lote.xlsx"): Promise<ImportRes> {
  const r = await rpc(ctx.owner.client, fn, { p_rows: rows, p_apply: true, p_file_name: file });
  if (r.error) throw new Error(`${fn}: ${r.error.message}`);
  return r.data as ImportRes;
}

async function revert(batchId: string, applyIt: boolean, who: User = ctx.owner): Promise<RevertRes> {
  const r = await rpc(who.client, "import_revert", { p_batch_id: batchId, p_apply: applyIt });
  if (r.error) throw new Error(`import_revert: ${r.error.message}`);
  return r.data as RevertRes;
}

async function storeQty(productId: string): Promise<{ qty: number; min_qty: number | null } | undefined> {
  const { data } = await ctx.admin
    .from("product_stock" as never)
    .select("qty, min_qty")
    .eq("store_id", ctx.storeId)
    .eq("product_id", productId);
  const row = ((data ?? []) as unknown as { qty: number; min_qty: number | null }[])[0];
  return row ? { qty: Number(row.qty), min_qty: row.min_qty === null ? null : Number(row.min_qty) } : undefined;
}

describe.skipIf(!enabled)("PRD-18 · reversión de stock, listas, sucursales, garantías y motivos", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: tenants, error } = await admin
      .from("tenants")
      .insert([
        { name: `Rev18 A ${STAMP}`, slug: `rev18a-${STAMP}`, status: "active" },
        { name: `Rev18 B ${STAMP}`, slug: `rev18b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (error || !tenants) throw error ?? new Error("tenants");
    ctx.tenantA = tenants.find((t) => t.slug === `rev18a-${STAMP}`)!.id;
    ctx.tenantB = tenants.find((t) => t.slug === `rev18b-${STAMP}`)!.id;

    const addons = ["importacion_excel", "listas_precios", "garantias", "devoluciones", "multi_sucursal", "stock_sucursales"];
    const { error: addErr } = await admin.from("subscription_addons").insert([
      ...addons.map((k) => ({ tenant_id: ctx.tenantA, addon_key: k, status: "active", source: "granted" })),
      { tenant_id: ctx.tenantB, addon_key: "importacion_excel", status: "active", source: "granted" },
    ]);
    if (addErr) throw addErr;

    const { data: store, error: sErr } = await admin
      .from("stores")
      .insert({ tenant_id: ctx.tenantA, name: `Centro ${STAMP}`, is_default: true } as never)
      .select("id")
      .single();
    if (sErr) throw sErr;
    ctx.storeId = (store as { id: string }).id;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenantA, "cashier");
    ctx.ownerB = await makeUser(admin, `owner-b-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.ownerB.id);

    const base = { name: null, barcode: null, cost: null, category: null, brand: null, tax_rate: null, unit: null, stock: null, stock_min: null, track_stock: null };
    const p = await apply("import_products", [
      { ...base, _row: 2, name: "Yerba 18", sku: `${SKU}-0`, price: 100 },
      { ...base, _row: 3, name: "Azúcar 18", sku: `${SKU}-1`, price: 50 },
    ]);
    if (p.created !== 2) throw new Error("productos previos");
    const { data: prods } = await admin.from("products").select("id, sku").eq("tenant_id", ctx.tenantA);
    const list = (prods ?? []) as { id: string; sku: string }[];
    ctx.productId = list.find((x) => x.sku === `${SKU}-0`)!.id;
    ctx.product2Id = list.find((x) => x.sku === `${SKU}-1`)!.id;

    const { data: pl, error: plErr } = await admin
      .from("price_lists")
      .insert({ tenant_id: ctx.tenantA, name: `Mayorista ${STAMP}` } as never)
      .select("id")
      .single();
    if (plErr) throw plErr;
    ctx.listId = (pl as { id: string }).id;

    // Stock previo: 5 unidades (un lote anterior que no se deshace).
    await apply("import_stock", [{ _row: 2, store: null, sku: `${SKU}-0`, barcode: null, qty: 5, min_qty: null, max_qty: null, location: null }]);
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      for (const table of [
        "import_batch_rows",
        "import_batches",
        "price_schedules",
        "price_list_items",
        "price_lists",
        "price_label_queue",
        "product_price_history",
        "product_stock",
        "stock_movements",
        "products",
        "warranty_plans",
        "return_reasons",
        "cash_registers",
        "stores",
        "audit_logs",
        "subscription_addons",
        "tenant_users",
      ]) {
        await admin.from(table as never).delete().eq("tenant_id", t);
      }
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 120_000);

  it("stock: el lote guarda la diferencia y deshacer la compensa con un movimiento (no pisa lo vendido después)", async () => {
    const res = await apply("import_stock", [
      { _row: 2, store: null, sku: `${SKU}-0`, barcode: null, qty: 10, min_qty: 2, max_qty: null, location: null },
    ]);
    expect(res).toMatchObject({ updated: 1, errors: 0 });
    ctx.batchStock = res.batch_id!;
    expect(await storeQty(ctx.productId)).toEqual({ qty: 10, min_qty: 2 });

    const { data: rows } = await ctx.admin
      .from("import_batch_rows" as never)
      .select("action, before, meta, label")
      .eq("batch_id", ctx.batchStock);
    const row = ((rows ?? []) as unknown as { action: string; before: Record<string, unknown>; meta: Record<string, unknown>; label: string }[])[0]!;
    expect(row.action).toBe("adjust");
    expect(Number(row.before.qty)).toBe(5);
    expect(Number(row.meta.delta)).toBe(5);
    expect(row.meta.settings).toBe(true);
    expect(row.label).toMatch(/Yerba 18/);

    // Después de importar se pierden 2 unidades (movimiento posterior).
    const loss = await rpc(ctx.owner.client, "adjust_store_stock", {
      p_store_id: ctx.storeId,
      p_product_id: ctx.productId,
      p_variant_id: null,
      p_qty: -2,
      p_mode: "delta",
      p_reason: "loss",
    });
    expect(loss.error).toBeNull();
    expect((await storeQty(ctx.productId))?.qty).toBe(8);

    // Simular: no escribe.
    const dry = await revert(ctx.batchStock, false);
    expect(dry).toMatchObject({ applied: false, reverted: 1, warnings: 1 });
    expect(dry.rows[0]).toMatchObject({ status: "reverted", message: "later_movements" });
    expect((await storeQty(ctx.productId))?.qty).toBe(8);

    const done = await revert(ctx.batchStock, true);
    expect(done).toMatchObject({ applied: true, status: "reverted", reverted: 1 });
    // 8 − 5 (lo que sumó la importación) = 3: la pérdida posterior se respeta.
    expect(await storeQty(ctx.productId)).toEqual({ qty: 3, min_qty: null });
    const { data: movs } = await ctx.admin
      .from("stock_movements")
      .select("delta, reason, reference_id")
      .eq("tenant_id", ctx.tenantA)
      .eq("reason", "import_revert" as never);
    const list = (movs ?? []) as unknown as { delta: number; reference_id: string }[];
    expect(list).toHaveLength(1);
    expect(Number(list[0]!.delta)).toBe(-5);
    expect(list[0]!.reference_id).toBe(ctx.batchStock);
    const { data: prod } = await ctx.admin.from("products").select("stock").eq("id", ctx.productId).single();
    expect(Number((prod as { stock: number }).stock)).toBe(3);
  });

  it("stock: el cajero no revierte y otro negocio no encuentra el lote", async () => {
    const c = await rpc(ctx.cashier.client, "import_revert", { p_batch_id: ctx.batchStock, p_apply: true });
    expect(c.error?.message).toMatch(/forbidden/);
    const b = await rpc(ctx.ownerB.client, "import_revert", { p_batch_id: ctx.batchStock, p_apply: false });
    expect(b.error?.message).toMatch(/import_batch_not_found/);
    const { data: rowsB } = await ctx.ownerB.client.from("import_batch_rows" as never).select("id").eq("batch_id", ctx.batchStock);
    expect(rowsB ?? []).toHaveLength(0);
    // Ya revertido: no escribe otra vez.
    expect(await revert(ctx.batchStock, true)).toMatchObject({ already_reverted: true });
  });

  it("listas: vuelve el precio base, borra el precio de lista creado, cancela el programado y omite lo cambiado después", async () => {
    const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const res = await apply("import_price_lists", [
      { _row: 2, list: null, sku: `${SKU}-0`, barcode: null, price: 120, effective_at: null },
      { _row: 3, list: `Mayorista ${STAMP}`, sku: `${SKU}-0`, barcode: null, price: 90, effective_at: null },
      { _row: 4, list: null, sku: `${SKU}-1`, barcode: null, price: 60, effective_at: null },
      { _row: 5, list: `Mayorista ${STAMP}`, sku: `${SKU}-1`, barcode: null, price: 40, effective_at: future },
    ]);
    expect(res.errors).toBe(0);
    const batchId = res.batch_id!;
    const { data: rows } = await ctx.admin.from("import_batch_rows" as never).select("action").eq("batch_id", batchId);
    expect(((rows ?? []) as unknown as { action: string }[]).map((r) => r.action).sort()).toEqual(["create", "schedule", "update", "update"]);

    // El precio de Azúcar se cambia a mano después: se omite.
    await ctx.owner.client.from("products").update({ price: 77 } as never).eq("id", ctx.product2Id);

    const r = await revert(batchId, true);
    expect(r).toMatchObject({ status: "partially_reverted", reverted: 3, skipped_changed: 1, errors: 0 });
    const { data: p0 } = await ctx.admin.from("products").select("price").eq("id", ctx.productId).single();
    expect(Number((p0 as { price: number }).price)).toBe(100);
    const { data: p1 } = await ctx.admin.from("products").select("price").eq("id", ctx.product2Id).single();
    expect(Number((p1 as { price: number }).price)).toBe(77);
    const { data: items } = await ctx.admin.from("price_list_items").select("id").eq("price_list_id", ctx.listId);
    expect(items ?? []).toHaveLength(0);
    const { data: sch } = await ctx.admin.from("price_schedules" as never).select("status").eq("tenant_id", ctx.tenantA);
    expect(((sch ?? []) as unknown as { status: string }[]).map((s) => s.status)).toEqual(["cancelled"]);
  });

  it("sucursales: la creada se archiva (baja lógica) y la actualizada vuelve a sus datos", async () => {
    const code = `N${Math.floor(Math.random() * 9000 + 1000)}`;
    const res = await apply("import_stores", [
      { _row: 2, name: `Centro ${STAMP}`, code: null, short_name: null, address: "Calle nueva 123", city: null, province: null, postal_code: null, phone: null, email: null, afip_pos_number: null, notes: null },
      { _row: 3, name: `Norte ${STAMP}`, code, short_name: null, address: null, city: null, province: null, postal_code: null, phone: null, email: null, afip_pos_number: null, notes: null },
    ]);
    expect(res).toMatchObject({ created: 1, updated: 1, errors: 0 });
    const r = await revert(res.batch_id!, true);
    expect(r).toMatchObject({ status: "reverted", reverted: 2, errors: 0 });
    const { data: stores } = await ctx.admin.from("stores").select("name, address, deleted_at").eq("tenant_id", ctx.tenantA);
    const list = (stores ?? []) as { name: string; address: string | null; deleted_at: string | null }[];
    expect(list.find((s) => s.name === `Centro ${STAMP}`)).toMatchObject({ address: null, deleted_at: null });
    const norte = list.find((s) => s.name === `Norte ${STAMP}`);
    expect(norte).toBeDefined();
    expect(norte!.deleted_at).not.toBeNull();
  });

  it("garantías y motivos: lo creado pasa a baja lógica y lo actualizado vuelve", async () => {
    const w1 = await apply("import_warranty_plans", [
      { _row: 2, label: `Plan 12 ${STAMP}`, months: 12, price: 1000, price_pct: null, commission_pct: null, description: null, sort: null, is_active: null },
    ]);
    const w2 = await apply("import_warranty_plans", [
      { _row: 2, label: `Plan 12 ${STAMP}`, months: 18, price: null, price_pct: null, commission_pct: null, description: null, sort: null, is_active: null },
    ]);
    expect(w2).toMatchObject({ updated: 1 });
    expect(await revert(w2.batch_id!, true)).toMatchObject({ status: "reverted", reverted: 1 });
    const { data: plan } = await ctx.admin
      .from("warranty_plans")
      .select("months, deleted_at")
      .eq("tenant_id", ctx.tenantA)
      .eq("label", `Plan 12 ${STAMP}`)
      .single();
    expect(plan).toMatchObject({ months: 12, deleted_at: null });
    expect(await revert(w1.batch_id!, true)).toMatchObject({ status: "reverted", reverted: 1 });
    const { data: gone } = await ctx.admin
      .from("warranty_plans")
      .select("deleted_at")
      .eq("tenant_id", ctx.tenantA)
      .eq("label", `Plan 12 ${STAMP}`)
      .single();
    expect((gone as { deleted_at: string | null }).deleted_at).not.toBeNull();

    const rr = await apply("import_return_reasons", [
      { _row: 2, label: `Fallado ${STAMP}`, code: `f-${STAMP}`, stock_destination: "loss", sort: null, is_active: null },
    ]);
    expect(rr).toMatchObject({ created: 1 });
    expect(await revert(rr.batch_id!, true)).toMatchObject({ status: "reverted", reverted: 1 });
    const { data: reason } = await ctx.admin
      .from("return_reasons")
      .select("deleted_at")
      .eq("tenant_id", ctx.tenantA)
      .eq("label", `Fallado ${STAMP}`)
      .single();
    expect((reason as { deleted_at: string | null }).deleted_at).not.toBeNull();
  });
});
