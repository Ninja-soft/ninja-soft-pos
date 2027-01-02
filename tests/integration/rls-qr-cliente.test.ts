// @vitest-environment node
// =============================================================================
// HW-07 · ADR-327: credencial QR del cliente. El token es aleatorio, propio
// del negocio, rotable y revocable; resolverlo pasa por customer_qr_resolve,
// que sólo busca en el negocio activo del usuario. La tabla no tiene acceso
// directo.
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

const STAMP = `qrc-test-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; email: string; client: SupabaseClient };
const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  tenantB: string;
  customer: string;
  customerB: string;
  owner: User;
  cashier: User;
  viewer: User;
  ownerB: User;
  userIds: string[];
};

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
  return { id, email, client };
}

type RpcOut = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcOut>;
const tokenOf = (r: RpcOut) => (r.data as { token: string }).token;

describe.skipIf(!enabled)("HW-07 · credencial QR del cliente", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    for (const [k, name] of [
      ["tenant", "QrCli A"],
      ["tenantB", "QrCli B"],
    ] as const) {
      const { data, error } = await admin
        .from("tenants")
        .insert({ name: `${name} ${STAMP}`, slug: `${name.toLowerCase().replace(" ", "-")}-${STAMP}`, status: "active" })
        .select("id")
        .single();
      if (error || !data) throw error ?? new Error("tenant");
      ctx[k] = data.id;
    }
    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.viewer = await makeUser(admin, `ver-${STAMP}@test.local`, ctx.tenant, "viewer");
    ctx.ownerB = await makeUser(admin, `ownerb-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.viewer.id, ctx.ownerB.id);

    for (const [k, t] of [
      ["customer", ctx.tenant],
      ["customerB", ctx.tenantB],
    ] as const) {
      const { data, error } = await admin
        .from("customers")
        .insert({ tenant_id: t, name: `Ana ${STAMP}`, document_type: "dni", document_number: "30123456" })
        .select("id")
        .single();
      if (error || !data) throw error ?? new Error("customer");
      ctx[k] = data.id;
    }
  }, 120_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenant, ctx.tenantB].filter(Boolean)) {
      await admin.from("customer_qr_credentials").delete().eq("tenant_id", t);
      await admin.from("customers").delete().eq("tenant_id", t);
      await admin.from("audit_logs").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 120_000);

  it("el cajero emite la credencial; ver la vigente no la cambia y el token no es el id", async () => {
    const a = await rpc(ctx.cashier.client, "customer_qr_issue", { p_customer_id: ctx.customer });
    expect(a.error).toBeNull();
    const b = await rpc(ctx.owner.client, "customer_qr_issue", { p_customer_id: ctx.customer });
    expect(tokenOf(b)).toBe(tokenOf(a));
    expect(tokenOf(a)).not.toBe(ctx.customer);
    expect(tokenOf(a)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("resuelve sólo dentro del negocio activo y devuelve id y nombre, nada más", async () => {
    const t = tokenOf(await rpc(ctx.cashier.client, "customer_qr_issue", { p_customer_id: ctx.customer }));
    const mine = await rpc(ctx.cashier.client, "customer_qr_resolve", { p_token: t });
    expect(mine.error).toBeNull();
    expect(mine.data).toEqual({ id: ctx.customer, name: `Ana ${STAMP}` });

    const other = await rpc(ctx.ownerB.client, "customer_qr_resolve", { p_token: t });
    expect(other.error).toBeNull();
    expect(other.data).toBeNull();

    const missing = await rpc(ctx.cashier.client, "customer_qr_resolve", { p_token: "aaaaaaaa-9a4d-4b6f-8e21-7c5d0a9b1e42" });
    expect(missing.data).toBeNull();

    const anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const a = await rpc(anon, "customer_qr_resolve", { p_token: t });
    expect(a.data ?? null).toBeNull();
    expect(a.error).not.toBeNull();
  });

  it("no se emite para un cliente de otro negocio ni con solo lectura", async () => {
    const cross = await rpc(ctx.owner.client, "customer_qr_issue", { p_customer_id: ctx.customerB });
    expect(cross.error?.message).toMatch(/customer_not_found/);
    const viewer = await rpc(ctx.viewer.client, "customer_qr_issue", { p_customer_id: ctx.customer });
    expect(viewer.error?.message).toMatch(/forbidden/);
    const viewerRevoke = await rpc(ctx.viewer.client, "customer_qr_revoke", { p_customer_id: ctx.customer });
    expect(viewerRevoke.error?.message).toMatch(/forbidden/);
  });

  it("rotar invalida el QR anterior; revocar lo deja sin efecto y emitir de nuevo da otro", async () => {
    const t1 = tokenOf(await rpc(ctx.cashier.client, "customer_qr_issue", { p_customer_id: ctx.customer }));
    const t2 = tokenOf(await rpc(ctx.cashier.client, "customer_qr_issue", { p_customer_id: ctx.customer, p_rotate: true }));
    expect(t2).not.toBe(t1);
    expect((await rpc(ctx.cashier.client, "customer_qr_resolve", { p_token: t1 })).data).toBeNull();
    expect((await rpc(ctx.cashier.client, "customer_qr_resolve", { p_token: t2 })).data).not.toBeNull();

    const rv = await rpc(ctx.cashier.client, "customer_qr_revoke", { p_customer_id: ctx.customer });
    expect(rv.data).toBe(true);
    expect((await rpc(ctx.cashier.client, "customer_qr_resolve", { p_token: t2 })).data).toBeNull();

    const t3 = tokenOf(await rpc(ctx.cashier.client, "customer_qr_issue", { p_customer_id: ctx.customer }));
    expect(t3).not.toBe(t2);
    expect((await rpc(ctx.cashier.client, "customer_qr_resolve", { p_token: t3 })).data).not.toBeNull();
  });

  it("la tabla no se lee ni se escribe directo, y la auditoría no guarda el token", async () => {
    const sel = await ctx.owner.client.from("customer_qr_credentials" as never).select("token");
    expect(sel.error).not.toBeNull();
    const ins = await ctx.owner.client
      .from("customer_qr_credentials" as never)
      .insert({ tenant_id: ctx.tenant, customer_id: ctx.customer } as never);
    expect(ins.error).not.toBeNull();

    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("action, after_data")
      .eq("tenant_id", ctx.tenant)
      .eq("entity_id", ctx.customer)
      .like("action", "customer_qr_%");
    const actions = (logs ?? []).map((l) => l.action);
    expect(actions).toEqual(expect.arrayContaining(["customer_qr_issued", "customer_qr_rotated", "customer_qr_revoked"]));
    expect(JSON.stringify(logs)).not.toMatch(/"token"/);
  });
});
