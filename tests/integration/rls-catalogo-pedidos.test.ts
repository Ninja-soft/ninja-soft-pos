// @vitest-environment node
// =============================================================================
// H10 · ADR-130: carrito y pedido del catálogo público.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// El cliente pide como anon; la cajera lo levanta y lo cobra en SU turno con
// el create_sale real; el cliente sigue el pedido con el token.
// audit_logs es inmutable (ADR-083): el cleanup no la toca.
// Las fechas se comparan en hora de Argentina (America/Argentina/Buenos_Aires).
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `h10-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const AR_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });

type Ctx = {
  admin: SupabaseClient;
  anon: SupabaseClient;
  tenant: string;
  other: string;
  slug: string;
  owner: SupabaseClient;
  cashier: SupabaseClient;
  stranger: SupabaseClient;
  userIds: string[];
  cashierId: string;
  store: string;
  shift: string;
  campera: string;
  orderToken: string;
};
const ctx = {} as Ctx;

type RpcRes = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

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

const token = () => `${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`;

function order(qty: number, extra: Record<string, unknown> = {}) {
  return {
    id: crypto.randomUUID(),
    token: token(),
    items: [{ product_id: ctx.campera, variant_id: null, qty, unit_price: 1 }],
    delivery_type: "retiro",
    customer_name: "Ana Pérez",
    customer_phone: "11 4444-3333",
    customer_email: "ana@test.local",
    ...extra,
  };
}

describe.skipIf(!enabled)("H10 · pedidos desde el catálogo público (anon + RLS + create_sale real)", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.slug = `cat-${STAMP}`;

    const t = await admin.from("tenants").insert({ name: `H10 ${STAMP}`, slug: ctx.slug, status: "active" }).select("id").single();
    if (t.error || !t.data) throw t.error ?? new Error("tenant");
    ctx.tenant = (t.data as { id: string }).id;
    const t2 = await admin.from("tenants").insert({ name: `H10 B ${STAMP}`, slug: `catb-${STAMP}`, status: "active" }).select("id").single();
    if (t2.error || !t2.data) throw t2.error ?? new Error("tenant b");
    ctx.other = (t2.data as { id: string }).id;

    const { error: addonErr } = await admin.from("subscription_addons").insert(
      ["catalogo_publico", "catalogo_pedidos", "pedidos_despacho", "reservas_stock"].map((key) => ({
        tenant_id: ctx.tenant,
        addon_key: key,
        status: "active",
        source: "granted",
      })),
    );
    if (addonErr) throw addonErr;

    const owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenant, "owner");
    const cashier = await makeUser(admin, `cajera-${STAMP}@test.local`, ctx.tenant, "cashier");
    const stranger = await makeUser(admin, `otro-${STAMP}@test.local`, ctx.other, "owner");
    Object.assign(ctx, { owner: owner.client, cashier: cashier.client, stranger: stranger.client, cashierId: cashier.id });
    ctx.userIds.push(owner.id, cashier.id, stranger.id);

    const st = await owner.client.from("stores").insert({ name: "Centro" } as never).select("id").single();
    if (st.error || !st.data) throw st.error ?? new Error("store");
    ctx.store = (st.data as unknown as { id: string }).id;

    const ps = await admin
      .from("pos_settings")
      .upsert({ tenant_id: ctx.tenant, allow_negative_stock: true, order_config: { catalog: { enabled: true } } } as never, {
        onConflict: "tenant_id",
      });
    if (ps.error) throw ps.error;

    const prod = await admin
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Campera ${STAMP}`, price: 100, cost: 50, stock: 10, track_stock: true })
      .select("id")
      .single();
    if (prod.error || !prod.data) throw prod.error ?? new Error("product");
    ctx.campera = (prod.data as { id: string }).id;

    const reg = await owner.client.from("cash_registers").insert({ store_id: ctx.store, name: "Caja 1" } as never).select("id").single();
    if (reg.error || !reg.data) throw reg.error ?? new Error("caja");
    const sh = await rpc(cashier.client, "open_cash_shift", { p_register_id: (reg.data as unknown as { id: string }).id, p_opening_amount: 0 });
    if (sh.error) throw new Error(sh.error.message);
    ctx.shift = sh.data as string;
  }, 180_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin || !ctx.tenant) return;
    for (const t of [ctx.tenant, ctx.other]) {
      await admin.from("dispatches" as never).delete().eq("tenant_id", t);
      await admin.from("stock_reservations" as never).update({ sale_order_id: null } as never).eq("tenant_id", t);
      await admin.from("sale_orders" as never).delete().eq("tenant_id", t);
      await admin.from("stock_reservations" as never).delete().eq("tenant_id", t);
      await admin.from("catalog_order_attempts" as never).delete().eq("tenant_id", t);
      await admin.from("notifications").delete().eq("target_tenant_id", t);
      await admin.from("system_emails").delete().eq("tenant_id", t);
      await admin.from("subscription_addons").delete().eq("tenant_id", t);
    }
    await admin.from("tenants").delete().in("id", [ctx.tenant, ctx.other]);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("criterio H10: el cliente pide como anon, la caja cobra, expedición entrega y el cliente lo sigue", async () => {
    const cat = await rpc(ctx.anon, "public_catalog", { p_slug: ctx.slug });
    expect(cat.error).toBeNull();
    expect((cat.data as { ordering: { enabled: boolean } | null }).ordering?.enabled).toBe(true);

    const o = order(3);
    const created = await rpc(ctx.anon, "public_catalog_order_create", { p_slug: ctx.slug, p_order: o });
    expect(created.error).toBeNull();
    const out = created.data as { ok: boolean; number: number; total: number; pickup_code: string };
    expect(out.ok).toBe(true);
    expect(Number(out.total)).toBe(300); // el precio del cliente (1) se ignora
    expect(out.pickup_code).toMatch(/^[0-9]{6}$/);

    // anon no lee tablas.
    const peek = await ctx.anon.from("sale_orders" as never).select("id");
    expect(peek.error ?? (peek.data as unknown[]).length === 0).toBeTruthy();

    // La cajera lo ve con su origen.
    const { data: row } = await ctx.cashier
      .from("sale_orders" as never)
      .select("id, status, source, customer_email, reservation_id, created_at")
      .eq("id", o.id)
      .single();
    const r = row as unknown as { status: string; source: string; customer_email: string; reservation_id: string; created_at: string };
    expect(r).toMatchObject({ status: "abierto", source: "catalogo_publico", customer_email: "ana@test.local" });
    expect(AR_DAY.format(new Date(r.created_at))).toBe(AR_DAY.format(new Date()));

    // Aviso en el centro de notificaciones y email encolado.
    const { data: notes } = await ctx.admin.from("notifications").select("type, title").eq("target_tenant_id", ctx.tenant);
    expect((notes ?? []).some((n) => (n as { type: string }).type === "pedidos")).toBe(true);
    const { data: mails } = await ctx.admin.from("system_emails").select("recipient, status").eq("tenant_id", ctx.tenant);
    expect((mails ?? []).some((m) => (m as { recipient: string }).recipient === "ana@test.local")).toBe(true);

    const taken = await rpc(ctx.cashier, "sale_order_take", { p_id: o.id });
    expect(taken.error).toBeNull();
    expect(JSON.stringify(taken.data)).not.toMatch(/public_token_hash|pickup_code_hash/);

    const paid = await rpc(ctx.cashier, "create_sale", {
      p_items: [{ product_id: ctx.campera, quantity: 3, unit_price: 100, discount: 0 }],
      p_payments: [{ method: "cash", amount: 300 }],
      p_extras: [{ kind: "reservation", id: r.reservation_id }],
      p_cash_shift_id: ctx.shift,
    });
    expect(paid.error).toBeNull();

    const st1 = await rpc(ctx.anon, "public_catalog_order_status", { p_token: o.token });
    const s1 = st1.data as { status: string; dispatch: { status: string } | null };
    expect(s1.status).toBe("cobrado");
    expect(s1.dispatch?.status).toBe("pendiente");

    const saleId = (paid.data as { sale_id: string }).sale_id;
    const { data: d } = await ctx.cashier.from("dispatches" as never).select("id").eq("sale_id", saleId).single();
    const dispId = (d as unknown as { id: string }).id;
    expect((await rpc(ctx.cashier, "dispatch_advance", { p_id: dispId, p_to: "listo" })).error).toBeNull();
    const ok = await rpc(ctx.cashier, "dispatch_deliver", { p_id: dispId, p_code: out.pickup_code, p_delivered_to: "Ana Pérez" });
    expect((ok.data as { ok: boolean }).ok).toBe(true);
    const st2 = await rpc(ctx.anon, "public_catalog_order_status", { p_token: o.token });
    expect((st2.data as { dispatch: { status: string } }).dispatch.status).toBe("entregado");
    ctx.orderToken = o.token;
  });

  // SEC-54 (ADR-257): el seguimiento responde sólo con el negocio activo y la
  // feature catalogo_pedidos; si no, igual que un token inexistente (null).
  it("SEC-54: seguimiento con negocio suspendido o sin catalogo_pedidos", async () => {
    const status = () => rpc(ctx.anon, "public_catalog_order_status", { p_token: ctx.orderToken });
    expect(ctx.orderToken).toBeTruthy();
    expect((await status()).data).not.toBeNull();

    await ctx.admin.from("tenants").update({ status: "suspended" }).eq("id", ctx.tenant);
    try {
      const s = await status();
      expect(s.error).toBeNull();
      expect(s.data).toBeNull();
    } finally {
      await ctx.admin.from("tenants").update({ status: "active" }).eq("id", ctx.tenant);
    }
    expect((await status()).data).not.toBeNull();

    // Flag explícito apagado: le gana al complemento (tenant_has_feature_for).
    let createdFlag: string | null = null;
    let { data: flag } = await ctx.admin.from("feature_flags").select("id").eq("key", "catalogo_pedidos").maybeSingle();
    if (!flag) {
      const ins = await ctx.admin.from("feature_flags").insert({ key: "catalogo_pedidos", default_enabled: false } as never).select("id").single();
      if (ins.error) throw ins.error;
      flag = ins.data as { id: string };
      createdFlag = flag.id as string;
    }
    const flagId = (flag as { id: string }).id;
    const off = await ctx.admin
      .from("tenant_feature_flags")
      .insert({ tenant_id: ctx.tenant, feature_flag_id: flagId, enabled: false } as never);
    expect(off.error).toBeNull();
    try {
      const s = await status();
      expect(s.error).toBeNull();
      expect(s.data).toBeNull();
    } finally {
      await ctx.admin.from("tenant_feature_flags").delete().eq("tenant_id", ctx.tenant).eq("feature_flag_id", flagId);
      if (createdFlag) await ctx.admin.from("feature_flags").delete().eq("id", createdFlag);
    }
    expect((await status()).data).not.toBeNull();
  });

  // SEC-51 (ADR-216): el tope por IP usa cf-connecting-ip (lo fija Cloudflare);
  // un x-forwarded-for falsificado adelante no cambia el bucket. Se llena el
  // bucket de una IP con 5 intentos sembrados (hash = sha256(ip:negocio)) y el
  // pedido de 50 unidades sólo puede fallar por rate_limited o por stock.
  it("SEC-51: x-forwarded-for falsificado no esquiva el tope por IP", async () => {
    const { createHash } = await import("node:crypto");
    const ip = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
    const ipHash = createHash("sha256").update(`${ip}:${ctx.tenant}`).digest("hex");
    const seed = await ctx.admin
      .from("catalog_order_attempts" as never)
      .insert(Array.from({ length: 5 }, () => ({ tenant_id: ctx.tenant, ip_hash: ipHash })) as never);
    expect(seed.error).toBeNull();
    const as = (headers: Record<string, string>) =>
      createClient(URL_!, ANON!, { auth: { persistSession: false }, global: { headers } });
    const place = (c: SupabaseClient) =>
      rpc(c, "public_catalog_order_create", { p_slug: ctx.slug, p_order: order(50) });

    for (const spoof of ["1.2.3.4", "10.0.0.1, 8.8.8.8", `${ip}x`]) {
      const r = await place(as({ "cf-connecting-ip": ip, "x-forwarded-for": `${spoof}, ${ip}` }));
      expect(r.error?.message, spoof).toMatch(/rate_limited/);
    }
    // Otra IP real: pasa el tope (y frena en el stock).
    const other = await place(as({ "cf-connecting-ip": "198.51.100.251", "x-forwarded-for": ip }));
    expect(other.error?.message).toMatch(/insufficient_available_stock/);
    // Sin cf-connecting-ip, el x-forwarded-for no se usa: sin tope por IP.
    const noCf = await place(as({ "x-forwarded-for": ip }));
    expect(noCf.error?.message).toMatch(/insufficient_available_stock/);
  });

  // SEC-52 (ADR-256): el email de confirmación tiene tope por destinatario
  // (3 por negocio cada 24 h, sin el +etiqueta) y por negocio (20 por hora).
  // Pasado el tope el pedido se crea igual y el motivo queda en
  // sale_orders.confirmation_email; otro negocio no se ve afectado.
  it("SEC-52: tope de emails de confirmación por destinatario y por negocio", async () => {
    const prod = await ctx.admin
      .from("products")
      .insert({ tenant_id: ctx.tenant, name: `Medias ${STAMP}`, price: 10, cost: 5, stock: 1000, track_stock: true })
      .select("id")
      .single();
    if (prod.error || !prod.data) throw prod.error ?? new Error("product");
    const medias = (prod.data as { id: string }).id;
    const place = async (slug: string, productId: string, email: string) => {
      const o = { ...order(1, { customer_email: email }), items: [{ product_id: productId, variant_id: null, qty: 1 }] };
      const r = await rpc(ctx.anon, "public_catalog_order_create", { p_slug: slug, p_order: o });
      expect(r.error, email).toBeNull();
      expect((r.data as { number: number | null }).number, email).not.toBeNull();
      return o.id;
    };
    const status = async (id: string) => {
      const { data, error } = await ctx.admin.from("sale_orders" as never).select("confirmation_email").eq("id", id).single();
      expect(error).toBeNull();
      return (data as unknown as { confirmation_email: string | null }).confirmation_email;
    };
    const mailsTo = async (tenant: string, recipient: string) => {
      const { data } = await ctx.admin.from("system_emails").select("id").eq("tenant_id", tenant).eq("recipient", recipient);
      return (data ?? []).length;
    };

    // Destinatario: 3 entran (con +etiqueta cuentan como la misma dirección), el 4to no.
    const victim = `victima-${STAMP}`;
    const ids: string[] = [];
    for (const e of [`${victim}@test.local`, `${victim}+a@test.local`, `${victim}+b@test.local`, `${victim}+c@test.local`]) {
      ids.push(await place(ctx.slug, medias, e));
    }
    expect(await Promise.all(ids.map(status))).toEqual(["queued", "queued", "queued", "skipped_recipient_cap"]);
    expect(await mailsTo(ctx.tenant, `${victim}+c@test.local`)).toBe(0);
    expect(await mailsTo(ctx.tenant, `${victim}+b@test.local`)).toBe(1);

    // Otro negocio con catálogo: la misma dirección recibe su confirmación.
    const otherSlug = `catb-${STAMP}`;
    const { error: aErr } = await ctx.admin.from("subscription_addons").insert(
      ["catalogo_publico", "catalogo_pedidos", "pedidos_despacho", "reservas_stock"].map((key) => ({
        tenant_id: ctx.other,
        addon_key: key,
        status: "active",
        source: "granted",
      })),
    );
    if (aErr) throw aErr;
    const st = await ctx.stranger.from("stores").insert({ name: "Otro" } as never).select("id").single();
    if (st.error) throw st.error;
    const ps = await ctx.admin
      .from("pos_settings")
      .upsert({ tenant_id: ctx.other, allow_negative_stock: true, order_config: { catalog: { enabled: true } } } as never, {
        onConflict: "tenant_id",
      });
    if (ps.error) throw ps.error;
    const p2 = await ctx.admin
      .from("products")
      .insert({ tenant_id: ctx.other, name: `Gorro ${STAMP}`, price: 10, cost: 5, stock: 100, track_stock: true })
      .select("id")
      .single();
    if (p2.error || !p2.data) throw p2.error ?? new Error("product b");
    const otherId = await place(otherSlug, (p2.data as { id: string }).id, `${victim}+c@test.local`);
    expect(await status(otherId)).toBe("queued");
    expect(await mailsTo(ctx.other, `${victim}+c@test.local`)).toBe(1);

    // Negocio: hasta 20 confirmaciones por hora; después el pedido sigue sin email.
    const { count } = await ctx.admin
      .from("sale_orders" as never)
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenant)
      .eq("confirmation_email", "queued");
    const queued = count ?? 0;
    expect(queued).toBeLessThan(20);
    for (let i = queued; i < 20; i++) {
      expect(await status(await place(ctx.slug, medias, `cliente${i}-${STAMP}@test.local`))).toBe("queued");
    }
    const late = await place(ctx.slug, medias, `tarde-${STAMP}@test.local`);
    expect(await status(late)).toBe("skipped_business_cap");
    expect(await mailsTo(ctx.tenant, `tarde-${STAMP}@test.local`)).toBe(0);
  }, 120_000);

  it("seguridad: stock del servidor, aislamiento, honeypot y feature", async () => {
    const over = await rpc(ctx.anon, "public_catalog_order_create", { p_slug: ctx.slug, p_order: order(50) });
    expect(over.error?.message).toMatch(/insufficient_available_stock/);

    const hp = await rpc(ctx.anon, "public_catalog_order_create", { p_slug: ctx.slug, p_order: order(1, { website: "spam" }) });
    expect((hp.data as { ok: boolean; number: number | null }).number).toBeNull();

    const foreign = await ctx.stranger.from("sale_orders" as never).select("id").eq("tenant_id", ctx.tenant);
    expect(foreign.data ?? []).toHaveLength(0);

    const peek = await ctx.cashier.from("catalog_order_attempts" as never).select("id");
    expect(peek.error ?? (peek.data as unknown[]).length === 0).toBeTruthy();

    await ctx.admin.from("subscription_addons").delete().eq("tenant_id", ctx.tenant).eq("addon_key", "catalogo_pedidos");
    const off = await rpc(ctx.anon, "public_catalog_order_create", { p_slug: ctx.slug, p_order: order(1) });
    expect(off.error?.message).toMatch(/catalog_orders_unavailable/);
  });
});
