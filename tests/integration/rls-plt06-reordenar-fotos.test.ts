// @vitest-environment node
// =============================================================================
// PLT-06 (ADR-331): product_images_reorder.
//
//   * El dueño manda el orden nuevo: sort 0..n-1, la primera queda principal,
//     products.image_url pasa a ser la primera y queda en audit_logs.
//   * Otro negocio no puede reordenar la galería ajena (product_not_found) ni
//     meter una foto suya en la lista.
//   * Lista incompleta, con repetidos o con ids ajenos: invalid_order, sin
//     cambios a medias.
//   * El cajero (sin products.edit) no reordena.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `plt06${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type Ctx = {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  ownerA: SupabaseClient;
  cashierA: SupabaseClient;
  ownerB: SupabaseClient;
  userIds: string[];
  productA: string;
  productB: string;
  imgs: string[];
  imgB: string;
};
const ctx = {} as Ctx;

const url = (id: string) => `https://example.test/product-images/${id}_900.webp`;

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

async function gallery(productId: string) {
  const { data } = await ctx.admin
    .from("product_images")
    .select("id, sort, is_primary")
    .eq("product_id", productId)
    .order("sort", { ascending: true });
  return (data ?? []) as { id: string; sort: number; is_primary: boolean }[];
}

async function imageUrl(productId: string) {
  const { data } = await ctx.admin.from("products").select("image_url").eq("id", productId).single();
  return (data as { image_url: string | null } | null)?.image_url ?? null;
}

const reorder = (c: SupabaseClient, productId: string, ids: string[]) =>
  c.rpc("product_images_reorder" as never, { p_product_id: productId, p_image_ids: ids } as never);

describe.skipIf(!enabled)("PLT-06 · reordenar fotos del producto", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const tenants = await admin
      .from("tenants")
      .insert([
        { name: `PLT06 ${STAMP}`, slug: `a-${STAMP}`, status: "active" },
        { name: `PLT06B ${STAMP}`, slug: `b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (tenants.error || !tenants.data) throw tenants.error ?? new Error("tenants");
    ctx.tenantA = tenants.data.find((t) => t.slug === `a-${STAMP}`)!.id;
    ctx.tenantB = tenants.data.find((t) => t.slug === `b-${STAMP}`)!.id;

    const a = await makeUser(admin, `ownera-${STAMP}@test.local`, ctx.tenantA, "owner");
    const c = await makeUser(admin, `cashiera-${STAMP}@test.local`, ctx.tenantA, "cashier");
    const b = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.ownerA = a.client;
    ctx.cashierA = c.client;
    ctx.ownerB = b.client;
    ctx.userIds.push(a.id, c.id, b.id);

    ctx.productA = randomUUID();
    ctx.productB = randomUUID();
    ctx.imgs = [randomUUID(), randomUUID(), randomUUID()];
    ctx.imgB = randomUUID();
    const ins = await admin.from("products").insert([
      { id: ctx.productA, tenant_id: ctx.tenantA, name: `Fotos A ${STAMP}`, price: 10, image_url: url(ctx.imgs[0]!) },
      { id: ctx.productB, tenant_id: ctx.tenantB, name: `Fotos B ${STAMP}`, price: 10, image_url: url(ctx.imgB) },
    ] as never);
    if (ins.error) throw ins.error;
    const imgs = await admin.from("product_images").insert([
      ...ctx.imgs.map((id, i) => ({
        id,
        tenant_id: ctx.tenantA,
        product_id: ctx.productA,
        path: "",
        url: url(id),
        sort: i,
        is_primary: i === 0,
      })),
      {
        id: ctx.imgB,
        tenant_id: ctx.tenantB,
        product_id: ctx.productB,
        path: "",
        url: url(ctx.imgB),
        sort: 0,
        is_primary: true,
      },
    ]);
    if (imgs.error) throw imgs.error;
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenantA) return;
    for (const t of [ctx.tenantA, ctx.tenantB]) {
      await admin.from("audit_logs").delete().eq("tenant_id", t);
      await admin.from("product_images").delete().eq("tenant_id", t);
      await admin.from("products").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("el dueño mueve la foto 3 al lugar 1: sort 0,1,2, principal e image_url", async () => {
    const [f1, f2, f3] = ctx.imgs as [string, string, string];
    const { data, error } = await reorder(ctx.ownerA, ctx.productA, [f3, f1, f2]);
    expect(error).toBeNull();
    expect((data as { image_url: string }).image_url).toBe(url(f3));
    expect(await gallery(ctx.productA)).toEqual([
      { id: f3, sort: 0, is_primary: true },
      { id: f1, sort: 1, is_primary: false },
      { id: f2, sort: 2, is_primary: false },
    ]);
    expect(await imageUrl(ctx.productA)).toBe(url(f3));
    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("action, entity_id, before_data, after_data")
      .eq("tenant_id", ctx.tenantA)
      .eq("action", "product_images_reordered");
    expect(logs).toHaveLength(1);
    expect(logs![0]!.entity_id).toBe(ctx.productA);
    expect((logs![0]!.before_data as { order: string[] }).order).toEqual([f1, f2, f3]);
    expect((logs![0]!.after_data as { order: string[] }).order).toEqual([f3, f1, f2]);
  });

  it("listas inválidas se rechazan sin cambios a medias", async () => {
    const before = await gallery(ctx.productA);
    const [f1, f2, f3] = before.map((r) => r.id) as [string, string, string];
    for (const ids of [[f1, f2], [f1, f1, f2], [f1, f2, f3, ctx.imgB], [f1, f2, ctx.imgB], []]) {
      const { error } = await reorder(ctx.ownerA, ctx.productA, ids);
      expect(error?.message, JSON.stringify(ids)).toMatch(/invalid_order/);
    }
    expect(await gallery(ctx.productA)).toEqual(before);
  });

  it("otro negocio no reordena la galería ajena", async () => {
    const before = await gallery(ctx.productA);
    const ids = before.map((r) => r.id).reverse();
    const { error } = await reorder(ctx.ownerB, ctx.productA, ids);
    expect(error?.message).toMatch(/product_not_found/);
    expect(await gallery(ctx.productA)).toEqual(before);
    expect(await imageUrl(ctx.productB)).toBe(url(ctx.imgB));
  });

  it("el cajero (sin products.edit) no reordena", async () => {
    const before = await gallery(ctx.productA);
    const { error } = await reorder(ctx.cashierA, ctx.productA, before.map((r) => r.id).reverse());
    expect(error?.code).toBe("42501");
    expect(await gallery(ctx.productA)).toEqual(before);
  });
});
