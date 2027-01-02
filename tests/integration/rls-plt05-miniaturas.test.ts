// @vitest-environment node
// =============================================================================
// PLT-05 (ADR-329): miniaturas de producto (product_images.thumb_path /
// card_path + 3 objetos por foto en el bucket product-images).
//
//   * El dueño sube las 3 variantes en su carpeta y registra la fila.
//   * Otro negocio no lee la fila ni sus paths, no la modifica, no puede
//     apuntar sus propias variantes a archivos ajenos (CHECK), no sube a la
//     carpeta ajena y no borra los objetos ajenos.
//   * Al borrar la foto el dueño borra los 3 objetos.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { productImageObjectPaths, productImageVariantPaths } from "@/lib/products/imageVariants";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `plt05${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const BUCKET = "product-images";
const PNG_1PX = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

type Ctx = {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  ownerA: SupabaseClient;
  ownerB: SupabaseClient;
  userIds: string[];
  productA: string;
  productB: string;
  imageA: string;
  pathsA: ReturnType<typeof productImageVariantPaths>;
};
const ctx = {} as Ctx;

async function makeUser(admin: SupabaseClient, email: string, tenantId: string) {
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
    .insert({ tenant_id: tenantId, user_id: id, role: "owner", status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

async function exists(admin: SupabaseClient, path: string): Promise<boolean> {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const name = path.slice(path.lastIndexOf("/") + 1);
  const { data } = await admin.storage.from(BUCKET).list(dir, { search: name });
  return (data ?? []).some((o) => o.name === name);
}

describe.skipIf(!enabled)("PLT-05 · miniaturas de producto aisladas por negocio", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];

    const tenants = await admin
      .from("tenants")
      .insert([
        { name: `PLT05 ${STAMP}`, slug: `a-${STAMP}`, status: "active" },
        { name: `PLT05B ${STAMP}`, slug: `b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (tenants.error || !tenants.data) throw tenants.error ?? new Error("tenants");
    ctx.tenantA = tenants.data.find((t) => t.slug === `a-${STAMP}`)!.id;
    ctx.tenantB = tenants.data.find((t) => t.slug === `b-${STAMP}`)!.id;

    const a = await makeUser(admin, `ownera-${STAMP}@test.local`, ctx.tenantA);
    const b = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB);
    ctx.ownerA = a.client;
    ctx.ownerB = b.client;
    ctx.userIds.push(a.id, b.id);

    ctx.productA = randomUUID();
    ctx.productB = randomUUID();
    const ins = await admin.from("products").insert([
      { id: ctx.productA, tenant_id: ctx.tenantA, name: `Foto A ${STAMP}`, price: 10 },
      { id: ctx.productB, tenant_id: ctx.tenantB, name: `Foto B ${STAMP}`, price: 10 },
    ] as never);
    if (ins.error) throw ins.error;

    ctx.pathsA = productImageVariantPaths(ctx.tenantA, ctx.productA, randomUUID());
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenantA) return;
    for (const t of [ctx.tenantA, ctx.tenantB]) {
      const { data: objs } = await admin.storage.from(BUCKET).list(`${t}/${t === ctx.tenantA ? ctx.productA : ctx.productB}`);
      const left = (objs ?? []).map((o) => `${t}/${t === ctx.tenantA ? ctx.productA : ctx.productB}/${o.name}`);
      if (left.length) await admin.storage.from(BUCKET).remove(left);
      await admin.from("product_images").delete().eq("tenant_id", t);
      await admin.from("products").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("el dueño sube las 3 variantes y registra la fila con thumb_path y card_path", async () => {
    const bucket = ctx.ownerA.storage.from(BUCKET);
    for (const p of [ctx.pathsA.full, ctx.pathsA.card, ctx.pathsA.thumb]) {
      const up = await bucket.upload(p, PNG_1PX, { contentType: "image/webp", upsert: false });
      expect(up.error, p).toBeNull();
    }
    const { data, error } = await ctx.ownerA
      .from("product_images")
      .insert({
        tenant_id: ctx.tenantA,
        product_id: ctx.productA,
        path: ctx.pathsA.full,
        url: bucket.getPublicUrl(ctx.pathsA.full).data.publicUrl,
        thumb_path: ctx.pathsA.thumb,
        card_path: ctx.pathsA.card,
        is_primary: true,
        sort: 0,
      } as never)
      .select("id, thumb_path, card_path")
      .single();
    expect(error).toBeNull();
    const row = data as { id: string; thumb_path: string; card_path: string };
    expect(row.thumb_path).toBe(ctx.pathsA.thumb);
    expect(row.card_path).toBe(ctx.pathsA.card);
    ctx.imageA = row.id;
  });

  it("otro negocio no lee la fila ni sus paths", async () => {
    const { data, error } = await ctx.ownerB
      .from("product_images")
      .select("id, path, thumb_path, card_path")
      .eq("id", ctx.imageA);
    expect(error).toBeNull();
    expect(data ?? []).toEqual([]);
  });

  it("otro negocio no cambia los paths de la fila ajena", async () => {
    await ctx.ownerB
      .from("product_images")
      .update({ thumb_path: `${ctx.tenantB}/x/y_160.webp` } as never)
      .eq("id", ctx.imageA);
    const { data } = await ctx.admin.from("product_images").select("thumb_path").eq("id", ctx.imageA).single();
    expect((data as { thumb_path: string }).thumb_path).toBe(ctx.pathsA.thumb);
  });

  it("otro negocio no puede apuntar sus variantes a archivos ajenos (CHECK)", async () => {
    const ins = await ctx.ownerB.from("product_images").insert({
      tenant_id: ctx.tenantB,
      product_id: ctx.productB,
      path: "",
      url: "https://example.com/x.webp",
      thumb_path: ctx.pathsA.thumb,
      card_path: ctx.pathsA.card,
    } as never);
    expect(ins.error).not.toBeNull();
    // Y el dueño tampoco puede dejar su propia fila apuntando afuera.
    const upd = await ctx.ownerA
      .from("product_images")
      .update({ card_path: `${ctx.tenantB}/${ctx.productB}/z_400.webp` } as never)
      .eq("id", ctx.imageA);
    expect(upd.error).not.toBeNull();
  });

  it("otro negocio no sube a la carpeta ajena ni borra los objetos ajenos", async () => {
    const intruder = productImageVariantPaths(ctx.tenantA, ctx.productA, randomUUID());
    const up = await ctx.ownerB.storage
      .from(BUCKET)
      .upload(intruder.thumb, PNG_1PX, { contentType: "image/webp", upsert: false });
    expect(up.error).not.toBeNull();
    await ctx.ownerB.storage.from(BUCKET).remove([ctx.pathsA.full, ctx.pathsA.card, ctx.pathsA.thumb]);
    for (const p of [ctx.pathsA.full, ctx.pathsA.card, ctx.pathsA.thumb]) {
      expect(await exists(ctx.admin, p), p).toBe(true);
    }
  });

  it("al borrar la foto el dueño borra los 3 objetos", async () => {
    const paths = productImageObjectPaths({
      path: ctx.pathsA.full,
      thumb_path: ctx.pathsA.thumb,
      card_path: ctx.pathsA.card,
    });
    expect(paths).toHaveLength(3);
    const rm = await ctx.ownerA.storage.from(BUCKET).remove(paths);
    expect(rm.error).toBeNull();
    for (const p of paths) expect(await exists(ctx.admin, p), p).toBe(false);
  });
});
