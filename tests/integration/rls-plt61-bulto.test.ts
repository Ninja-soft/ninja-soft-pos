// @vitest-environment node
// =============================================================================
// PLT-61 (F24 · H163, ADR-177): equivalencia por bulto en compras y precio por
// bulto en listas (migración 20270207300000_plt61_equivalencia_bulto).
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
//
// Escenario: negocio A (compras, listas de precios y descuentos) con dueño y
// cajero, un artículo "Alfajor" con la caja x 12; negocio B (compras y
// listas) con su dueño.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { expandSaleUnitLine, saleUnitPrice, withListPackPrice } from "@/lib/products/catalogCodes";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `plt61-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type Ctx = {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  owner: SupabaseClient;
  cashier: SupabaseClient;
  ownerB: SupabaseClient;
  userIds: string[];
  store: string;
  storeB: string;
  register: string;
  supplier: string;
  supplierB: string;
  alfajor: string;
  queso: string;
  productB: string;
  caja: string;
  cajaQueso: string;
  list: string;
  listB: string;
};
const ctx = { userIds: [] as string[] } as Ctx;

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
  const { error: tuErr } = await admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

type RpcRes = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown>) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

const one = async <T>(q: PromiseLike<{ data: unknown; error: unknown }>): Promise<T> => {
  const { data, error } = await q;
  if (error) throw error;
  return data as T;
};

