// @vitest-environment node
// =============================================================================
// PRD-19 · ADR-314 (migración 20270215120000_prd19_roles_rubro): roles mínimos
// sugeridos por el preset de rubro. Sólo el dueño, con roles_permisos; aplicar
// dos veces no duplica; no toca un rol propio con el mismo nombre; sin la
// feature no crea nada. Supabase LOCAL (mismas variables que rls.test.ts); sin
// ellas se salta. NUNCA apuntar a producción.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd19-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
type RpcRes = { data: unknown; error: { message: string } | null };
type Out = {
  available: boolean;
  created: { key: string; name: string; id: string }[];
  existing: { key: string; name: string; kind: string }[];
  skipped_limit: { key: string }[];
};
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcRes>;

const ctx = {} as {
  admin: SupabaseClient;
  tenant: string;
  plain: string;
  owner: User;
  manager: User;
  plainOwner: User;
  ids: string[];
};

async function makeUser(email: string, tenant: string, role: string): Promise<User> {
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email, password: PASSWORD, email_confirm: true, app_metadata: { current_tenant_id: tenant },
  });
  if (error) throw error;
  const id = data.user!.id;
  ctx.ids.push(id);
  await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: e2 } = await ctx.admin.from("tenant_users").insert({ tenant_id: tenant, user_id: id, role, status: "active" });
  if (e2) throw e2;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  await client.auth.signInWithPassword({ email, password: PASSWORD });
  return { id, client };
}

async function customRoles(tenant: string) {
  const { data } = await ctx.admin
    .from("permission_roles")
    .select("id, name, base_role, template_key, updated_at")
    .eq("tenant_id", tenant)
    .is("deleted_at", null);
  return (data ?? []) as { id: string; name: string; base_role: string; template_key: string | null; updated_at: string }[];
}

describe.skipIf(!enabled)("roles mínimos por rubro (PRD-19)", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.ids = [];
    const { data: t } = await ctx.admin.from("tenants").insert({ name: `R ${STAMP}`, slug: `r-${STAMP}`, status: "active" }).select("id").single();
    ctx.tenant = (t as { id: string }).id;
    const { data: p } = await ctx.admin.from("tenants").insert({ name: `P ${STAMP}`, slug: `p-${STAMP}`, status: "active" }).select("id").single();
    ctx.plain = (p as { id: string }).id;
    await ctx.admin.from("subscription_addons").insert({ tenant_id: ctx.tenant, addon_key: "roles_permisos", status: "active", source: "granted" });
    ctx.owner = await makeUser(`o-${STAMP}@test.local`, ctx.tenant, "owner");
    ctx.manager = await makeUser(`m-${STAMP}@test.local`, ctx.tenant, "manager");
    ctx.plainOwner = await makeUser(`p-${STAMP}@test.local`, ctx.plain, "owner");
  }, 120_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    await ctx.admin.from("subscription_addons").delete().eq("tenant_id", ctx.tenant);
    for (const t of [ctx.tenant, ctx.plain]) await ctx.admin.from("tenants").delete().eq("id", t);
    for (const id of ctx.ids) {
      await ctx.admin.from("users").delete().eq("id", id);
      await ctx.admin.auth.admin.deleteUser(id);
    }
  }, 60_000);

  it("un encargado no siembra roles", async () => {
    const r = await rpc(ctx.manager.client, "apply_industry_preset_roles", { p_preset: "restaurante" });
    expect(r.error?.message).toMatch(/forbidden/);
  });

  it("rechaza un preset o un rol que el rubro no sugiere", async () => {
    const a = await rpc(ctx.owner.client, "apply_industry_preset_roles", { p_preset: "no_existe" });
    expect(a.error?.message).toMatch(/invalid_preset/);
    const b = await rpc(ctx.owner.client, "apply_industry_preset_roles", { p_preset: "peluqueria", p_roles: ["mozo"] });
    expect(b.error?.message).toMatch(/invalid_role/);
  });

  it("el dueño siembra Mozo y Cocina de nivel Cajero, auditados; aplicar dos veces no duplica", async () => {
    const r1 = await rpc(ctx.owner.client, "apply_industry_preset_roles", { p_preset: "restaurante" });
    expect(r1.error).toBeNull();
    const o1 = r1.data as Out;
    expect(o1.available).toBe(true);
    expect(o1.created.map((x) => x.name).sort()).toEqual(["Cocina", "Mozo"]);
    const roles1 = await customRoles(ctx.tenant);
    expect(roles1.map((x) => x.name).sort()).toEqual(["Cocina", "Mozo"]);
    expect(roles1.every((x) => x.base_role === "cashier" && x.template_key === "preset:restaurante")).toBe(true);

    const mozo = roles1.find((x) => x.name === "Mozo")!;
    const { data: caps } = await ctx.admin.from("permission_role_capabilities").select("capability").eq("role_id", mozo.id);
    expect((caps as { capability: string }[]).map((c) => c.capability)).not.toContain("sales.create");

    const r2 = await rpc(ctx.owner.client, "apply_industry_preset_roles", { p_preset: "resto_bar" });
    expect(r2.error).toBeNull();
    const o2 = r2.data as Out;
    expect(o2.created).toEqual([]);
    expect(o2.existing.map((x) => x.name).sort()).toEqual(["Cocina", "Mozo"]);
    const roles2 = await customRoles(ctx.tenant);
    expect(roles2).toHaveLength(2);
    // No se tocaron.
    expect(roles2.find((x) => x.id === mozo.id)!.updated_at).toBe(mozo.updated_at);

    const { data: logs } = await ctx.admin.from("audit_logs").select("action").eq("tenant_id", ctx.tenant)
      .in("action", ["permission_role_created", "industry_preset_roles_applied"]);
    const actions = (logs as { action: string }[]).map((l) => l.action);
    expect(actions.filter((a) => a === "permission_role_created")).toHaveLength(2);
    expect(actions.filter((a) => a === "industry_preset_roles_applied")).toHaveLength(1);
  });

  it("no toca un rol propio con el mismo nombre y Cajero cuenta como de sistema", async () => {
    const own = await rpc(ctx.owner.client, "permission_role_save", {
      p_role_id: null, p_name: "repositor", p_description: null, p_color: "slate", p_icon: "user",
      p_base: "viewer", p_capabilities: ["stock.view"], p_template: null,
    });
    expect(own.error).toBeNull();
    const r = await rpc(ctx.owner.client, "apply_industry_preset_roles", { p_preset: "retail" });
    expect(r.error).toBeNull();
    const o = r.data as Out;
    expect(o.created).toEqual([]);
    expect(o.existing).toEqual(expect.arrayContaining([
      { key: "cajero", name: "Cajero", kind: "system" },
      { key: "repositor", name: "Repositor", kind: "custom" },
    ]));
    const { data: mine } = await ctx.admin.from("permission_roles").select("base_role").eq("id", own.data as string).single();
    expect((mine as { base_role: string }).base_role).toBe("viewer");
  });

  it("sin roles_permisos no crea nada y lo informa", async () => {
    const r = await rpc(ctx.plainOwner.client, "apply_industry_preset_roles", { p_preset: "peluqueria" });
    expect(r.error).toBeNull();
    expect((r.data as Out).available).toBe(false);
    expect(await customRoles(ctx.plain)).toEqual([]);
  });
});
