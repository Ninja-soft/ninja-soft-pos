// @vitest-environment node
// =============================================================================
// ADR-122: presupuestos, tipos de servicio e imágenes con IA.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos. No llama a
// Gemini (la Edge no se invoca acá).
//
//   · quotes / quote_items: lectura por negocio, sin escritura directa; el
//     cajero emite por quote_save; solo lectura no; sin `presupuestos` en el
//     plan, la base lo rechaza.
//   · Numeración concurrente-segura (dos altas en paralelo, números distintos).
//   · Link público: anon ve y responde con el token, nunca la tabla.
//   · Conversión: create_sale normal + quote_link_sale.
//   · service_types: semilla, RLS y el tipo llega a sale_items.
//   · ai_image_settings sin el complemento: rechazado; ai_image_generations
//     sin escritura del cliente.
// audit_logs es inmutable (ADR-083): el cleanup no la toca.
// =============================================================================
import { createHash, randomBytes } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `qte-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type Ctx = {
  admin: SupabaseClient;
  anon: SupabaseClient;
  tenantA: string;
  tenantB: string;
  ownerA: SupabaseClient;
  cashierA: SupabaseClient;
  viewerA: SupabaseClient;
  ownerB: SupabaseClient;
  userIds: string[];
  shift: string;
  service: string;
  quoteId: string;
  quoteId2: string;
  token: string;
  createdFlag?: string;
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

// La feature por negocio con un flag explícito (no depende del plan que el
// alta le asigne al negocio de prueba): A la tiene, B no.
async function setFeature(admin: SupabaseClient, tenantId: string, key: string, enabled: boolean): Promise<string | null> {
  let created: string | null = null;
  let { data: flag } = await admin.from("feature_flags").select("id").eq("key", key).maybeSingle();
  if (!flag) {
    const ins = await admin.from("feature_flags").insert({ key, default_enabled: false } as never).select("id").single();
    if (ins.error) throw ins.error;
    flag = ins.data as { id: string };
    created = flag.id as string;
  }
  const { error } = await admin
    .from("tenant_feature_flags")
    .insert({ tenant_id: tenantId, feature_flag_id: (flag as { id: string }).id, enabled } as never);
  if (error) throw error;
  return created;
}

describe.skipIf(!enabled)("ADR-122 · presupuestos", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const { data: tenants, error } = await admin
      .from("tenants")
      .insert([
        { name: `QTE A ${STAMP}`, slug: `qtea-${STAMP}`, status: "active", industry: "servicios" },
        { name: `QTE B ${STAMP}`, slug: `qteb-${STAMP}`, status: "active" },
      ])
      .select("id");
    if (error || !tenants) throw error ?? new Error("tenants");
    ctx.tenantA = tenants[0]!.id;
    ctx.tenantB = tenants[1]!.id;
    const created = await setFeature(admin, ctx.tenantA, "presupuestos", true);
    if (created) ctx.createdFlag = created;
    await setFeature(admin, ctx.tenantB, "presupuestos", false);

    const ownerA = await makeUser(admin, `qte-owner-a-${STAMP}@test.local`, ctx.tenantA, "owner");
    const cashierA = await makeUser(admin, `qte-cashier-a-${STAMP}@test.local`, ctx.tenantA, "cashier");
    const viewerA = await makeUser(admin, `qte-viewer-a-${STAMP}@test.local`, ctx.tenantA, "viewer");
    const ownerB = await makeUser(admin, `qte-owner-b-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.ownerA = ownerA.client;
    ctx.cashierA = cashierA.client;
    ctx.viewerA = viewerA.client;
    ctx.ownerB = ownerB.client;
    ctx.userIds.push(ownerA.id, cashierA.id, viewerA.id, ownerB.id);

    const st = await ownerA.client.from("stores").insert({ name: "Laboratorio" } as never).select("id").single();
    const reg = await ownerA.client
      .from("cash_registers")
      .insert({ store_id: (st.data as unknown as { id: string }).id, name: "Caja 1" } as never)
      .select("id")
      .single();
    const sh = await rpc(cashierA.client, "open_cash_shift", {
      p_register_id: (reg.data as unknown as { id: string }).id,
      p_opening_amount: 0,
    });
    if (sh.error) throw new Error(sh.error.message);
    ctx.shift = sh.data as string;
  }, 150_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      await admin.from("tenant_feature_flags").delete().eq("tenant_id", t);
      await admin.from("tenants").delete().eq("id", t);
    }
    if (ctx.createdFlag) await admin.from("feature_flags").delete().eq("id", ctx.createdFlag);
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("tipos de servicio: semilla, RLS y escritura sólo del dueño", async () => {
    const seed = await rpc(ctx.ownerA, "ensure_service_types");
    expect(seed.error).toBeNull();
    expect(seed.data).toBe(7);
    const listA = await ctx.ownerA.from("service_types" as never).select("id, name");
    expect((listA.data as unknown[]).length).toBe(7);
    const listB = await ctx.ownerB.from("service_types" as never).select("id");
    expect((listB.data as unknown[]).length).toBe(0);
    const byCashier = await ctx.cashierA.from("service_types" as never).insert({ tenant_id: ctx.tenantA, name: "Cajero" } as never);
    expect(byCashier.error).not.toBeNull();

    const informe = (listA.data as unknown as { id: string; name: string }[]).find((t) => t.name === "Informe")!;
    const p = await ctx.ownerA
      .from("products")
      .insert({ name: `Informe técnico ${STAMP}`, price: 20000, is_service: true, unit: "informe", service_type_id: informe.id } as never)
      .select("id")
      .single();
    expect(p.error).toBeNull();
    ctx.service = (p.data as unknown as { id: string }).id;
  });

  it("el cajero emite, la base recalcula y numera; solo lectura y otro negocio no", async () => {
    const items = [
      { product_id: ctx.service, quantity: 2, line_note: "Planta Rosario" },
      { name: "Viático", quantity: 1, unit_price: 5000 },
    ];
    const [r1, r2] = await Promise.all([
      rpc(ctx.cashierA, "quote_save", { p_quote: { validity_days: 10, discount_total: 1000, customer_name: "Cliente SA" }, p_items: items }),
      rpc(ctx.cashierA, "quote_save", { p_quote: {}, p_items: [{ name: "Otro", quantity: 1, unit_price: 1 }] }),
    ]);
    expect(r1.error).toBeNull();
    expect(r2.error).toBeNull();
    const a = r1.data as { id: string; number: number; total: number };
    const b = r2.data as { number: number };
    expect(new Set([a.number, b.number]).size).toBe(2);
    expect(Number(a.total)).toBe(20000 * 2 + 5000 - 1000);
    ctx.quoteId = a.id;
    ctx.quoteId2 = (r2.data as { id: string }).id;

    const qi = await ctx.ownerA.from("quote_items" as never).select("service_type_name, unit_label, line_note").eq("quote_id", a.id).order("sort");
    expect((qi.data as unknown as Record<string, unknown>[])[0]).toMatchObject({ service_type_name: "Informe", unit_label: "informe", line_note: "Planta Rosario" });

    const direct = await ctx.ownerA.from("quotes" as never).update({ total: 1 } as never).eq("id", a.id).select("id");
    expect((direct.data as unknown[] | null)?.length ?? 0).toBe(0);
    const viewer = await rpc(ctx.viewerA, "quote_save", { p_quote: {}, p_items: [{ name: "x", quantity: 1, unit_price: 1 }] });
    expect(viewer.error?.message).toMatch(/forbidden_read_only/);
    const planB = await rpc(ctx.ownerB, "quote_save", { p_quote: {}, p_items: [{ name: "x", quantity: 1, unit_price: 1 }] });
    expect(planB.error?.message).toMatch(/feature_not_in_plan/);
    const seenB = await ctx.ownerB.from("quotes" as never).select("id");
    expect((seenB.data as unknown[]).length).toBe(0);
  });

  it("link público: anon ve y acepta con el token, nunca la tabla", async () => {
    const sh = await rpc(ctx.ownerA, "quote_share", { p_id: ctx.quoteId });
    expect(sh.error).toBeNull();
    ctx.token = (sh.data as { token: string }).token;
    const pub = await rpc(ctx.anon, "quote_public_get", { p_token: ctx.token });
    expect(pub.error).toBeNull();
    expect((pub.data as { status: string; items: unknown[] }).status).toBe("sent");
    expect(JSON.stringify(pub.data)).not.toContain(ctx.tenantA);
    const table = await ctx.anon.from("quotes" as never).select("id");
    expect((table.data as unknown[] | null)?.length ?? 0).toBe(0);
    const acc = await rpc(ctx.anon, "quote_public_respond", { p_token: ctx.token, p_accept: true, p_name: "María Pérez" });
    expect(acc.error).toBeNull();
    const again = await rpc(ctx.anon, "quote_public_respond", { p_token: ctx.token, p_accept: false, p_name: "x" });
    expect(again.error?.message).toMatch(/quote_already_answered/);
  });

  // SEC-34 (ADR-205): 5 respuestas por minuto por token. Los intentos fallidos
  // también suman (la RPC devuelve el error sin revertir el contador) y el 6.º,
  // aunque sea válido, da rate_limited sin responder el presupuesto.
  it("link público: el 6.º quote_public_respond seguido con el mismo token da rate_limited", async () => {
    const sh = await rpc(ctx.ownerA, "quote_share", { p_id: ctx.quoteId2 });
    expect(sh.error).toBeNull();
    const token = (sh.data as { token: string }).token;
    // Ventana fija de 1 minuto: no arrancar la ráfaga pegada al cambio de minuto.
    const ms = Date.now() % 60_000;
    if (ms > 50_000) await new Promise((r) => setTimeout(r, 60_000 - ms + 500));
    for (let i = 0; i < 5; i++) {
      const r = await rpc(ctx.anon, "quote_public_respond", { p_token: token, p_accept: true, p_name: "" });
      expect(r.error?.message, `intento ${i + 1}`).toMatch(/quote_name_required/);
    }
    const sixth = await rpc(ctx.anon, "quote_public_respond", { p_token: token, p_accept: true, p_name: "María Pérez" });
    expect(sixth.error?.message).toMatch(/rate_limited/);
    const q = await ctx.admin.from("quotes" as never).select("status").eq("id", ctx.quoteId2).single();
    expect((q.data as unknown as { status: string }).status).toBe("sent");
    // La lectura sigue andando (otro bucket) y la tabla de ventanas y el helper no se ven desde anon.
    const pub = await rpc(ctx.anon, "quote_public_get", { p_token: token });
    expect(pub.error).toBeNull();
    const win = await ctx.anon.from("public_rate_windows" as never).select("bucket");
    expect(win.error).not.toBeNull();
    const helper = await rpc(ctx.anon, "_public_rate_hit", { p_bucket: "x", p_key: "y", p_limit: 1, p_window: "1 minute" });
    expect(helper.error).not.toBeNull();
  }, 90_000);

  // SEC-54 / SEC-55 (ADR-258): el link responde sólo con el negocio activo, la
  // feature en el plan y el link vigente; si no, igual que un token inexistente.
  // Sólo se responde un presupuesto enviado.
  it("SEC-54/55: negocio suspendido, feature apagada, link vencido y borrador", async () => {
    const mk = async () => {
      const r = await rpc(ctx.cashierA, "quote_save", {
        p_quote: { validity_days: 10, customer_name: "Cliente SEC-54" },
        p_items: [{ name: "Servicio", quantity: 1, unit_price: 1000 }],
      });
      expect(r.error).toBeNull();
      const id = (r.data as { id: string }).id;
      const sh = await rpc(ctx.ownerA, "quote_share", { p_id: id });
      expect(sh.error).toBeNull();
      return { id, token: (sh.data as { token: string }).token };
    };
    const get = (token: string) => rpc(ctx.anon, "quote_public_get", { p_token: token });
    const respond = (token: string) =>
      rpc(ctx.anon, "quote_public_respond", { p_token: token, p_accept: true, p_name: "María Pérez" });

    // Enviado y en regla: se ve.
    const ok = await mk();
    const seen = await get(ok.token);
    expect(seen.error).toBeNull();
    expect((seen.data as { status: string }).status).toBe("sent");

    // Negocio suspendido: lectura null y respuesta genérica.
    await ctx.admin.from("tenants").update({ status: "suspended" }).eq("id", ctx.tenantA);
    try {
      const g = await get(ok.token);
      expect(g.error).toBeNull();
      expect(g.data).toBeNull();
      expect((await respond(ok.token)).error?.message).toMatch(/^quote_not_found$/);
    } finally {
      await ctx.admin.from("tenants").update({ status: "active" }).eq("id", ctx.tenantA);
    }

    // Feature apagada: lo mismo.
    const { data: flag } = await ctx.admin.from("feature_flags").select("id").eq("key", "presupuestos").single();
    const flagId = (flag as { id: string }).id;
    await ctx.admin.from("tenant_feature_flags").update({ enabled: false } as never).eq("tenant_id", ctx.tenantA).eq("feature_flag_id", flagId);
    try {
      expect((await get(ok.token)).data).toBeNull();
      expect((await respond(ok.token)).error?.message).toMatch(/^quote_not_found$/);
    } finally {
      await ctx.admin.from("tenant_feature_flags").update({ enabled: true } as never).eq("tenant_id", ctx.tenantA).eq("feature_flag_id", flagId);
    }
    expect((await get(ok.token)).data).not.toBeNull();

    // Vencido hace más de 30 días: el link ya no abre.
    const old = await mk();
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const upd = await ctx.admin
      .from("quotes" as never)
      .update({ issue_date: day(-60), valid_until: day(-40) } as never)
      .eq("id", old.id);
    expect(upd.error).toBeNull();
    expect((await get(old.token)).data).toBeNull();
    expect((await respond(old.token)).error?.message).toMatch(/^quote_not_found$/);
    // Vencido hace menos de 30 días: se ve como vencido y no se responde.
    await ctx.admin.from("quotes" as never).update({ valid_until: day(-5) } as never).eq("id", old.id);
    expect((await get(old.token)).data).toMatchObject({ status: "expired" });
    expect((await respond(old.token)).error?.message).toMatch(/quote_expired/);

    // Borrador con token (p. ej. editado después de enviarlo): se ve, no se responde.
    const draft = await mk();
    await ctx.admin.from("quotes" as never).update({ status: "draft" } as never).eq("id", draft.id);
    expect((await get(draft.token)).data).toMatchObject({ status: "draft" });
    expect((await respond(draft.token)).error?.message).toMatch(/^quote_not_found$/);
    const still = await ctx.admin.from("quotes" as never).select("status").eq("id", draft.id).single();
    expect((still.data as unknown as { status: string }).status).toBe("draft");

    // El enviado en regla se sigue respondiendo.
    const acc = await respond(ok.token);
    expect(acc.error).toBeNull();
    expect((acc.data as { status: string }).status).toBe("accepted");
  }, 90_000);

  // SEC-53 (ADR-260): la base guarda sólo sha256(token) en quote_public_links;
  // el token en claro existe sólo en la respuesta de quote_share. Cada envío
  // emite un link nuevo y los anteriores siguen andando. Los tokens viejos en
  // claro (anteriores a SEC-53) abren después del backfill.
  it("SEC-53: token del link guardado como hash, links múltiples y tokens viejos", async () => {
    const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");
    const get = (token: string) => rpc(ctx.anon, "quote_public_get", { p_token: token });
    const mk = async () => {
      const r = await rpc(ctx.cashierA, "quote_save", {
        p_quote: { validity_days: 10, customer_name: "Cliente SEC-53" },
        p_items: [{ name: "Servicio", quantity: 1, unit_price: 1000 }],
      });
      expect(r.error).toBeNull();
      return (r.data as { id: string }).id;
    };
    const share = async (id: string) => {
      const sh = await rpc(ctx.ownerA, "quote_share", { p_id: id });
      expect(sh.error).toBeNull();
      return (sh.data as { token: string }).token;
    };
    const links = async (id: string) => {
      const { data, error } = await ctx.admin
        .from("quote_public_links" as never)
        .select("public_token_hash, revoked_at")
        .eq("quote_id", id);
      expect(error).toBeNull();
      return data as unknown as { public_token_hash: string; revoked_at: string | null }[];
    };

    // Presupuesto nuevo: el token abre y no queda guardado en claro.
    const id = await mk();
    const t1 = await share(id);
    expect(t1).toMatch(/^[0-9a-f]{64}$/);
    const row = await ctx.admin.from("quotes" as never).select("public_token").eq("id", id).single();
    expect((row.data as unknown as { public_token: string | null }).public_token).toBeNull();
    const l1 = await links(id);
    expect(l1.map((l) => l.public_token_hash)).toEqual([sha(t1)]);
    expect(JSON.stringify(l1)).not.toContain(t1);
    expect((await get(t1)).data).toMatchObject({ status: "sent" });

    // Volver a compartir: token nuevo y el anterior sigue abriendo.
    const t2 = await share(id);
    expect(t2).not.toBe(t1);
    expect((await get(t1)).data).not.toBeNull();
    expect((await get(t2)).data).not.toBeNull();
    expect((await links(id)).filter((l) => !l.revoked_at)).toHaveLength(2);

    // Token equivocado: igual que inexistente.
    const wrong = randomBytes(32).toString("hex");
    const g = await get(wrong);
    expect(g.error).toBeNull();
    expect(g.data).toBeNull();
    const resp = await rpc(ctx.anon, "quote_public_respond", { p_token: wrong, p_accept: true, p_name: "María Pérez" });
    expect(resp.error?.message).toMatch(/^quote_not_found$/);

    // La tabla de hashes no se ve por el Data API (ni el negocio ni anon).
    for (const c of [ctx.ownerA, ctx.anon]) {
      const seen = await c.from("quote_public_links" as never).select("public_token_hash");
      expect(seen.error).not.toBeNull();
    }
    // Ni el backfill ni el helper se ejecutan desde el cliente.
    expect((await rpc(ctx.ownerA, "quote_public_links_backfill")).error).not.toBeNull();
    expect((await rpc(ctx.ownerA, "_quote_link_issue", { p_tenant: ctx.tenantA, p_quote: id, p_legacy: null })).error).not.toBeNull();

    // Token viejo en claro (anterior a SEC-53): sin hash no abre; con el
    // backfill abre, y quote_share devuelve ese mismo link.
    const legacyId = await mk();
    await share(legacyId);
    const legacy = randomBytes(32).toString("hex");
    const upd = await ctx.admin.from("quotes" as never).update({ public_token: legacy } as never).eq("id", legacyId);
    expect(upd.error).toBeNull();
    expect((await get(legacy)).data).toBeNull();
    const bf = await rpc(ctx.admin, "quote_public_links_backfill");
    expect(bf.error).toBeNull();
    expect(bf.data as number).toBeGreaterThanOrEqual(1);
    expect((await get(legacy)).data).toMatchObject({ status: "sent" });
    expect(await share(legacyId)).toBe(legacy);
    // Idempotente.
    expect((await rpc(ctx.admin, "quote_public_links_backfill")).error).toBeNull();
    expect((await links(legacyId)).filter((l) => l.public_token_hash === sha(legacy))).toHaveLength(1);
    // Responder con el token viejo también anda.
    const acc = await rpc(ctx.anon, "quote_public_respond", { p_token: legacy, p_accept: true, p_name: "María Pérez" });
    expect(acc.error).toBeNull();
  }, 90_000);

  it("conversión: la venta normal + quote_link_sale; el tipo llega al renglón vendido", async () => {
    const sale = await rpc(ctx.cashierA, "create_sale", {
      p_items: [{ product_id: ctx.service, quantity: 2, unit_price: 20000, discount: 0 }],
      p_payments: [{ method: "cash", amount: 40000 }],
      p_cash_shift_id: ctx.shift,
    });
    expect(sale.error).toBeNull();
    const saleId = (sale.data as { sale_id: string }).sale_id;
    const items = await ctx.admin.from("sale_items").select("service_type_name").eq("sale_id", saleId);
    expect((items.data as unknown as { service_type_name: string }[])[0]!.service_type_name).toBe("Informe");
    const lk = await rpc(ctx.cashierA, "quote_link_sale", { p_id: ctx.quoteId, p_sale_id: saleId });
    expect(lk.error).toBeNull();
    const q = await ctx.ownerA.from("quotes" as never).select("status, converted_sale_id").eq("id", ctx.quoteId).single();
    expect(q.data).toEqual({ status: "converted", converted_sale_id: saleId });
    const edit = await rpc(ctx.ownerA, "quote_save", { p_quote: { id: ctx.quoteId }, p_items: [{ name: "x", quantity: 1, unit_price: 1 }] });
    expect(edit.error?.message).toMatch(/quote_locked/);
  });

  // ADR-123: sin vencimiento, varios emails, emisor y envío por email.
  it("v2: sin vencimiento nunca vence; emails del cliente y emisor guardados", async () => {
    const r = await rpc(ctx.cashierA, "quote_save", {
      p_quote: { no_expiry: true, customer_name: "Ref SA", customer_emails: ["A@x.com", "a@x.com", "b@y.com"] },
      p_items: [{ name: "Ref", quantity: 1, unit_price: 100 }],
    });
    expect(r.error).toBeNull();
    const id = (r.data as { id: string }).id;
    const row = await ctx.ownerA
      .from("quotes" as never)
      .select("valid_until, customer_emails, customer_email, created_by_name")
      .eq("id", id)
      .single();
    expect(row.data).toMatchObject({ valid_until: null, customer_emails: ["a@x.com", "b@y.com"], customer_email: "a@x.com" });
    expect((row.data as unknown as { created_by_name: string | null }).created_by_name).toBeTruthy();
    const eff = await rpc(ctx.ownerA, "quote_effective_status", { p_status: "sent", p_valid_until: null });
    expect(eff.data).toBe("sent");
    const rep = await rpc(ctx.ownerA, "quote_issuer_report", { p_from: "2000-01-01T00:00:00Z", p_to: "2100-01-01T00:00:00Z" });
    expect(rep.error).toBeNull();
    expect((rep.data as { count: number }[]).reduce((a, x) => a + x.count, 0)).toBeGreaterThanOrEqual(3);
    const repB = await rpc(ctx.ownerB, "quote_issuer_report", { p_from: "2000-01-01T00:00:00Z", p_to: "2100-01-01T00:00:00Z" });
    expect(repB.error?.message).toMatch(/feature_not_in_plan/);
  });

  it("v2: envío por email registrado; el cliente no escribe ni cierra envíos", async () => {
    const r = await rpc(ctx.cashierA, "quote_save", {
      p_quote: { no_expiry: true, customer_name: "Mail SA" },
      p_items: [{ name: "Mail", quantity: 1, unit_price: 100 }],
    });
    const id = (r.data as { id: string }).id;
    const bad = await rpc(ctx.cashierA, "quote_email_prepare", { p_id: id, p_to: ["no-es-email"], p_subject: "x" });
    expect(bad.error?.message).toMatch(/quote_email_invalid/);
    const viewer = await rpc(ctx.viewerA, "quote_email_prepare", { p_id: id, p_to: ["a@x.com"], p_subject: "x" });
    expect(viewer.error?.message).toMatch(/forbidden_read_only/);
    const prep = await rpc(ctx.cashierA, "quote_email_prepare", { p_id: id, p_to: ["a@x.com"], p_subject: "Presupuesto" });
    expect(prep.error).toBeNull();
    const batch = (prep.data as { batch_id: string }).batch_id;
    const fin = await rpc(ctx.cashierA, "quote_email_finish", { p_batch: batch, p_results: [{ recipient: "a@x.com", ok: true }], p_provider: "platform" });
    expect(fin.error).not.toBeNull();
    const direct = await ctx.ownerA.from("quote_emails" as never).insert({ tenant_id: ctx.tenantA, quote_id: id } as never);
    expect(direct.error).not.toBeNull();
    const ok = await rpc(ctx.admin, "quote_email_finish", { p_batch: batch, p_results: [{ recipient: "a@x.com", ok: true }], p_provider: "platform" });
    expect(ok.error).toBeNull();
    const log = await ctx.ownerA.from("quote_emails" as never).select("status").eq("quote_id", id);
    expect(log.data).toEqual([{ status: "sent" }]);
    const seenB = await ctx.ownerB.from("quote_emails" as never).select("id");
    expect((seenB.data as unknown[]).length).toBe(0);
    const q = await ctx.ownerA.from("quotes" as never).select("status").eq("id", id).single();
    expect(q.data).toEqual({ status: "sent" });
  });

  it("imágenes con IA: sin el complemento no se configura y el cliente no escribe generaciones", async () => {
    const s = await ctx.ownerA.from("ai_image_settings" as never).insert({ tenant_id: ctx.tenantA, auto_cover: true } as never);
    expect(s.error?.message).toMatch(/addon_required/);
    const g = await ctx.ownerA.from("ai_image_generations" as never).insert({ tenant_id: ctx.tenantA, style: "photo", prompt: "x" } as never);
    expect(g.error).not.toBeNull();
    const reserve = await rpc(ctx.ownerA, "_ai_image_reserve", {
      p_tenant: ctx.tenantA,
      p_user: null,
      p_product: ctx.service,
      p_style: "photo",
      p_prompt: "x",
      p_model: "m",
    });
    expect(reserve.error).not.toBeNull();
    const usage = await rpc(ctx.ownerA, "ai_image_usage_today");
    expect(usage.data).toMatchObject({ used: 0, allowed: false });
  });
});
