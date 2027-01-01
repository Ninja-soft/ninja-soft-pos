// @vitest-environment node
// =============================================================================
// PRD-17 · importaciones reversibles (ADR-306, migración
// 20270213120000_prd17_importaciones_reversibles):
//   • import_products / import_customers aplicados dejan un lote
//     (import_batches) con la imagen previa de cada fila (import_batch_rows);
//     el dry-run no deja lote.
//   • import_revert(p_batch_id, p_apply): dry-run por defecto; lo creado pasa
//     a baja lógica (nunca DELETE), lo actualizado vuelve a su imagen previa,
//     lo cambiado después se omite ("skipped_changed").
//   • Idempotente: lo revertido no se toca otra vez; un lote revertido
//     contesta already_reverted. Auditoría import_reverted con conteos.
//   • Rol (dueño y encargado; el cajero no), negocio ajeno (not_found y RLS),
//     plazo de 30 días.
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

const STAMP = `prd17-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  owner: User;
  manager: User;
  cashier: User;
  ownerB: User;
  userIds: string[];
  batchProducts: string;
  batchCustomers: string;
};
const ctx = {} as Ctx;

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

type ImportRes = { applied: boolean; created: number; updated: number; batch_id?: string };
type RevertRes = {
  applied: boolean;
  already_reverted: boolean;
  status: string;
  reverted: number;
  skipped_changed: number;
  skipped_missing: number;
  errors: number;
  warnings: number;
  rows: { entity_id: string; action: string; status: string; message: string | null }[];
};

const product = (row: number, over: Record<string, unknown>) => ({
  _row: row,
  name: null,
  sku: null,
  barcode: null,
  price: null,
  cost: null,
  category: null,
  brand: null,
  tax_rate: null,
  unit: null,
  stock: null,
  stock_min: null,
  track_stock: null,
  ...over,
});

const customer = (row: number, over: Record<string, unknown>) => ({
  _row: row,
  name: null,
  document_type: null,
  document_number: null,
  iva_condition: null,
  email: null,
  phone: null,
  address: null,
  notes: null,
  ...over,
});

const SKU = `SKU-${STAMP}`;
const DOC0 = String(20000000 + Math.floor(Math.random() * 9_000_000));
const DOC1 = String(30000000 + Math.floor(Math.random() * 9_000_000));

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

type ProductRow = { id: string; name: string; price: number; deleted_at: string | null };
async function productBySku(sku: string): Promise<ProductRow | undefined> {
  const { data } = await ctx.admin
    .from("products")
    .select("id, name, price, deleted_at")
    .eq("tenant_id", ctx.tenantA)
    .eq("sku", sku);
  return ((data ?? []) as ProductRow[])[0];
}

type CustomerRow = { id: string; name: string; email: string | null; deleted_at: string | null };
async function customerByDoc(doc: string): Promise<CustomerRow | undefined> {
  const { data } = await ctx.admin
    .from("customers")
    .select("id, name, email, deleted_at")
    .eq("tenant_id", ctx.tenantA)
    .eq("document_number", doc);
  return ((data ?? []) as CustomerRow[])[0];
}

async function batch(id: string) {
  const { data } = await ctx.admin.from("import_batches" as never).select("*").eq("id", id).single();
  return data as unknown as { status: string; entity: string; created_count: number; updated_count: number; tracked_count: number; reverted_count: number };
}

describe.skipIf(!enabled)("PRD-17 · importaciones reversibles", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: tenants, error } = await admin
      .from("tenants")
      .insert([
        { name: `Rev A ${STAMP}`, slug: `reva-${STAMP}`, status: "active" },
        { name: `Rev B ${STAMP}`, slug: `revb-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (error || !tenants) throw error ?? new Error("tenants");
    ctx.tenantA = tenants.find((t) => t.slug === `reva-${STAMP}`)!.id;
    ctx.tenantB = tenants.find((t) => t.slug === `revb-${STAMP}`)!.id;

    const { error: addErr } = await admin.from("subscription_addons").insert([
      { tenant_id: ctx.tenantA, addon_key: "importacion_excel", status: "active", source: "granted" },
      { tenant_id: ctx.tenantB, addon_key: "importacion_excel", status: "active", source: "granted" },
    ]);
    if (addErr) throw addErr;

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.manager = await makeUser(admin, `enc-${STAMP}@test.local`, ctx.tenantA, "manager");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenantA, "cashier");
    ctx.ownerB = await makeUser(admin, `owner-b-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.manager.id, ctx.cashier.id, ctx.ownerB.id);

    // Estado previo: P0 y C0 ya existen (cargados por una importación anterior).
    const pre = await rpc(ctx.owner.client, "import_products", {
      p_rows: [product(2, { name: "Yerba previa", sku: `${SKU}-0`, price: 100 })],
      p_apply: true,
      p_file_name: "previo.xlsx",
    });
    if (pre.error) throw new Error(pre.error.message);
    const preC = await rpc(ctx.owner.client, "import_customers", {
      p_rows: [customer(2, { name: "Cliente previo", document_type: "dni", document_number: DOC0, email: "antes@test.local" })],
      p_apply: true,
    });
    if (preC.error) throw new Error(preC.error.message);
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      for (const table of [
        "import_batch_rows",
        "import_batches",
        "price_label_queue",
        "product_price_history",
        "product_stock",
        "stock_movements",
        "products",
        "categories",
        "brands",
        "customers",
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

  it("el dry-run de la importación no deja lote", async () => {
    const { count: before } = await ctx.admin
      .from("import_batches" as never)
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantA);
    const r = await rpc(ctx.owner.client, "import_products", {
      p_rows: [product(2, { name: "Solo revisión", sku: `${SKU}-dry`, price: 5 })],
      p_apply: false,
    });
    expect(r.error).toBeNull();
    expect((r.data as ImportRes).batch_id).toBeUndefined();
    const { count: after } = await ctx.admin
      .from("import_batches" as never)
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantA);
    expect(after).toBe(before);
  });

  it("aplicar deja el lote con la imagen previa y la auditoría lo referencia", async () => {
    const r = await rpc(ctx.manager.client, "import_products", {
      p_rows: [
        product(2, { name: "Yerba nueva", sku: `${SKU}-0`, price: 150 }),
        product(3, { name: "Azúcar", sku: `${SKU}-1`, price: 10 }),
        product(4, { name: "Fideos", sku: `${SKU}-2`, price: 20 }),
        product(5, { name: "Arroz", sku: `${SKU}-3`, price: 30 }),
      ],
      p_apply: true,
      p_file_name: "lote.xlsx",
    });
    expect(r.error).toBeNull();
    const res = r.data as ImportRes;
    expect(res).toMatchObject({ applied: true, created: 3, updated: 1 });
    expect(res.batch_id).toBeTruthy();
    ctx.batchProducts = res.batch_id!;

    expect(await batch(ctx.batchProducts)).toMatchObject({
      status: "applied",
      entity: "products",
      created_count: 3,
      updated_count: 1,
      tracked_count: 4,
    });
    const { data: rows } = await ctx.admin
      .from("import_batch_rows" as never)
      .select("action, before")
      .eq("batch_id", ctx.batchProducts);
    const upd = ((rows ?? []) as unknown as { action: string; before: Record<string, unknown> | null }[]).find(
      (x) => x.action === "update",
    );
    expect(upd?.before).toMatchObject({ name: "Yerba previa" });
    expect(Number(upd?.before?.price)).toBe(100);

    const { data: audits } = await ctx.admin
      .from("audit_logs")
      .select("after_data")
      .eq("tenant_id", ctx.tenantA)
      .eq("action", "imported")
      .eq("entity_type", "products");
    const mine = ((audits ?? []) as { after_data: Record<string, unknown> }[]).filter(
      (a) => a.after_data.batch_id === ctx.batchProducts,
    );
    expect(mine).toHaveLength(1);
  });

  it("el cajero no revierte ni ve los lotes; otro negocio tampoco", async () => {
    const c = await rpc(ctx.cashier.client, "import_revert", { p_batch_id: ctx.batchProducts, p_apply: true });
    expect(c.error?.message).toMatch(/forbidden/);
    const { data: seen } = await ctx.cashier.client.from("import_batches" as never).select("id");
    expect(seen ?? []).toHaveLength(0);

    const b = await rpc(ctx.ownerB.client, "import_revert", { p_batch_id: ctx.batchProducts, p_apply: true });
    expect(b.error?.message).toMatch(/import_batch_not_found/);
    const { data: seenB } = await ctx.ownerB.client.from("import_batches" as never).select("id").eq("id", ctx.batchProducts);
    expect(seenB ?? []).toHaveLength(0);
    const { data: rowsB } = await ctx.ownerB.client
      .from("import_batch_rows" as never)
      .select("id")
      .eq("batch_id", ctx.batchProducts);
    expect(rowsB ?? []).toHaveLength(0);

    const { data: seenOwner } = await ctx.owner.client.from("import_batches" as never).select("id").eq("id", ctx.batchProducts);
    expect(seenOwner ?? []).toHaveLength(1);
    // Sin escritura por el Data API.
    const { error: delErr } = await ctx.owner.client.from("import_batches" as never).delete().eq("id", ctx.batchProducts);
    expect(delErr).not.toBeNull();
    expect(await batch(ctx.batchProducts)).toMatchObject({ status: "applied" });
  });

  it("editar un producto a mano y revertir: ese queda omitido y el resto se revierte", async () => {
    const p2 = await productBySku(`${SKU}-2`);
    const { error: editErr } = await ctx.owner.client.from("products").update({ price: 999 } as never).eq("id", p2!.id);
    expect(editErr).toBeNull();

    // Dry-run: predice y no escribe.
    const dry = await rpc(ctx.owner.client, "import_revert", { p_batch_id: ctx.batchProducts });
    expect(dry.error).toBeNull();
    expect(dry.data as RevertRes).toMatchObject({ applied: false, reverted: 3, skipped_changed: 1, errors: 0 });
    expect((await productBySku(`${SKU}-1`))?.deleted_at).toBeNull();
    expect(Number((await productBySku(`${SKU}-0`))?.price)).toBe(150);
    expect(await batch(ctx.batchProducts)).toMatchObject({ status: "applied" });

    const r = await rpc(ctx.manager.client, "import_revert", { p_batch_id: ctx.batchProducts, p_apply: true });
    expect(r.error).toBeNull();
    const res = r.data as RevertRes;
    expect(res).toMatchObject({ applied: true, status: "partially_reverted", reverted: 3, skipped_changed: 1, errors: 0 });
    expect(res.rows.find((x) => x.entity_id === p2!.id)).toMatchObject({ status: "skipped_changed" });

    // Creados → baja lógica (la fila sigue existiendo); actualizado → imagen previa.
    const p1 = await productBySku(`${SKU}-1`);
    expect(p1).toBeDefined();
    expect(p1!.deleted_at).not.toBeNull();
    expect((await productBySku(`${SKU}-3`))?.deleted_at).not.toBeNull();
    const p0 = await productBySku(`${SKU}-0`);
    expect(p0).toMatchObject({ name: "Yerba previa", deleted_at: null });
    expect(Number(p0!.price)).toBe(100);
    const p2after = await productBySku(`${SKU}-2`);
    expect(p2after?.deleted_at).toBeNull();
    expect(Number(p2after?.price)).toBe(999);

    const { data: audits } = await ctx.admin
      .from("audit_logs")
      .select("entity_id, after_data")
      .eq("tenant_id", ctx.tenantA)
      .eq("action", "import_reverted");
    const list = (audits ?? []) as { entity_id: string; after_data: Record<string, unknown> }[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ entity_id: ctx.batchProducts });
    expect(list[0]!.after_data).toMatchObject({ reverted: 3, skipped_changed: 1, status: "partially_reverted" });
  });

  it("es idempotente: lo revertido no se toca otra vez y un lote revertido no escribe", async () => {
    const again = await rpc(ctx.owner.client, "import_revert", { p_batch_id: ctx.batchProducts, p_apply: true });
    expect(again.error).toBeNull();
    expect(again.data as RevertRes).toMatchObject({ reverted: 0, skipped_changed: 1, status: "partially_reverted" });
    expect((again.data as RevertRes).rows).toHaveLength(1);

    // Si el producto vuelve a quedar como lo dejó el lote, la reversión lo toma.
    const p2 = await productBySku(`${SKU}-2`);
    await ctx.owner.client.from("products").update({ price: 20 } as never).eq("id", p2!.id);
    const last = await rpc(ctx.owner.client, "import_revert", { p_batch_id: ctx.batchProducts, p_apply: true });
    expect(last.error).toBeNull();
    expect(last.data as RevertRes).toMatchObject({ reverted: 1, skipped_changed: 0, status: "reverted" });
    expect((await productBySku(`${SKU}-2`))?.deleted_at).not.toBeNull();
    expect(await batch(ctx.batchProducts)).toMatchObject({ status: "reverted", reverted_count: 4 });

    const { count: auditsBefore } = await ctx.admin
      .from("audit_logs")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantA)
      .eq("action", "import_reverted");
    const noop = await rpc(ctx.owner.client, "import_revert", { p_batch_id: ctx.batchProducts, p_apply: true });
    expect(noop.error).toBeNull();
    expect(noop.data as RevertRes).toMatchObject({ already_reverted: true, reverted: 0, status: "reverted" });
    const { count: auditsAfter } = await ctx.admin
      .from("audit_logs")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantA)
      .eq("action", "import_reverted");
    expect(auditsAfter).toBe(auditsBefore);
  });

  it("clientes: el creado pasa a baja lógica y el actualizado vuelve a su imagen previa", async () => {
    const r = await rpc(ctx.owner.client, "import_customers", {
      p_rows: [
        customer(2, { name: "Cliente previo", document_number: DOC0, email: "despues@test.local" }),
        customer(3, { name: "Cliente nuevo", document_type: "dni", document_number: DOC1 }),
      ],
      p_apply: true,
      p_file_name: "clientes.xlsx",
    });
    expect(r.error).toBeNull();
    const res = r.data as ImportRes;
    expect(res).toMatchObject({ created: 1, updated: 1 });
    ctx.batchCustomers = res.batch_id!;
    expect((await customerByDoc(DOC0))?.email).toBe("despues@test.local");

    const rev = await rpc(ctx.owner.client, "import_revert", { p_batch_id: ctx.batchCustomers, p_apply: true });
    expect(rev.error).toBeNull();
    expect(rev.data as RevertRes).toMatchObject({ reverted: 2, skipped_changed: 0, status: "reverted" });
    expect(await customerByDoc(DOC0)).toMatchObject({ email: "antes@test.local", deleted_at: null });
    const c1 = await customerByDoc(DOC1);
    expect(c1).toBeDefined();
    expect(c1!.deleted_at).not.toBeNull();
  });

  it("pasados 30 días el lote ya no se revierte", async () => {
    const r = await rpc(ctx.owner.client, "import_products", {
      p_rows: [product(2, { name: "Viejo", sku: `${SKU}-old`, price: 1 })],
      p_apply: true,
    });
    expect(r.error).toBeNull();
    const id = (r.data as ImportRes).batch_id!;
    const { error: upErr } = await ctx.admin
      .from("import_batches" as never)
      .update({ created_at: new Date(Date.now() - 31 * 86_400_000).toISOString() } as never)
      .eq("id", id);
    expect(upErr).toBeNull();
    const rev = await rpc(ctx.owner.client, "import_revert", { p_batch_id: id });
    expect(rev.error?.message).toMatch(/import_revert_expired/);
    expect((await productBySku(`${SKU}-old`))?.deleted_at).toBeNull();
  });
});