const receive = (c: SupabaseClient, items: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  rpc(c, "purchase_receive", {
    p_order_id: null,
    p_store_id: ctx.store,
    p_supplier_id: ctx.supplier,
    p_received_date: null,
    p_remito_number: null,
    p_currency: "ARS",
    p_fx_rate: 1,
    p_items: items,
    p_close: false,
    p_notes: null,
    ...extra,
  });

const product = (id: string) =>
  one<{ stock: number; last_cost: number; avg_cost: number }>(
    ctx.admin.from("products").select("stock, last_cost, avg_cost").eq("id", id).single(),
  ).then((p) => ({ stock: Number(p.stock), last_cost: Number(p.last_cost), avg_cost: Number(p.avg_cost) }));

const receiptItems = (receiptId: string) =>
  one<Array<Record<string, unknown>>>(
    ctx.admin.from("goods_receipt_items").select("*").eq("receipt_id", receiptId).order("sort"),
  );

describe.skipIf(!enabled)("PLT-61 · bulto en compras y precio por bulto en listas", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;

    const tenants = await one<Array<{ id: string; slug: string }>>(
      admin
        .from("tenants")
        .insert([
          { name: `Bulto A ${STAMP}`, slug: `ba-${STAMP}`, status: "active" },
          { name: `Bulto B ${STAMP}`, slug: `bb-${STAMP}`, status: "active" },
        ])
        .select("id, slug"),
    );
    ctx.tenantA = tenants.find((t) => t.slug === `ba-${STAMP}`)!.id;
    ctx.tenantB = tenants.find((t) => t.slug === `bb-${STAMP}`)!.id;

    const addons = [
      ...["compras", "listas_precios", "descuentos"].map((k) => ({ tenant_id: ctx.tenantA, addon_key: k })),
      ...["compras", "listas_precios"].map((k) => ({ tenant_id: ctx.tenantB, addon_key: k })),
    ].map((a) => ({ ...a, status: "active", source: "granted" }));
    const { error: addonErr } = await admin.from("subscription_addons").insert(addons);
    if (addonErr) throw addonErr;

    const owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenantA, "owner");
    const cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenantA, "cashier");
    const ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.owner = owner.client;
    ctx.cashier = cashier.client;
    ctx.ownerB = ownerB.client;
    ctx.userIds.push(owner.id, cashier.id, ownerB.id);

    ctx.store = (await one<{ id: string }>(ctx.owner.from("stores").insert({ name: "Centro" } as never).select("id").single())).id;
    ctx.storeB = (await one<{ id: string }>(ctx.ownerB.from("stores").insert({ name: "Única" } as never).select("id").single())).id;
    ctx.register = (
      await one<{ id: string }>(
        ctx.owner.from("cash_registers").insert({ store_id: ctx.store, name: "Caja 1" } as never).select("id").single(),
      )
    ).id;

    const prods = await one<Array<{ id: string; name: string }>>(
      admin
        .from("products")
        .insert([
          { tenant_id: ctx.tenantA, name: `Alfajor ${STAMP}`, price: 100, cost: 50, stock: 0, unit: "un" },
          { tenant_id: ctx.tenantA, name: `Queso ${STAMP}`, price: 9000, cost: 5000, stock: 0, unit: "un" },
          { tenant_id: ctx.tenantB, name: `Galletitas ${STAMP}`, price: 80, cost: 40, stock: 0, unit: "un" },
        ] as never)
        .select("id, name"),
    );
    ctx.alfajor = prods.find((p) => p.name.startsWith("Alfajor"))!.id;
    ctx.queso = prods.find((p) => p.name.startsWith("Queso"))!.id;
    ctx.productB = prods.find((p) => p.name.startsWith("Galletitas"))!.id;

    const units = await one<Array<{ id: string; product_id: string }>>(
      admin
        .from("product_sale_units" as never)
        .insert([
          { tenant_id: ctx.tenantA, product_id: ctx.alfajor, label: "Caja", units: 12, is_active: true },
          { tenant_id: ctx.tenantA, product_id: ctx.queso, label: "Horma", units: 4, is_active: false },
        ] as never)
        .select("id, product_id"),
    );
    ctx.caja = units.find((u) => u.product_id === ctx.alfajor)!.id;
    ctx.cajaQueso = units.find((u) => u.product_id === ctx.queso)!.id;
    // El queso pasa a pesable (su bulto quedó inactivo, el guard de H163 lo deja).
    await one(admin.from("products").update({ unit: "kg" } as never).eq("id", ctx.queso).select("id"));

    ctx.supplier = (await one<{ id: string }>(ctx.owner.from("suppliers").insert({ name: "Golosinas SA" } as never).select("id").single())).id;
    ctx.supplierB = (await one<{ id: string }>(ctx.ownerB.from("suppliers").insert({ name: "Otro" } as never).select("id").single())).id;

    const lists = await one<Array<{ id: string; tenant_id: string }>>(
      admin
        .from("price_lists")
        .insert([
          { tenant_id: ctx.tenantA, name: "Mostrador", channel: "mostrador", is_active: true },
          { tenant_id: ctx.tenantB, name: "Mostrador B", channel: "mostrador", is_active: true },
        ] as never)
        .select("id, tenant_id"),
    );
    ctx.list = lists.find((l) => l.tenant_id === ctx.tenantA)!.id;
    ctx.listB = lists.find((l) => l.tenant_id === ctx.tenantB)!.id;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("recibir 2 cajas de 12 sube el stock en 24 y el costo unitario es el de la caja / 12", async () => {
    const r = await receive(ctx.owner, [{ product_id: ctx.alfajor, qty: 2, unit_cost: 1200, sale_unit_id: ctx.caja }]);
    expect(r.error).toBeNull();
    const p = await product(ctx.alfajor);
    expect(p.stock).toBe(24);
    expect(p.last_cost).toBe(100);
    expect(p.avg_cost).toBe(100);

    const [gi] = await receiptItems(r.data as string);
    expect(Number(gi!.qty)).toBe(24);
    expect(Number(gi!.unit_cost)).toBe(100);
    expect(gi).toMatchObject({ sale_unit_id: ctx.caja, sale_unit_label: "Caja x 12", sale_unit_units: 12 });
    expect(Number(gi!.sale_unit_qty)).toBe(2);
    expect(Number(gi!.sale_unit_cost)).toBe(1200);

    const moves = await one<Array<{ delta: number }>>(
      ctx.admin.from("stock_movements").select("delta").eq("reference_id", r.data as string),
    );
    expect(moves.map((m) => Number(m.delta))).toEqual([24]);

    const rec = await one<{ total_units: number; total_cost: number }>(
      ctx.admin.from("goods_receipts").select("total_units, total_cost").eq("id", r.data as string).single(),
    );
    expect(Number(rec.total_units)).toBe(24);
    expect(Number(rec.total_cost)).toBe(2400);
  });

  it("redondeo: 1 caja a $1000 da $83,3333 por unidad y el promedio ponderado a 4 decimales", async () => {
    const r = await receive(ctx.owner, [{ product_id: ctx.alfajor, qty: 1, unit_cost: 1000, sale_unit_id: ctx.caja }]);
    expect(r.error).toBeNull();
    const [gi] = await receiptItems(r.data as string);
    expect(Number(gi!.unit_cost)).toBe(83.3333);
    const p = await product(ctx.alfajor);
    expect(p.stock).toBe(36);
    expect(p.last_cost).toBe(83.3333);
    // (24 × 100 + 12 × 83,3333) / 36 = 94,44443…
    expect(p.avg_cost).toBe(94.4444);
  });

  it("los bultos van enteros; el pesable no se compra por bulto; sin bulto todo sigue igual", async () => {
    const frac = await receive(ctx.owner, [{ product_id: ctx.alfajor, qty: 1.5, unit_cost: 1200, sale_unit_id: ctx.caja }]);
    expect(frac.error?.message).toMatch(/sale_unit_quantity_invalid/);
    const kg = await receive(ctx.owner, [{ product_id: ctx.queso, qty: 1, unit_cost: 20000, sale_unit_id: ctx.cajaQueso }]);
    expect(kg.error?.message).toMatch(/sale_unit_weighted_not_allowed/);
    // El bulto de otro artículo no sirve.
    const other = await receive(ctx.owner, [{ product_id: ctx.queso, qty: 1, unit_cost: 1, sale_unit_id: ctx.caja }]);
    expect(other.error?.message).toMatch(/sale_unit_invalid/);

    const before = (await product(ctx.alfajor)).stock;
    const plain = await receive(ctx.owner, [{ product_id: ctx.alfajor, qty: 5, unit_cost: 90 }]);
    expect(plain.error).toBeNull();
    expect((await product(ctx.alfajor)).stock).toBe(before + 5);
    const [gi] = await receiptItems(plain.data as string);
    expect(gi!.sale_unit_id).toBeNull();
  });

  it("OC por bulto: guarda unidades, costo por unidad y el bulto; recibirla convierte igual", async () => {
    const save = await rpc(ctx.owner, "purchase_order_save", {
      p_id: null,
      p_supplier_id: ctx.supplier,
      p_store_id: ctx.store,
      p_expected_date: null,
      p_currency: "ARS",
      p_fx_rate: 1,
      p_discount_pct: 0,
      p_payment_terms_days: null,
      p_notes: null,
      p_items: [{ product_id: ctx.alfajor, qty: 3, unit_cost: 1200, discounts: [10], sale_unit_id: ctx.caja }],
    });
    expect(save.error).toBeNull();
    const orderId = save.data as string;
    const [oi] = await one<Array<Record<string, unknown>>>(ctx.admin.from("purchase_order_items").select("*").eq("order_id", orderId));
    expect(Number(oi!.qty_ordered)).toBe(36);
    expect(Number(oi!.unit_cost)).toBe(100);
    expect(Number(oi!.line_net)).toBe(3240);
    expect(Number(oi!.sale_unit_qty)).toBe(3);
    expect(Number(oi!.sale_unit_cost)).toBe(1200);
    expect(oi).toMatchObject({ sale_unit_id: ctx.caja, sale_unit_units: 12, sale_unit_label: "Caja x 12" });
    const o = await one<{ units_ordered: number; subtotal: number }>(
      ctx.admin.from("purchase_orders").select("units_ordered, subtotal").eq("id", orderId).single(),
    );
    expect(Number(o.units_ordered)).toBe(36);
    expect(Number(o.subtotal)).toBe(3240);

    expect((await rpc(ctx.owner, "purchase_order_send", { p_id: orderId })).error).toBeNull();

    // Sin sobre-recepción: 4 cajas contra 3 pedidas se corta en unidades.
    await one(ctx.admin.from("purchase_settings").upsert({ tenant_id: ctx.tenantA, allow_over_receive: false } as never, { onConflict: "tenant_id" }).select("tenant_id"));
    const over = await rpc(ctx.owner, "purchase_receive", {
      p_order_id: orderId, p_store_id: null, p_supplier_id: null, p_received_date: null, p_remito_number: null,
      p_currency: null, p_fx_rate: null, p_items: [{ order_item_id: oi!.id, qty: 4, sale_unit_id: ctx.caja }], p_close: false, p_notes: null,
    });
    expect(over.error?.message).toMatch(/over_receive_not_allowed/);

    const before = (await product(ctx.alfajor)).stock;
    const rec = await rpc(ctx.owner, "purchase_receive", {
      p_order_id: orderId, p_store_id: null, p_supplier_id: null, p_received_date: null, p_remito_number: null,
      p_currency: null, p_fx_rate: null, p_items: [{ order_item_id: oi!.id, qty: 3, sale_unit_id: ctx.caja }], p_close: false, p_notes: null,
    });
    expect(rec.error).toBeNull();
    expect((await product(ctx.alfajor)).stock).toBe(before + 36);
    const [gi] = await receiptItems(rec.data as string);
    // Costo de la OC: 1200 con 10 % = 1080 la caja → 90 por unidad.
    expect(Number(gi!.unit_cost)).toBe(90);
    expect(Number(gi!.sale_unit_cost)).toBe(1080);
    const after = await one<{ status: string; units_received: number }>(
      ctx.admin.from("purchase_orders").select("status, units_received").eq("id", orderId).single(),
    );
    expect(after.status).toBe("received");
    expect(Number(after.units_received)).toBe(36);
  });

  it("factura con renglón por bulto: neto de la factura, renglón por unidad y stock por la recepción", async () => {
    const before = (await product(ctx.alfajor)).stock;
    const r = await rpc(ctx.owner, "supplier_invoice_save_full", {
      p_id: null,
      p: {
        supplier_id: ctx.supplier,
        kind: "invoice",
        letter: "B",
        point_of_sale: 3,
        number: 77,
        issue_date: "2026-12-20",
        vat_lines: [{ rate: 0, net: 2400, vat: 0 }],
        total: 2400,
      },
      p_receipt_ids: null,
      p_lines: [{ kind: "item", product_id: ctx.alfajor, qty: 2, unit_cost: 1200, vat_rate: 0, sale_unit_id: ctx.caja }],
      p_store_id: ctx.store,
    });
    expect(r.error).toBeNull();
    const [line] = await one<Array<Record<string, unknown>>>(
      ctx.admin.from("supplier_invoice_lines").select("*").eq("invoice_id", r.data as string),
    );
    expect(Number(line!.qty)).toBe(24);
    expect(Number(line!.unit_cost)).toBe(100);
    expect(Number(line!.net)).toBe(2400);
    expect(Number(line!.sale_unit_qty)).toBe(2);
    expect(Number(line!.sale_unit_cost)).toBe(1200);
    expect(line!.receipt_item_id).toBeTruthy();
    expect((await product(ctx.alfajor)).stock).toBe(before + 24);
    const gi = await one<{ qty: number; unit_cost: number }>(
      ctx.admin.from("goods_receipt_items").select("qty, unit_cost").eq("id", line!.receipt_item_id as string).single(),
    );
    expect(Number(gi.qty)).toBe(24);
    expect(Number(gi.unit_cost)).toBe(100);

    const frac = await rpc(ctx.owner, "supplier_invoice_save_full", {
      p_id: null,
      p: { supplier_id: ctx.supplier, kind: "invoice", letter: "B", point_of_sale: 3, number: 78, issue_date: "2026-12-20", vat_lines: [{ rate: 0, net: 1800, vat: 0 }], total: 1800 },
      p_receipt_ids: null,
      p_lines: [{ kind: "item", product_id: ctx.alfajor, qty: 1.5, unit_cost: 1200, vat_rate: 0, sale_unit_id: ctx.caja }],
      p_store_id: ctx.store,
    });
    expect(frac.error?.message).toMatch(/sale_unit_quantity_invalid/);
  });

  it("aislamiento: otro negocio no compra con un bulto ajeno ni ve sus precios por bulto", async () => {
    const r = await rpc(ctx.ownerB, "purchase_receive", {
      p_order_id: null, p_store_id: ctx.storeB, p_supplier_id: ctx.supplierB, p_received_date: null, p_remito_number: null,
      p_currency: "ARS", p_fx_rate: 1, p_items: [{ product_id: ctx.productB, qty: 1, unit_cost: 10, sale_unit_id: ctx.caja }], p_close: false, p_notes: null,
    });
    expect(r.error?.message).toMatch(/sale_unit_invalid/);
    // Ni con el artículo del otro negocio.
    const r2 = await rpc(ctx.ownerB, "purchase_receive", {
      p_order_id: null, p_store_id: ctx.storeB, p_supplier_id: ctx.supplierB, p_received_date: null, p_remito_number: null,
      p_currency: "ARS", p_fx_rate: 1, p_items: [{ product_id: ctx.alfajor, qty: 1, unit_cost: 10, sale_unit_id: ctx.caja }], p_close: false, p_notes: null,
    });
    expect(r2.error).not.toBeNull();
    expect((await product(ctx.productB)).stock).toBe(0);

    expect((await rpc(ctx.ownerB, "price_list_sale_unit_price_set", { p_list: ctx.list, p_sale_unit: ctx.caja, p_price: 1 })).error?.message).toMatch(
      /price_list_not_found/,
    );
    expect((await rpc(ctx.ownerB, "price_list_sale_unit_price_set", { p_list: ctx.listB, p_sale_unit: ctx.caja, p_price: 1 })).error?.message).toMatch(
      /sale_unit_invalid/,
    );
  });

  it("precio por bulto en la lista: rol, alta, cambio y baja lógica auditados; sin escritura directa", async () => {
    const cashier = await rpc(ctx.cashier, "price_list_sale_unit_price_set", { p_list: ctx.list, p_sale_unit: ctx.caja, p_price: 1100 });
    expect(cashier.error?.message).toMatch(/forbidden/);

    const direct = await ctx.owner
      .from("price_list_sale_unit_prices" as never)
      .insert({ tenant_id: ctx.tenantA, price_list_id: ctx.list, sale_unit_id: ctx.caja, price: 1 } as never);
    expect(direct.error).not.toBeNull();

    const a = await rpc(ctx.owner, "price_list_sale_unit_price_set", { p_list: ctx.list, p_sale_unit: ctx.caja, p_price: 1050 });
    expect(a.error).toBeNull();
    const b = await rpc(ctx.owner, "price_list_sale_unit_price_set", { p_list: ctx.list, p_sale_unit: ctx.caja, p_price: 1100 });
    expect(b.error).toBeNull();
    expect(b.data).toBe(a.data);
    expect((await rpc(ctx.owner, "price_list_sale_unit_price_set", { p_list: ctx.list, p_sale_unit: ctx.caja, p_price: 0 })).error?.message).toMatch(
      /invalid_price/,
    );

    const mine = await one<Array<{ price: number }>>(
      ctx.owner.from("price_list_sale_unit_prices" as never).select("price").eq("price_list_id", ctx.list).is("deleted_at", null),
    );
    expect(mine.map((x) => Number(x.price))).toEqual([1100]);
    // El otro negocio no lo ve.
    const theirs = await one<unknown[]>(ctx.ownerB.from("price_list_sale_unit_prices" as never).select("id").eq("price_list_id", ctx.list));
    expect(theirs).toHaveLength(0);

    const audits = await one<Array<{ action: string }>>(
      ctx.admin.from("audit_logs").select("action").eq("tenant_id", ctx.tenantA).eq("entity_type", "price_list_sale_unit_prices").eq("entity_id", a.data as string),
    );
    expect(audits.map((x) => x.action).sort()).toEqual(["price_list_sale_unit_price_created", "price_list_sale_unit_price_updated"]);
  });

  it("un precio por bulto en la lista se cobra en el POS", async () => {
    const prices = await one<Array<{ price_list_id: string; sale_unit_id: string; price: number }>>(
      ctx.owner.from("price_list_sale_unit_prices" as never).select("price_list_id, sale_unit_id, price").is("deleted_at", null),
    );
    const map = new Map(prices.map((p) => [`${p.price_list_id}|${p.sale_unit_id}`, Number(p.price)]));
    const su = withListPackPrice({ id: ctx.caja, units: 12, price: null as number | null, discountPct: 0 }, ctx.list, map);
    const packPrice = saleUnitPrice(su, 100);
    expect(packPrice).toBe(1100);
    const line = expandSaleUnitLine({
      quantity: 1,
      unitPrice: packPrice,
      discount: 0,
      saleUnit: { id: ctx.caja, units: 12, basePrice: 100, label: "Caja", price: su.price, discountPct: 0, allowDiscount: true },
    });

    expect((await rpc(ctx.owner, "open_cash_shift", { p_register_id: ctx.register, p_opening_amount: 0 })).error).toBeNull();
    const before = (await product(ctx.alfajor)).stock;
    const sale = await rpc(ctx.owner, "create_sale", {
      p_items: [{ product_id: ctx.alfajor, ...line, sale_unit_id: ctx.caja }],
      p_payments: [{ method: "cash", amount: 1100 }],
    });
    expect(sale.error).toBeNull();
    expect(Number((sale.data as { total: number }).total)).toBe(1100);
    expect((await product(ctx.alfajor)).stock).toBe(before - 12);
    const [si] = await one<Array<Record<string, unknown>>>(
      ctx.admin.from("sale_items").select("quantity, sale_unit_id, sale_unit_qty").eq("sale_id", (sale.data as { sale_id: string }).sale_id),
    );
    expect(Number(si!.quantity)).toBe(12);
    expect(si!.sale_unit_id).toBe(ctx.caja);
    expect(Number(si!.sale_unit_qty)).toBe(1);

    // Quitar el precio de la lista vuelve al derivado (baja lógica, auditada).
    expect((await rpc(ctx.owner, "price_list_sale_unit_price_set", { p_list: ctx.list, p_sale_unit: ctx.caja, p_price: null })).error).toBeNull();
    const left = await one<unknown[]>(
      ctx.owner.from("price_list_sale_unit_prices" as never).select("id").eq("price_list_id", ctx.list).is("deleted_at", null),
    );
    expect(left).toHaveLength(0);
  });
});
