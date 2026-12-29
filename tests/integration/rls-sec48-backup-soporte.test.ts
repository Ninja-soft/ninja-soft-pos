// @vitest-environment node
// =============================================================================
// SEC-48 · ADR-247: backup diario y soporte prioritario
// (migración 20270206113000_sec48_backup_soporte).
//   · tenant_backups no se lee directo: todo por RPC.
//   · tenant_backups_list / tenant_backup_authorize_download: sólo dueño o
//     encargado del negocio del JWT y con la feature `backup`; un backup de
//     otro negocio no existe; la descarga queda en audit_logs.
//   · tenant_backup_due_tenants: sólo service_role y sólo negocios con la feature.
//   · tenant_priority_support: el número sale sólo con `soporte_prioritario`.
//   · internal_support_whatsapp_save: staff no support con scope interno; audita.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `sec48-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type RpcResult = { data: unknown; error: { message: string; code?: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

/** Fecha AR (UTC-3) desplazada `days` días, AAAA-MM-DD. */
const arDate = (days: number) => new Date(Date.now() - 3 * 3600_000 + days * 86400_000).toISOString().slice(0, 10);

const ctx = {} as {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  planIds: string[];
  userIds: string[];
  backupA: string;
  backupB: string;
  ownerA: SupabaseClient;
  cashierA: SupabaseClient;
  ownerB: SupabaseClient;
  support: SupabaseClient;
  adminStaff: SupabaseClient;
  whatsappBefore: unknown;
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

describe.skipIf(!enabled)("SEC-48 · backup diario y soporte prioritario", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.userIds = [];
    ctx.planIds = [];

    const mkTenant = async (suffix: string) => {
      const { data, error } = await ctx.admin
        .from("tenants")
        .insert({ name: `Backup ${suffix} ${STAMP}`, slug: `${STAMP}-${suffix}`, status: "active", industry: "kiosco" })
        .select("id")
        .single();
      if (error) throw error;
      return (data as { id: string }).id;
    };
    const mkPlan = async (suffix: string, on: boolean) => {
      const { data, error } = await ctx.admin
        .from("plans")
        .insert({
          key: `${STAMP}-${suffix}`,
          name: `Plan ${suffix} ${STAMP}`,
          monthly_price_ars: 1000,
          is_active: true,
          limits: { modules: { backup: on, soporte_prioritario: on } },
        } as never)
        .select("id")
        .single();
      if (error) throw error;
      const id = (data as { id: string }).id;
      ctx.planIds.push(id);
      return id;
    };
    ctx.tenantA = await mkTenant("a");
    ctx.tenantB = await mkTenant("b");
    const planOn = await mkPlan("on", true);
    const planOff = await mkPlan("off", false);
    const start = new Date(Date.now() - 10 * 86400_000).toISOString();
    const end = new Date(Date.now() + 20 * 86400_000).toISOString();
    for (const [t, p] of [
      [ctx.tenantA, planOn],
      [ctx.tenantB, planOff],
    ] as const) {
      const { error } = await ctx.admin.from("subscriptions").insert({
        tenant_id: t,
        plan_id: p,
        status: "active",
        billing_cycle: "monthly",
        current_period_start: start,
        current_period_end: end,
      });
      if (error) throw error;
    }

    // Backups de ayer (A todavía "debe" el de hoy) cargados por service_role.
    const mkBackup = async (tenant: string) => {
      const date = arDate(-1);
      const { data, error } = await ctx.admin
        .from("tenant_backups" as never)
        .insert({ tenant_id: tenant, backup_date: date, object_path: `${tenant}/${date}.zip`, size_bytes: 2048, row_counts: { productos: 3 } } as never)
        .select("id")
        .single();
      if (error) throw error;
      return (data as { id: string }).id;
    };
    ctx.backupA = await mkBackup(ctx.tenantA);
    ctx.backupB = await mkBackup(ctx.tenantB);

    await makeUser(`owner-a-${STAMP}@test.local`, { current_tenant_id: ctx.tenantA }, { tenantId: ctx.tenantA, role: "owner" });
    await makeUser(`cashier-a-${STAMP}@test.local`, { current_tenant_id: ctx.tenantA }, { tenantId: ctx.tenantA, role: "cashier" });
    await makeUser(`owner-b-${STAMP}@test.local`, { current_tenant_id: ctx.tenantB }, { tenantId: ctx.tenantB, role: "owner" });
    await makeUser(`support-${STAMP}@test.local`, { is_internal: true, internal_level: "support" });
    await makeUser(`adm-${STAMP}@test.local`, { is_internal: true, internal_level: "admin" });
    ctx.ownerA = await signIn(`owner-a-${STAMP}@test.local`, false);
    ctx.cashierA = await signIn(`cashier-a-${STAMP}@test.local`, false);
    ctx.ownerB = await signIn(`owner-b-${STAMP}@test.local`, false);
    ctx.support = await signIn(`support-${STAMP}@test.local`, true);
    ctx.adminStaff = await signIn(`adm-${STAMP}@test.local`, true);

    const { data: s } = await ctx.admin.from("system_settings").select("value").eq("key", "support_whatsapp").maybeSingle();
    ctx.whatsappBefore = (s as { value?: unknown } | null)?.value ?? "";
  }, 180_000);

  afterAll(async () => {
    const safe = async (p: PromiseLike<unknown>) => {
      try {
        await p;
      } catch {
        /* best effort */
      }
    };
    if (!ctx.admin) return;
    await safe(ctx.admin.from("system_settings").update({ value: ctx.whatsappBefore as never }).eq("key", "support_whatsapp"));
    for (const id of ctx.userIds) {
      await safe(ctx.admin.from("tenant_users").delete().eq("user_id", id));
      await safe(ctx.admin.auth.admin.deleteUser(id));
    }
  }, 120_000);

  it("nadie lee tenant_backups directo", async () => {
    for (const c of [ctx.ownerA, ctx.ownerB, ctx.adminStaff]) {
      const { data, error } = await c.from("tenant_backups" as never).select("*").limit(5);
      expect(error !== null || (data ?? []).length === 0).toBe(true);
    }
  });

  it("el dueño con la feature lista sólo los backups de su negocio", async () => {
    const { data, error } = await rpc(ctx.ownerA, "tenant_backups_list");
    expect(error).toBeNull();
    const list = data as { retention_days: number; backups: Array<{ id: string }> };
    expect(list.retention_days).toBe(7);
    expect(list.backups.map((b) => b.id)).toEqual([ctx.backupA]);
  });

  it("un cajero no ve los backups", async () => {
    const { error } = await rpc(ctx.cashierA, "tenant_backups_list");
    expect(error?.message).toMatch(/forbidden/);
  });

  it("sin la feature en el plan la base niega (gating server-side)", async () => {
    const list = await rpc(ctx.ownerB, "tenant_backups_list");
    expect(list.error?.message).toMatch(/feature_not_enabled/);
    const dl = await rpc(ctx.ownerB, "tenant_backup_authorize_download", { p_backup_id: ctx.backupB });
    expect(dl.error?.message).toMatch(/feature_not_enabled/);
  });

  it("autorizar la descarga devuelve la ruta y deja auditoría", async () => {
    const { data, error } = await rpc(ctx.ownerA, "tenant_backup_authorize_download", { p_backup_id: ctx.backupA });
    expect(error).toBeNull();
    const out = data as { object_path: string; file_name: string };
    expect(out.object_path.startsWith(`${ctx.tenantA}/`)).toBe(true);
    expect(out.file_name).toMatch(/^backup-ninjapos-\d{4}-\d{2}-\d{2}\.zip$/);
    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("id, tenant_id, action")
      .eq("entity_id", ctx.backupA)
      .eq("action", "tenant_backup_downloaded");
    expect((logs ?? []).length).toBeGreaterThan(0);
    expect((logs as Array<{ tenant_id: string }>)[0]?.tenant_id).toBe(ctx.tenantA);
  });

  it("el backup de otro negocio no existe para el dueño", async () => {
    const { error } = await rpc(ctx.ownerA, "tenant_backup_authorize_download", { p_backup_id: ctx.backupB });
    expect(error?.message).toMatch(/backup_not_found/);
  });

  it("la lista de pendientes del cron es sólo de service_role y respeta la feature", async () => {
    const denied = await rpc(ctx.ownerA, "tenant_backup_due_tenants", { p_limit: 50 });
    expect(denied.error).not.toBeNull();
    const ids: string[] = [];
    // Sólo aserciones negativas: la base de CI puede tener otros negocios con la feature.
    const { data, error } = await rpc(ctx.admin, "tenant_backup_due_tenants", { p_limit: 50 });
    expect(error).toBeNull();
    for (const r of (data ?? []) as Array<{ tenant_id: string }>) ids.push(r.tenant_id);
    expect(ids).not.toContain(ctx.tenantB);
    // Con el backup de hoy cargado, A deja de estar pendiente.
    const today = arDate(0);
    await ctx.admin
      .from("tenant_backups" as never)
      .insert({ tenant_id: ctx.tenantA, backup_date: today, object_path: `${ctx.tenantA}/${today}.zip` } as never);
    const again = await rpc(ctx.admin, "tenant_backup_due_tenants", { p_limit: 50 });
    expect(((again.data ?? []) as Array<{ tenant_id: string }>).map((r) => r.tenant_id)).not.toContain(ctx.tenantA);
  });

  it("la ruta del objeto tiene que estar en la carpeta del negocio", async () => {
    const { error } = await ctx.admin
      .from("tenant_backups" as never)
      .insert({ tenant_id: ctx.tenantA, backup_date: arDate(-2), object_path: `${ctx.tenantB}/x.zip` } as never);
    expect(error).not.toBeNull();
  });

  it("el número de soporte lo guarda sólo staff no support, y audita", async () => {
    const asOwner = await rpc(ctx.ownerA, "internal_support_whatsapp_save", { p_number: "5493410000000" });
    expect(asOwner.error?.message).toMatch(/forbidden/);
    const asSupport = await rpc(ctx.support, "internal_support_whatsapp_save", { p_number: "5493410000000" });
    expect(asSupport.error?.message).toMatch(/forbidden/);
    const bad = await rpc(ctx.adminStaff, "internal_support_whatsapp_save", { p_number: "123" });
    expect(bad.error?.message).toMatch(/invalid_whatsapp/);

    const ok = await rpc(ctx.adminStaff, "internal_support_whatsapp_save", { p_number: "+54 9 341 000-0000" });
    expect(ok.error).toBeNull();
    expect((ok.data as { whatsapp: string }).whatsapp).toBe("5493410000000");
    const read = await rpc(ctx.support, "internal_support_whatsapp_get");
    expect((read.data as { whatsapp: string }).whatsapp).toBe("5493410000000");
    const { data: logs } = await ctx.admin
      .from("audit_logs")
      .select("id")
      .eq("action", "support_whatsapp_saved")
      .order("created_at", { ascending: false })
      .limit(1);
    expect((logs ?? []).length).toBe(1);
  });

  it("el número llega sólo a negocios con soporte prioritario", async () => {
    await rpc(ctx.adminStaff, "internal_support_whatsapp_save", { p_number: "5493410000000" });
    const a = await rpc(ctx.ownerA, "tenant_priority_support");
    expect(a.error).toBeNull();
    expect(a.data).toMatchObject({ enabled: true, whatsapp: "5493410000000", response_hours: 4, tenant_short: ctx.tenantA.slice(0, 8) });
    const cashier = await rpc(ctx.cashierA, "tenant_priority_support");
    expect((cashier.data as { enabled: boolean }).enabled).toBe(true);
    const b = await rpc(ctx.ownerB, "tenant_priority_support");
    expect(b.error).toBeNull();
    expect(b.data).toMatchObject({ enabled: false, whatsapp: null });
    // El staff sin negocio no tiene "su" soporte.
    const staff = await rpc(ctx.adminStaff, "internal_support_whatsapp_get");
    expect(staff.error).toBeNull();
  });

  it("con el número vacío, la feature no muestra número (\"Próximamente\")", async () => {
    await rpc(ctx.adminStaff, "internal_support_whatsapp_save", { p_number: "" });
    const a = await rpc(ctx.ownerA, "tenant_priority_support");
    expect(a.data).toMatchObject({ enabled: true, whatsapp: null });
  });
});
