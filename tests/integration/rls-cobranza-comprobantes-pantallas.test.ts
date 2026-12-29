// @vitest-environment node
// =============================================================================
// FIS-050 (ADR-251): lecturas, reintento y PDF de los comprobantes de plataforma
// (migración 20270207180000_fis050_platform_documents_screens).
//   · internal_platform_documents / internal_platform_issuer_checklist: sólo
//     staff de Cobranzas, admin o super_admin con el header interno.
//   · internal_platform_doc_retry: rechazado o requiere acción → pendiente,
//     con motivo, evento y auditoría; cualquier otro estado → not_retryable.
//   · my_platform_documents: el dueño o la encargada ven sólo sus aprobados de
//     producción; el cajero, forbidden.
//   · Bucket platform-documents: el dueño firma la URL sólo del PDF de un
//     aprobado suyo; otro negocio y el staff sin header, no.
// NUNCA apuntar estas variables a producción: crea datos.
// =============================================================================
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const apiEnabled = Boolean(URL_ && ANON && SERVICE);
const STAMP = `fis050-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PV = 8000 + Math.floor(Math.random() * 900);
const BUCKET = "platform-documents";

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

const ctx = {} as {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  docA: string;
  rejectedA: string;
  docB: string;
  pathA: string;
  pathRejected: string;
  pathB: string;
  userIds: string[];
  ownerA: SupabaseClient;
  cashierA: SupabaseClient;
  ownerB: SupabaseClient;
  support: SupabaseClient;
  cobranzas: SupabaseClient;
  cobranzasPlain: SupabaseClient;
};

async function signIn(email: string, internalScope: boolean): Promise<SupabaseClient> {
  const client = createClient(URL_!, ANON!, {
    auth: { persistSession: false },
    ...(internalScope ? { global: { headers: { "x-ninja-scope": "internal" } } } : {}),
  });
  const { error } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (error) throw error;
  return client;
}

async function makeUser(email: string, appMeta: Record<string, unknown>, membership?: { tenantId: string; role: string }) {
  const { data, error } = await ctx.admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true, app_metadata: appMeta });
  if (error) throw error;
  const id = data.user!.id;
  await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const level = appMeta.internal_level as string | undefined;
  if (level) await ctx.admin.from("users").update({ internal_level: level }).eq("id", id);
  if (membership) {
    await ctx.admin.from("tenant_users").insert({ tenant_id: membership.tenantId, user_id: id, role: membership.role, status: "active" });
  }
  ctx.userIds.push(id);
  return id;
}

async function makeCharge(tenant: string, key: string): Promise<string> {
  const { data, error } = await rpc(ctx.admin, "platform_create_charge", {
    p_tenant: tenant,
    p_sub: null,
    p_kind: "one_off",
    p_description: "Cuota de prueba",
    p_start: null,
    p_end: null,
    p_due: new Date().toISOString().slice(0, 10),
    p_lines: [{ source: "manual", description: "Cuota de prueba", amount_cents: 500000 }],
    p_key: key,
    p_actor: null,
    p_source: "staff",
    p_reason: "Cargo de prueba",
  });
  if (error) throw new Error(error.message);
  return data as string;
}

let nro = Math.floor(Math.random() * 1_000_000) + 1;
async function insertDoc(tenant: string, charge: string, key: string, status: "approved" | "rejected"): Promise<string> {
  const base = { tenant_id: tenant, kind: "invoice", charge_id: charge, total_cents: 500000, net_cents: 413223, iva_cents: 86777, letter: "B", cbte_tipo: 6, environment: "produccion", pto_vta: PV, idempotency_key: key };
  const row =
    status === "approved"
      ? { ...base, cbte_nro: nro++, issue_date: new Date().toISOString().slice(0, 10), cae: "75123456789012", status }
      : { ...base, status, attempts: 3, last_error_code: "10016", last_error: "Rechazado por ARCA" };
  const { data, error } = await ctx.admin.from("platform_documents" as never).insert(row as never).select("id").single();
  if (error) throw new Error(error.message);
  return (data as { id: string }).id;
}

async function attachPdf(tenant: string, doc: string): Promise<string> {
  const path = `${tenant}/${doc}.pdf`;
  const { error } = await ctx.admin.storage
    .from(BUCKET)
    .upload(path, new Blob(["%PDF-1.4\n%prueba\n"], { type: "application/pdf" }), { contentType: "application/pdf", upsert: true });
  if (error) throw new Error(error.message);
  const { error: uErr } = await ctx.admin.from("platform_documents" as never).update({ pdf_path: path } as never).eq("id", doc);
  if (uErr) throw new Error(uErr.message);
  return path;
}

const sign = (c: SupabaseClient, path: string) => c.storage.from(BUCKET).createSignedUrl(path, 600);

describe.skipIf(!apiEnabled)("FIS-050 · pantallas de comprobantes de plataforma", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const mk = async (suffix: string) => {
      const { data, error } = await ctx.admin
        .from("tenants")
        .insert({ name: `Pantallas ${suffix} ${STAMP}`, slug: `${STAMP}-${suffix}`, status: "active", industry: "kiosco" })
        .select("id")
        .single();
      if (error) throw error;
      return (data as { id: string }).id;
    };
    ctx.tenantA = await mk("a");
    ctx.tenantB = await mk("b");
    const chA = await makeCharge(ctx.tenantA, `${STAMP}:a`);
    const chA2 = await makeCharge(ctx.tenantA, `${STAMP}:a2`);
    const chB = await makeCharge(ctx.tenantB, `${STAMP}:b`);
    ctx.docA = await insertDoc(ctx.tenantA, chA, `${STAMP}:inv-a`, "approved");
    ctx.rejectedA = await insertDoc(ctx.tenantA, chA2, `${STAMP}:rej-a`, "rejected");
    ctx.docB = await insertDoc(ctx.tenantB, chB, `${STAMP}:inv-b`, "approved");
    ctx.pathA = await attachPdf(ctx.tenantA, ctx.docA);
    ctx.pathRejected = await attachPdf(ctx.tenantA, ctx.rejectedA);
    ctx.pathB = await attachPdf(ctx.tenantB, ctx.docB);

    await makeUser(`owner-a-${STAMP}@test.local`, { current_tenant_id: ctx.tenantA }, { tenantId: ctx.tenantA, role: "owner" });
    await makeUser(`cashier-a-${STAMP}@test.local`, { current_tenant_id: ctx.tenantA }, { tenantId: ctx.tenantA, role: "cashier" });
    await makeUser(`owner-b-${STAMP}@test.local`, { current_tenant_id: ctx.tenantB }, { tenantId: ctx.tenantB, role: "owner" });
    await makeUser(`support-${STAMP}@test.local`, { is_internal: true, internal_level: "support" });
    const cobId = await makeUser(`cob-${STAMP}@test.local`, { is_internal: true, internal_level: "support" });
    await ctx.admin.from("platform_staff_permissions" as never).insert({ user_id: cobId, permission: "cobranzas" } as never);

    ctx.ownerA = await signIn(`owner-a-${STAMP}@test.local`, false);
    ctx.cashierA = await signIn(`cashier-a-${STAMP}@test.local`, false);
    ctx.ownerB = await signIn(`owner-b-${STAMP}@test.local`, false);
    ctx.support = await signIn(`support-${STAMP}@test.local`, true);
    ctx.cobranzas = await signIn(`cob-${STAMP}@test.local`, true);
    ctx.cobranzasPlain = await signIn(`cob-${STAMP}@test.local`, false);
  }, 180_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    try {
      await ctx.admin.storage.from(BUCKET).remove([ctx.pathA, ctx.pathRejected, ctx.pathB].filter(Boolean));
    } catch {
      /* best effort */
    }
    for (const id of ctx.userIds) {
      try {
        await ctx.admin.from("platform_staff_permissions" as never).delete().eq("user_id", id);
        await ctx.admin.from("tenant_users").delete().eq("user_id", id);
        await ctx.admin.auth.admin.deleteUser(id);
      } catch {
        /* best effort */
      }
    }
  }, 120_000);

  it("lista y checklist: Cobranzas con el header interno; sin header, sin permiso o un dueño, forbidden", async () => {
    const ok = await rpc(ctx.cobranzas, "internal_platform_documents", { p_tenant: ctx.tenantA, p_status: null, p_limit: 50 });
    expect(ok.error).toBeNull();
    const view = ok.data as { documents: { id: string; tenant_name: string }[]; issuing: { has_cuit: boolean }; counts: Record<string, number> };
    expect(view.documents.map((d) => d.id).sort()).toEqual([ctx.docA, ctx.rejectedA].sort());
    expect(view.documents[0]!.tenant_name).toContain(STAMP);
    expect(view.counts.rejected).toBe(1);
    expect(typeof view.issuing.has_cuit).toBe("boolean");

    const filtered = await rpc(ctx.cobranzas, "internal_platform_documents", { p_tenant: null, p_status: "rejected", p_limit: 500 });
    expect((filtered.data as { documents: { id: string }[] }).documents.map((d) => d.id)).toContain(ctx.rejectedA);
    const bad = await rpc(ctx.cobranzas, "internal_platform_documents", { p_tenant: null, p_status: "otro", p_limit: 5 });
    expect(bad.error?.message).toMatch(/invalid_status/);

    const cl = await rpc(ctx.cobranzas, "internal_platform_issuer_checklist");
    expect(cl.error).toBeNull();
    expect((cl.data as { environments: { environment: string }[] }).environments.map((e) => e.environment)).toEqual(["homologacion", "produccion"]);

    for (const c of [ctx.cobranzasPlain, ctx.support, ctx.ownerA]) {
      for (const fn of ["internal_platform_documents", "internal_platform_issuer_checklist"]) {
        const r = await rpc(c, fn, fn === "internal_platform_documents" ? { p_tenant: ctx.tenantA, p_status: null, p_limit: 5 } : {});
        expect(r.error?.message, fn).toMatch(/forbidden/);
      }
    }
  });

  it("reintentar: rechazado → pendiente con motivo, evento y auditoría; un aprobado no", async () => {
    const own = await rpc(ctx.ownerA, "internal_platform_doc_retry", { p_doc: ctx.rejectedA, p_reason: "Prueba de dueño" });
    expect(own.error?.message).toMatch(/forbidden/);
    const plain = await rpc(ctx.cobranzasPlain, "internal_platform_doc_retry", { p_doc: ctx.rejectedA, p_reason: "Prueba sin header" });
    expect(plain.error?.message).toMatch(/forbidden/);
    const short = await rpc(ctx.cobranzas, "internal_platform_doc_retry", { p_doc: ctx.rejectedA, p_reason: "x" });
    expect(short.error?.message).toMatch(/reason_required/);
    const approved = await rpc(ctx.cobranzas, "internal_platform_doc_retry", { p_doc: ctx.docA, p_reason: "No corresponde" });
    expect(approved.error?.message).toMatch(/not_retryable/);

    const ok = await rpc(ctx.cobranzas, "internal_platform_doc_retry", { p_doc: ctx.rejectedA, p_reason: `Reintento ${STAMP}` });
    expect(ok.error).toBeNull();
    expect((ok.data as { status: string }).status).toBe("pending");
    const { data: row } = await ctx.admin.from("platform_documents" as never).select("status, attempts, dead_letter_at").eq("id", ctx.rejectedA).single();
    expect(row).toEqual({ status: "pending", attempts: 0, dead_letter_at: null });
    const { count: ev } = await ctx.admin
      .from("platform_document_events" as never)
      .select("id", { count: "exact", head: true })
      .eq("document_id", ctx.rejectedA)
      .eq("action", "manual_retry");
    expect(ev).toBe(1);
    const { count: au } = await ctx.admin
      .from("audit_logs")
      .select("id", { count: "exact", head: true })
      .eq("action", "platform_document_retry")
      .eq("reason", `Reintento ${STAMP}`);
    expect(au).toBe(1);
    const again = await rpc(ctx.cobranzas, "internal_platform_doc_retry", { p_doc: ctx.rejectedA, p_reason: "Otra vez" });
    expect(again.error?.message).toMatch(/not_retryable/);
  });

  it("my_platform_documents: el dueño ve sus aprobados de producción; el cajero, forbidden", async () => {
    const a = await rpc(ctx.ownerA, "my_platform_documents");
    expect(a.error).toBeNull();
    const view = a.data as { issuing: boolean; documents: { id: string; pdf_path: string }[] };
    expect(view.documents.map((d) => d.id)).toEqual([ctx.docA]);
    expect(typeof view.issuing).toBe("boolean");
    expect(JSON.stringify(view)).not.toMatch(/last_error|attempts/);
    const b = await rpc(ctx.ownerB, "my_platform_documents");
    expect((b.data as { documents: { id: string }[] }).documents.map((d) => d.id)).toEqual([ctx.docB]);
    const cashier = await rpc(ctx.cashierA, "my_platform_documents");
    expect(cashier.error?.message).toMatch(/forbidden/);
  });

  it("PDF: URL firmada sólo para el aprobado propio o para Cobranzas con el header", async () => {
    expect((await sign(ctx.ownerA, ctx.pathA)).error).toBeNull();
    expect((await sign(ctx.ownerA, ctx.pathRejected)).data?.signedUrl ?? null).toBeNull();
    expect((await sign(ctx.ownerA, ctx.pathB)).data?.signedUrl ?? null).toBeNull();
    expect((await sign(ctx.ownerB, ctx.pathA)).data?.signedUrl ?? null).toBeNull();
    expect((await sign(ctx.cashierA, ctx.pathA)).data?.signedUrl ?? null).toBeNull();
    expect((await sign(ctx.cobranzas, ctx.pathB)).error).toBeNull();
    expect((await sign(ctx.cobranzasPlain, ctx.pathB)).data?.signedUrl ?? null).toBeNull();
    expect((await sign(ctx.support, ctx.pathB)).data?.signedUrl ?? null).toBeNull();
    const up = await ctx.cobranzas.storage
      .from(BUCKET)
      .upload(`${ctx.tenantA}/${STAMP}-x.pdf`, new Blob(["%PDF-1.4"], { type: "application/pdf" }), { contentType: "application/pdf" });
    expect(up.error).not.toBeNull();
  });

  it("guardarraíles de RLS en 0", async () => {
    for (const fn of ["rls_internal_scope_leaks", "rls_bare_current_tenant_policies", "rls_policies_without_initplan"]) {
      const { data, error } = await ctx.admin.rpc(fn as never);
      expect(error).toBeNull();
      expect(data ?? []).toHaveLength(0);
    }
  });
});
