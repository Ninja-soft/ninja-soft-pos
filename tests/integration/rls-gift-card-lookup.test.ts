// @vitest-environment node
// =============================================================================
// PRD-09 (ADR-301) · gift_card_lookup: consulta de una gift card por código,
// contra la base (migración 20270212170000_prd09_gift_card_lookup.sql):
//   · dueño y cajero la consultan (código en minúsculas o sin guiones); la
//     respuesta trae monto, estado y últimos 4, nunca el código;
//   · solo lectura → forbidden; otro negocio → null (no la ve);
//   · formato inválido → gift_card_invalid_code;
//   · cada consulta queda auditada con hash + últimos 4, sin el código;
//   · después del canje figura como usada;
//   · tope de 20 consultas por minuto por usuario (rate_limited).
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd09-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type Ctx = {
  admin: SupabaseClient;
  tenant: string;
  tenant2: string;
  owner: User;
  cashier: User;
  cashier2: User;
  viewer: User;
  owner2: User;
  userIds: string[];
  code: string;
  cardId: string;
  customer: string;
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const lookup = (u: User, code: string) => rpc(u.client, "gift_card_lookup", { p_code: code });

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

async function makeTenant(admin: SupabaseClient, name: string): Promise<string> {
  const t = await admin
    .from("tenants")
    .insert({ name: `${name} ${STAMP}`, slug: `${name.toLowerCase()}-${STAMP}`, status: "active" })
    .select("id")
    .single();
  if (t.error || !t.data) throw t.error ?? new Error("tenant");
  return (t.data as { id: string }).id;
}

describe.skipIf(!enabled)("PRD-09 · gift_card_lookup", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    ctx.tenant = await makeTenant(admin, "PRD09A");
    ctx.tenant2 = await makeTenant(admin, "PRD09B");
    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.cashier2 = await makeUser(admin, `caj2-${STAMP}@test.local`, ctx.tenant, "cashier");
    ctx.viewer = await makeUser(admin, `ver-${STAMP}@test.local`, ctx.tenant, "viewer");
    ctx.owner2 = await makeUser(admin, `owner2-${STAMP}@test.local`, ctx.tenant2, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.cashier2.id, ctx.viewer.id, ctx.owner2.id);

    const addon = await admin
      .from("subscription_addons")
      .insert({ tenant_id: ctx.tenant, addon_key: "gift_cards", status: "active", source: "granted" } as never);
    if (addon.error) throw addon.error;

    const st = await ctx.owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    const store = (st.data as { id: string }).id;
    const gift = await ctx.owner.client
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Gift ${STAMP}`, price: 5000, stock: 0, is_gift_card: true } as never)
      .select("id")
      .single();
    if (gift.error || !gift.data) throw gift.error ?? new Error("gift");
    const c = await admin
      .from("customers")
      .insert({ tenant_id: ctx.tenant, name: `Cliente ${STAMP}` } as never)
      .select("id")
      .single();
    if (c.error || !c.data) throw c.error ?? new Error("customer");
    ctx.customer = (c.data as { id: string }).id;

    const reg = await ctx.owner.client
      .from("cash_registers")
      .insert({ store_id: store, name: "Caja 1" } as never)
      .select("id")
      .single();
    if (reg.error || !reg.data) throw reg.error ?? new Error("caja");
    const sh = await rpc(ctx.cashier.client, "open_cash_shift", {
      p_register_id: (reg.data as { id: string }).id,
      p_opening_amount: 0,
    });
    if (sh.error) throw new Error(sh.error.message);
    const sale = await rpc(ctx.cashier.client, "create_sale", {
      p_cash_shift_id: sh.data as string,
      p_items: [{ product_id: (gift.data as { id: string }).id, quantity: 1, unit_price: 5000, discount: 0 }],
      p_payments: [{ method: "cash", amount: 5000 }],
    });
    if (sale.error) throw new Error(sale.error.message);
    const saleId = (sale.data as { sale_id: string }).sale_id;
    const { data: vData, error: vErr } = await ctx.owner.client
      .from("store_credit_vouchers" as never)
      .select("id, code")
      .eq("sale_id", saleId);
    if (vErr) throw vErr;
    const [v] = (vData ?? []) as unknown as { id: string; code: string }[];
    if (!v) throw new Error("voucher");
    ctx.code = v.code;
    ctx.cardId = v.id;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenant, ctx.tenant2].filter(Boolean)) {
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
      await admin.from("store_credit_movements").delete().eq("tenant_id", t);
      await admin.from("store_credit_vouchers" as never).delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("el cajero la consulta (minúsculas, sin guiones): monto, estado y últimos 4, sin el código", async () => {
    const r = await lookup(ctx.cashier, ctx.code.toLowerCase().replace(/-/g, ""));
    expect(r.error).toBeNull();
    const d = r.data as Record<string, unknown>;
    expect(d).toMatchObject({ id: ctx.cardId, status: "active", code_last4: ctx.code.slice(-4) });
    expect(Number(d.amount)).toBe(5000);
    expect(d.expires_at).toBeTruthy();
    expect(d).not.toHaveProperty("code");
    expect(JSON.stringify(d)).not.toContain(ctx.code);
    const o = await lookup(ctx.owner, ctx.code);
    expect(o.error).toBeNull();
    expect((o.data as { id: string }).id).toBe(ctx.cardId);
  });

  it("solo lectura: forbidden", async () => {
    const r = await lookup(ctx.viewer, ctx.code);
    expect(r.error?.message).toMatch(/forbidden/);
  });

  it("otro negocio no la ve (null)", async () => {
    const r = await lookup(ctx.owner2, ctx.code);
    expect(r.error).toBeNull();
    expect(r.data).toBeNull();
  });

  it("formato inválido: gift_card_invalid_code", async () => {
    const r = await lookup(ctx.cashier, "VAL-ABCDEFGH");
    expect(r.error?.message).toMatch(/gift_card_invalid_code/);
  });

  it("cada consulta queda auditada con hash + últimos 4, nunca el código", async () => {
    const { data, error } = await ctx.admin
      .from("audit_logs")
      .select("action, after_data, actor_user_id")
      .eq("tenant_id", ctx.tenant)
      .eq("action", "gift_card_lookup");
    expect(error).toBeNull();
    const rows = (data ?? []) as { after_data: { code_hash: string; code_last4: string; found: boolean }; actor_user_id: string }[];
    const mine = rows.filter((r) => r.after_data.code_hash === sha256(ctx.code));
    expect(mine.length).toBeGreaterThanOrEqual(2);
    expect(mine.every((r) => r.after_data.found && r.after_data.code_last4 === ctx.code.slice(-4))).toBe(true);
    expect(JSON.stringify(data)).not.toContain(ctx.code);
  });

  it("después del canje figura como usada", async () => {
    const red = await rpc(ctx.cashier.client, "redeem_store_credit_voucher", {
      p_code: ctx.code,
      p_customer_id: ctx.customer,
    });
    expect(red.error).toBeNull();
    const r = await lookup(ctx.cashier, ctx.code);
    expect(r.data).toMatchObject({ status: "redeemed" });
    expect((r.data as { redeemed_at: string | null }).redeemed_at).toBeTruthy();
  });

  it("tope: 20 consultas por minuto por usuario, la 21 → rate_limited", async () => {
    const miss = "GC-AAAA-BBBB-CCCC-DDDD";
    for (let i = 0; i < 20; i++) {
      const r = await lookup(ctx.cashier2, miss);
      expect(r.error, `consulta ${i + 1}`).toBeNull();
      expect(r.data).toBeNull();
    }
    const over = await lookup(ctx.cashier2, ctx.code);
    expect(over.error?.message).toMatch(/rate_limited/);
    // El tope es por usuario: el dueño sigue pudiendo.
    const o = await lookup(ctx.owner, ctx.code);
    expect(o.error).toBeNull();
  }, 60_000);
});
