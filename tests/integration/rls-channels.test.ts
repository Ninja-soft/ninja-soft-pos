// @vitest-environment node
// =============================================================================
// PLT-56 (ADR-255, migración 20270207290000): capa genérica de conectores de
// ecommerce. Aislamiento entre negocios, tokens deny-all, coalescing de la
// cola, sólo lectura por defecto y gating por la feature del provider.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos.
//
// Escenario: el provider es uno de prueba (`chtest<stamp>`) con su feature en
// feature_flags, habilitada sólo para el negocio A. B tiene una cuenta del
// mismo provider sin la feature. Las cuentas y los vínculos los crea
// service_role (lo que hará el conector de PLT-57).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = Math.random().toString(36).slice(2, 8).replace(/[^a-z0-9]/g, "x");
const PROVIDER = `chtest${STAMP}`;
const PROVIDER_OFF = `chtestoff${STAMP}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tA: string;
  tB: string;
  ownerA: User;
  viewerA: User;
  managerA: User;
  ownerB: User;
  userIds: string[];
  flagId: string;
  storeA: string;
  productA: string;
  productB: string;
  accA: string;
  accAOff: string;
  accB: string;
  linkA: string;
  linkB: string;
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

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

async function pendingJobs(accountId: string, kind: string) {
  const { data, error } = await ctx.admin
    .from("channel_jobs")
    .select("id, dedupe_key, status, payload")
    .eq("account_id", accountId)
    .eq("kind", kind)
    .eq("status", "pending");
  if (error) throw error;
  return (data ?? []) as Array<{ id: string; dedupe_key: string; status: string; payload: { link_id: string } }>;
}

describe.skipIf(!enabled)("PLT-56 · capa de conectores de ecommerce", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: t, error } = await admin
      .from("tenants")
      .insert([
        { name: `CH A ${STAMP}`, slug: `cha-${STAMP}`, status: "active" },
        { name: `CH B ${STAMP}`, slug: `chb-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (error || !t) throw error ?? new Error("tenants");
    const rows = t as { id: string; slug: string }[];
    ctx.tA = rows.find((x) => x.slug === `cha-${STAMP}`)!.id;
    ctx.tB = rows.find((x) => x.slug === `chb-${STAMP}`)!.id;

    // Feature del provider de prueba, sólo para A.
    const ff = await admin.from("feature_flags").insert({ key: PROVIDER, description: "PLT-56 test", default_enabled: false }).select("id").single();
    if (ff.error || !ff.data) throw ff.error ?? new Error("feature_flags");
    ctx.flagId = (ff.data as { id: string }).id;
    const tff = await admin.from("tenant_feature_flags").insert({ tenant_id: ctx.tA, feature_flag_id: ctx.flagId, enabled: true });
    if (tff.error) throw tff.error;

    ctx.ownerA = await makeUser(admin, `chowa-${STAMP}@test.local`, ctx.tA, "owner");
    ctx.viewerA = await makeUser(admin, `chvwa-${STAMP}@test.local`, ctx.tA, "viewer");
    ctx.managerA = await makeUser(admin, `chmga-${STAMP}@test.local`, ctx.tA, "manager");
    ctx.ownerB = await makeUser(admin, `chowb-${STAMP}@test.local`, ctx.tB, "owner");
    ctx.userIds.push(ctx.ownerA.id, ctx.viewerA.id, ctx.managerA.id, ctx.ownerB.id);

    const sA = await ctx.ownerA.client.from("stores").insert({ name: "Centro CH" } as never).select("id").single();
    if (sA.error || !sA.data) throw sA.error ?? new Error("store A");
    ctx.storeA = (sA.data as { id: string }).id;

    const prods = await admin
      .from("products")
      .insert([
        { tenant_id: ctx.tA, name: `Remera CH ${STAMP}`, sku: `CHA-${STAMP}`, price: 1500, cost: 700, stock: 0 },
        { tenant_id: ctx.tB, name: `Remera CH B ${STAMP}`, sku: `CHB-${STAMP}`, price: 1500, cost: 700, stock: 0 },
      ])
      .select("id, tenant_id");
    if (prods.error || !prods.data) throw prods.error ?? new Error("products");
    const pr = prods.data as { id: string; tenant_id: string }[];
    ctx.productA = pr.find((p) => p.tenant_id === ctx.tA)!.id;
    ctx.productB = pr.find((p) => p.tenant_id === ctx.tB)!.id;

    const accs = await admin
      .from("channel_accounts")
      .insert([
        { tenant_id: ctx.tA, provider: PROVIDER, external_id: `store-a-${STAMP}`, name: "Tienda A", store_id: ctx.storeA },
        { tenant_id: ctx.tA, provider: PROVIDER_OFF, external_id: `store-a2-${STAMP}`, name: "Tienda A sin feature" },
        { tenant_id: ctx.tB, provider: PROVIDER, external_id: `store-b-${STAMP}`, name: "Tienda B" },
      ])
      .select("id, tenant_id, provider");
    if (accs.error || !accs.data) throw accs.error ?? new Error("accounts");
    const ac = accs.data as { id: string; tenant_id: string; provider: string }[];
    ctx.accA = ac.find((a) => a.tenant_id === ctx.tA && a.provider === PROVIDER)!.id;
    ctx.accAOff = ac.find((a) => a.provider === PROVIDER_OFF)!.id;
    ctx.accB = ac.find((a) => a.tenant_id === ctx.tB)!.id;

    const tok = await admin.from("channel_tokens").insert({ account_id: ctx.accA, tenant_id: ctx.tA, access_token: "enc:v1:fake:fake" });
    if (tok.error) throw tok.error;
  }, 150_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tA) return;
    for (const t of [ctx.tA, ctx.tB]) {
      await admin.from("channel_accounts").delete().eq("tenant_id", t);
      await admin.from("tenant_feature_flags").delete().eq("tenant_id", t);
      // audit_logs es inmutable (ADR-083): si el negocio no se puede borrar, queda.
      await admin.from("tenants").delete().eq("id", t);
    }
    if (ctx.flagId) await admin.from("feature_flags").delete().eq("id", ctx.flagId);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("una cuenta nueva arranca en sólo lectura", async () => {
    const { data } = await ctx.admin.from("channel_accounts").select("id, writes_enabled").in("id", [ctx.accA, ctx.accAOff, ctx.accB]);
    expect(((data ?? []) as { writes_enabled: boolean }[]).every((a) => a.writes_enabled === false)).toBe(true);
  });

  it("otro negocio no ve las cuentas, los vínculos ni la cola", async () => {
    const a = await ctx.ownerA.client.from("channel_accounts").select("id");
    expect(a.error).toBeNull();
    expect(((a.data ?? []) as { id: string }[]).map((x) => x.id).sort()).toEqual([ctx.accA, ctx.accAOff].sort());
    const b = await ctx.ownerB.client.from("channel_accounts").select("id");
    expect(((b.data ?? []) as { id: string }[]).map((x) => x.id)).toEqual([ctx.accB]);
    const bA = await ctx.ownerB.client.from("channel_accounts").select("id").eq("id", ctx.accA);
    expect(bA.data ?? []).toHaveLength(0);
    const jobsB = await ctx.ownerB.client.from("channel_jobs").select("id").eq("account_id", ctx.accA);
    expect(jobsB.data ?? []).toHaveLength(0);
    const linksB = await ctx.ownerB.client.from("channel_product_links").select("id").eq("account_id", ctx.accA);
    expect(linksB.data ?? []).toHaveLength(0);
  });

  it("el token no se puede leer con authenticated (ni siquiera el dueño)", async () => {
    for (const u of [ctx.ownerA, ctx.managerA, ctx.ownerB]) {
      const r = await u.client.from("channel_tokens").select("access_token");
      expect(r.error).not.toBeNull();
      const g = await rpc(u.client, "channel_token_get", { p_account: ctx.accA });
      expect(g.error).not.toBeNull();
    }
    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    expect((await anon.from("channel_tokens").select("access_token")).error).not.toBeNull();
  });

  it("nadie escribe por REST ni llama a las RPC del worker", async () => {
    const ins = await ctx.ownerA.client
      .from("channel_accounts")
      .insert({ tenant_id: ctx.tA, provider: PROVIDER, external_id: "x" } as never);
    expect(ins.error).not.toBeNull();
    await ctx.ownerA.client.from("channel_accounts").update({ writes_enabled: true } as never).eq("id", ctx.accA);
    const { data } = await ctx.admin.from("channel_accounts").select("writes_enabled").eq("id", ctx.accA).single();
    expect((data as { writes_enabled: boolean }).writes_enabled).toBe(false);
    // Con la firma completa: el error tiene que ser de permiso, no de firma.
    const calls: Array<[string, Record<string, unknown>]> = [
      ["channel_jobs_claim", { p_limit: 1 }],
      ["channel_account_writes_enabled", { p_account: ctx.accA }],
      ["channel_token_get", { p_account: ctx.accA }],
      ["channel_account_upsert", { p_tenant: ctx.tA, p_user: ctx.ownerA.id, p_provider: PROVIDER, p: { external_id: "x" } }],
      ["_channel_enqueue", { p_account: ctx.accA, p_kind: "stock_push", p_dedupe: "x", p_ref: null, p_payload: {}, p_delay_seconds: 0, p_user: null }],
      ["channel_job_finish", { p_id: ctx.accA, p_status: "done", p_error: null, p_result: null, p_retry_ms: null }],
    ];
    for (const [fn, args] of calls) {
      const r = await rpc(ctx.ownerA.client, fn, args);
      expect(r.error?.message ?? "", fn).toMatch(/permission denied/i);
    }
  });

  it("el scope de la cuenta y del vínculo es el del negocio", async () => {
    const badLink = await ctx.admin
      .from("channel_product_links")
      .insert({ tenant_id: ctx.tA, account_id: ctx.accA, product_id: ctx.productB, external_product_id: "XB" });
    expect(badLink.error?.message).toMatch(/product_not_found/);
    const badAcc = await ctx.admin.from("channel_accounts").update({ store_id: ctx.storeA }).eq("id", ctx.accB);
    expect(badAcc.error?.message).toMatch(/store_not_found/);
  });

  it("el vínculo encola un push de stock y otro de precio; varios cambios de stock dejan 1 job coalescido", async () => {
    const l = await ctx.admin
      .from("channel_product_links")
      .insert({ tenant_id: ctx.tA, account_id: ctx.accA, product_id: ctx.productA, external_product_id: `P-${STAMP}`, linked_by: "sku" })
      .select("id")
      .single();
    if (l.error || !l.data) throw l.error ?? new Error("link");
    ctx.linkA = (l.data as { id: string }).id;
    expect(await pendingJobs(ctx.accA, "stock_push")).toHaveLength(1);
    expect(await pendingJobs(ctx.accA, "price_push")).toHaveLength(1);

    for (const delta of [5, -2, 3]) {
      const mv = await ctx.admin
        .from("stock_movements")
        .insert({ tenant_id: ctx.tA, product_id: ctx.productA, store_id: ctx.storeA, delta, reason: "adjustment", notes: "PLT-56" });
      if (mv.error) throw mv.error;
    }
    const stock = await pendingJobs(ctx.accA, "stock_push");
    expect(stock).toHaveLength(1);
    expect(stock[0]!.dedupe_key).toBe(`stock_push:${ctx.linkA}`);
    expect(stock[0]!.payload).toEqual({ link_id: ctx.linkA });

    const up = await ctx.admin.from("products").update({ price: 1600 }).eq("id", ctx.productA);
    if (up.error) throw up.error;
    const up2 = await ctx.admin.from("products").update({ price: 1700 }).eq("id", ctx.productA);
    if (up2.error) throw up2.error;
    expect(await pendingJobs(ctx.accA, "price_push")).toHaveLength(1);

    // El dueño y el encargado ven la cola; sólo lectura no.
    const mg = await ctx.managerA.client.from("channel_jobs").select("id").eq("account_id", ctx.accA);
    expect((mg.data ?? []).length).toBeGreaterThanOrEqual(2);
    const vw = await ctx.viewerA.client.from("channel_jobs").select("id").eq("account_id", ctx.accA);
    expect(vw.data ?? []).toHaveLength(0);
  });

  it("el snapshot del worker manda stock y precio absolutos", async () => {
    const s = await rpc(ctx.admin, "channel_link_snapshot", { p_link: ctx.linkA, p_kind: "stock_push" });
    expect(s.error).toBeNull();
    expect(s.data).toMatchObject({ push_enabled: true, external_product_id: `P-${STAMP}`, provider: PROVIDER });
    expect(typeof (s.data as { qty: number }).qty).toBe("number");
    const p = await rpc(ctx.admin, "channel_link_snapshot", { p_link: ctx.linkA, p_kind: "price_push" });
    expect(Number((p.data as { price: number }).price)).toBe(1700);
    const w = await rpc(ctx.admin, "channel_account_writes_enabled", { p_account: ctx.accA });
    expect(w.data).toBe(false);
  });

  it("sólo el dueño habilita la escritura; auditado; reencola lo vinculado; sin la feature no se habilita", async () => {
    const v = await rpc(ctx.viewerA.client, "channel_account_set_writes", { p_account: ctx.accA, p_enabled: true });
    expect(v.error?.message).toMatch(/forbidden/);
    const m = await rpc(ctx.managerA.client, "channel_account_set_writes", { p_account: ctx.accA, p_enabled: true });
    expect(m.error?.message).toMatch(/forbidden/);
    const b = await rpc(ctx.ownerB.client, "channel_account_set_writes", { p_account: ctx.accA, p_enabled: true });
    expect(b.error?.message).toMatch(/not_found/);
    const off = await rpc(ctx.ownerA.client, "channel_account_set_writes", { p_account: ctx.accAOff, p_enabled: true });
    expect(off.error?.message).toMatch(/feature_not_in_plan/);
    // Volver a sólo lectura siempre se puede (no cambia nada: ya estaba).
    const offOff = await rpc(ctx.ownerA.client, "channel_account_set_writes", { p_account: ctx.accAOff, p_enabled: false });
    expect(offOff.error).toBeNull();
    expect(offOff.data).toMatchObject({ changed: false });

    const ok = await rpc(ctx.ownerA.client, "channel_account_set_writes", { p_account: ctx.accA, p_enabled: true });
    expect(ok.error).toBeNull();
    expect(ok.data).toMatchObject({ ok: true, changed: true, writes_enabled: true, enqueued: 2 });
    expect(await pendingJobs(ctx.accA, "stock_push")).toHaveLength(1);
    const w = await rpc(ctx.admin, "channel_account_writes_enabled", { p_account: ctx.accA });
    expect(w.data).toBe(true);
    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("action, actor_user_id")
      .eq("entity_id", ctx.accA)
      .eq("action", "channel_writes_enabled");
    expect((logs ?? []) as { actor_user_id: string }[]).toEqual([expect.objectContaining({ actor_user_id: ctx.ownerA.id })]);

    const back = await rpc(ctx.ownerA.client, "channel_account_set_writes", { p_account: ctx.accA, p_enabled: false });
    expect(back.error).toBeNull();
    expect((await rpc(ctx.admin, "channel_account_writes_enabled", { p_account: ctx.accA })).data).toBe(false);
  });

  it("alta por service_role: exige la feature y una reconexión conserva el modo", async () => {
    const noFeat = await rpc(ctx.admin, "channel_account_upsert", {
      p_tenant: ctx.tB, p_user: ctx.ownerB.id, p_provider: PROVIDER, p: { external_id: `store-b2-${STAMP}` },
    });
    expect(noFeat.error?.message).toMatch(/feature_not_in_plan/);
    const other = await rpc(ctx.admin, "channel_account_upsert", {
      p_tenant: ctx.tA, p_user: ctx.ownerA.id, p_provider: PROVIDER, p: { external_id: `store-b-${STAMP}` },
    });
    expect(other.error?.message).toMatch(/account_in_other_tenant/);
    const re = await rpc(ctx.admin, "channel_account_upsert", {
      p_tenant: ctx.tA, p_user: ctx.ownerA.id, p_provider: PROVIDER, p: { external_id: `store-a-${STAMP}`, name: "Tienda A2" },
    });
    expect(re.error).toBeNull();
    expect(re.data).toBe(ctx.accA);
    const created = await rpc(ctx.admin, "channel_account_upsert", {
      p_tenant: ctx.tA, p_user: ctx.ownerA.id, p_provider: PROVIDER, p: { external_id: `store-a3-${STAMP}` },
    });
    expect(created.error).toBeNull();
    const { data } = await ctx.admin.from("channel_accounts").select("writes_enabled").eq("id", created.data as string).single();
    expect((data as { writes_enabled: boolean }).writes_enabled).toBe(false);
  });

  it("el worker cancela los trabajos de un negocio sin la feature del provider", async () => {
    const l = await ctx.admin
      .from("channel_product_links")
      .insert({ tenant_id: ctx.tB, account_id: ctx.accB, product_id: ctx.productB, external_product_id: `PB-${STAMP}` })
      .select("id")
      .single();
    if (l.error || !l.data) throw l.error ?? new Error("link B");
    ctx.linkB = (l.data as { id: string }).id;
    // Que estén vencidos ya (el alta los encola con 5 s de espera).
    await ctx.admin.from("channel_jobs").update({ next_attempt_at: new Date(Date.now() - 60_000).toISOString() }).eq("account_id", ctx.accB);
    const claim = await rpc(ctx.admin, "channel_jobs_claim", { p_limit: 200 });
    expect(claim.error).toBeNull();
    const claimed = (claim.data ?? []) as { id: string; account_id: string }[];
    expect(claimed.some((j) => j.account_id === ctx.accB)).toBe(false);
    const { data } = await ctx.admin.from("channel_jobs").select("status, result").eq("account_id", ctx.accB);
    const rows = (data ?? []) as { status: string; result: { note: string } }[];
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.status === "cancelled" && r.result.note === "feature_not_in_plan")).toBe(true);
    // Lo tomado de A se devuelve a la cola sin gastar intento.
    for (const j of claimed) {
      await rpc(ctx.admin, "channel_job_finish", { p_id: j.id, p_status: "retry", p_error: "test", p_result: null, p_retry_ms: 1000 });
    }
  });
});
