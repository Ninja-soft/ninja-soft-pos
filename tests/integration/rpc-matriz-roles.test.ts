// @vitest-environment node
// =============================================================================
// Matriz automática de RPC de escritura × rol (OPS-27 · H118).
//
// Lista, con psql contra la base LOCAL de CI (DB_URL), toda función de `public`
// VOLATILE que `authenticated` puede ejecutar (sin las de trigger ni las de
// extensiones) y la cruza con tests/fixtures/rpcRoleManifest.ts, donde cada
// una tiene su rol mínimo. Después:
//   1. Una RPC sin clasificar (o una del manifiesto que ya no existe) falla.
//   2. Cada RPC con rol mínimo cashier / manager / owner / internal se llama
//      como `viewer` (solo lectura) con argumentos de relleno del tipo justo:
//      se espera un error de permiso (42501, `forbidden*`, RLS…), NO un error
//      de argumentos que tape la falta de guard. Las que hoy contestan con un
//      error de datos antes del guard están marcadas `viewer: "datos"` en el
//      manifiesto, y las que con IDs ficticios no tocan filas (el guard es el
//      trigger `role_write_guard` de la tabla) `viewer: "trigger"`. Son deuda
//      con trinquete: si pasan a negar, el test pide sacar la marca.
//   3. Cada RPC `internal` se llama además como `owner` del negocio: el dueño
//      de un negocio no es staff de NinjaSoft.
//   3b. OPS-27b (ADR-267): cada RPC con rol mínimo manager / owner se llama
//      también como `cashier`: tiene que contestar error de permiso. Marca
//      `cashier: "datos" | "trigger"` con la misma semántica y trinquete.
//      Antes se siembra una entidad real por módulo (caja, turno, producto,
//      cliente, depósito, ajuste, traslado) y las RPC de REAL_ARGS reciben
//      esos IDs (y valores válidos donde había una validación de argumentos),
//      para que lleguen hasta el guard en vez de cortar por not_found.
//   4. Lo mismo para `anon` con las VOLATILE que anon puede ejecutar: ninguna
//      contesta 2xx salvo las públicas por diseño (anon-allowlist.json), que
//      autentican con su token / slug.
// Deja el detalle en tmp/rpc-role-matrix.json y .md (artefacto del job `rls`).
// Crea un negocio con todas las features (para que el plan no tape el rol),
// sin DB_URL local / sin las keys locales se salta. NUNCA contra producción.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  RPC_ROLE_MANIFEST,
  RPC_READ_ONLY,
  type RpcRoleEntry,
} from "../fixtures/rpcRoleManifest";

const ROOT = path.resolve(__dirname, "..", "..");
const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const DB_URL = process.env.DB_URL;
const LOCAL = ["127.0.0.1", "localhost", "host.docker.internal"];
const isLocal = (u: string | undefined) => {
  try {
    return LOCAL.includes(new URL(u ?? "").hostname);
  } catch {
    return false;
  }
};
const hasPsql = (() => {
  try {
    execFileSync("psql", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const enabled = Boolean(URL_ && ANON && SERVICE && isLocal(URL_) && isLocal(DB_URL) && hasPsql);

const STAMP = `rpcmx-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type Arg = { n: string | null; t: string; typtype: string; cat: string; enum1: string | null };
type LiveFn = { sig: string; name: string; secdef: boolean; anon: boolean; args: Arg[] };
type Outcome = { kind: "denied" | "ok" | "datos" | "timeout"; code?: string; msg?: string };

// -----------------------------------------------------------------------------
// OPS-27b: entidades reales por módulo y argumentos que las usan
// -----------------------------------------------------------------------------

type SeedKey = "store" | "store2" | "register" | "shift" | "product" | "customer" | "warehouse" | "adjustment" | "transfer";
type Seeds = Partial<Record<SeedKey, string>>;
type RealArgs = (s: Seeds) => Record<string, unknown> | undefined;

/** Si falta alguna entidad (la siembra falló), la RPC queda con el relleno. */
const need =
  (keys: SeedKey[], f: (s: Required<Seeds>) => Record<string, unknown>): RealArgs =>
  (s) =>
    keys.every((k) => s[k]) ? f(s as Required<Seeds>) : undefined;

/**
 * proname → argumentos reales que pisan el relleno. Sólo RPC que con IDs de
 * relleno cortaban por datos (not_found / argumento inválido) antes del guard.
 */
export const REAL_ARGS: Record<string, RealArgs> = {
  // Caja y turno
  register_heartbeat: need(["register"], (s) => ({ p_register_id: s.register })),
  register_hardware_set: need(["register"], (s) => ({ p_register_id: s.register })),
  cash_drawer_open: need(["register"], (s) => ({ p_register_id: s.register, p_kind: "no_sale", p_sale_id: null })),
  log_cart_removal: need(["register"], (s) => ({ p_kind: "clear", p_items: [], p_register_id: s.register })),
  cash_shift_confirm_zero_close: need(["shift"], (s) => ({ p_shift_id: s.shift })),
  cash_shift_save_count: need(["shift"], (s) => ({ p_shift_id: s.shift, p_count: {} })),
  cash_force_close: need(["shift"], (s) => ({ p_shift_id: s.shift, p_pending_action: "carry" })),
  _pc_on_close: need(["shift"], (s) => ({ p_shift_id: s.shift, p_action: "carry" })),
  close_cash_shift: need(["shift"], (s) => ({ p_shift_id: s.shift, p_pending_action: "carry" })),
  open_cash_shift: need(["register"], (s) => ({ p_register_id: s.register })),
  // Stock
  adjust_product_stock: need(["product"], (s) => ({ p_product_id: s.product, p_reason: "adjustment" })),
  register_stock_waste: need(["product"], (s) => ({ p_product_id: s.product, p_loss_reason: "otro", p_store_id: null })),
  register_production: need(["product"], (s) => ({ p_product_id: s.product, p_store_id: null })),
  stock_adjustment_cancel: need(["adjustment"], (s) => ({ p_id: s.adjustment })),
  stock_adjustment_decide: need(["adjustment"], (s) => ({ p_id: s.adjustment })),
  stock_adjustment_decide_many: need(["adjustment"], (s) => ({ p_ids: [s.adjustment] })),
  warehouse_archive: need(["warehouse"], (s) => ({ p_id: s.warehouse })),
  warehouse_config_save: need(["warehouse"], (s) => ({ p_id: s.warehouse, p_store_ids: [] })),
  warehouse_save: need(["warehouse", "store"], (s) => ({ p_id: s.warehouse, p_store_id: s.store, p_kind: "reserva", p_code: null })),
  warehouse_stock_set: need(["warehouse", "product"], (s) => ({ p_warehouse_id: s.warehouse, p_product_id: s.product, p_variant_id: null })),
  transfer_approve: need(["transfer"], (s) => ({ p_id: s.transfer })),
  transfer_reject: need(["transfer"], (s) => ({ p_id: s.transfer })),
  // Clientes
  customer_note_add: need(["customer"], (s) => ({ p_customer: s.customer })),
  customer_attachment_add: need(["customer"], (s) => ({ p_customer: s.customer })),
  sale_letter_override_set: need(["customer"], (s) => ({ p_customer: s.customer, p_letter: "B" })),
};

async function seedEntities(admin: SupabaseClient, tenant: string, ownerId: string): Promise<{ seeds: Seeds; errors: string[] }> {
  const seeds: Seeds = {};
  const errors: string[] = [];
  const ins = async (key: SeedKey, table: string, row: Record<string, unknown>) => {
    const { data, error } = await admin.from(table).insert(row).select("id").single();
    if (error || !data) errors.push(`${key} (${table}): ${error?.message ?? "sin fila"}`);
    else seeds[key] = (data as { id: string }).id;
  };
  const { data: st } = await admin.from("stores").select("id").eq("tenant_id", tenant).is("deleted_at", null).limit(1);
  if (st?.[0]) seeds.store = (st[0] as { id: string }).id;
  else await ins("store", "stores", { tenant_id: tenant, name: `Sucursal ${STAMP}`, is_default: true });
  await ins("store2", "stores", { tenant_id: tenant, name: `Sucursal 2 ${STAMP}` });
  await ins("product", "products", { tenant_id: tenant, name: `Producto ${STAMP}`, price: 100 });
  await ins("customer", "customers", { tenant_id: tenant, name: `Cliente ${STAMP}` });
  if (seeds.store) {
    await ins("register", "cash_registers", { tenant_id: tenant, store_id: seeds.store, name: `Caja ${STAMP}` });
    await ins("warehouse", "warehouses", { tenant_id: tenant, store_id: seeds.store, name: `Depósito ${STAMP}` });
  }
  if (seeds.register)
    await ins("shift", "cash_shifts", { tenant_id: tenant, cash_register_id: seeds.register, opened_by: ownerId, opening_amount: 0 });
  if (seeds.store && seeds.product)
    await ins("adjustment", "stock_adjustments", {
      tenant_id: tenant, store_id: seeds.store, product_id: seeds.product, mode: "add", qty: 1,
      reason: "conteo", system_qty: 0, delta: 1, needs_approval: true, requested_by: ownerId,
    });
  if (seeds.store && seeds.store2)
    await ins("transfer", "stock_transfers", {
      tenant_id: tenant, number: 1, origin_store_id: seeds.store, dest_store_id: seeds.store2,
      status: "pending_approval", needs_approval: true, created_by: ownerId,
    });
  return { seeds, errors };
}

// -----------------------------------------------------------------------------
// Catálogo vivo
// -----------------------------------------------------------------------------

const LIVE_SQL = `
select coalesce(json_agg(r order by r.sig), '[]'::json) from (
  select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as sig,
         p.proname as name, p.prosecdef as secdef,
         has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
         (select coalesce(json_agg(json_build_object(
                    'n', a.n, 't', format_type(a.t, null), 'typtype', ty.typtype, 'cat', ty.typcategory,
                    'enum1', (select e.enumlabel from pg_enum e where e.enumtypid = a.t order by e.enumsortorder limit 1)
                  ) order by a.ord), '[]'::json)
            from unnest(coalesce(p.proallargtypes, p.proargtypes::oid[]),
                        coalesce(p.proargmodes, array_fill('i'::"char", array[p.pronargs::int])),
                        coalesce(p.proargnames, array_fill(null::text, array[p.pronargs::int])))
                 with ordinality a(t, m, n, ord)
            join pg_type ty on ty.oid = a.t
           where a.m in ('i', 'b', 'v')) as args
    from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.prokind = 'f'
     and p.provolatile = 'v'
     and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
     and has_function_privilege('authenticated', p.oid, 'EXECUTE')
     and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
) r;`;

function liveFunctions(): LiveFn[] {
  const out = execFileSync("psql", [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    encoding: "utf8",
    input: LIVE_SQL,
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out.trim()) as LiveFn[];
}

// -----------------------------------------------------------------------------
// Argumentos de relleno y clasificación de la respuesta
// -----------------------------------------------------------------------------

/** Valor de relleno del tipo justo (un error de tipo taparía el guard). */
export function dummyValue(a: Arg, tenant: string): unknown {
  const t = a.t.toLowerCase();
  const n = (a.n ?? "").toLowerCase();
  if (a.cat === "A") return [];
  if (a.typtype === "e") return a.enum1;
  if (t === "uuid") return /tenant/.test(n) ? tenant : randomUUID();
  if (/^(integer|bigint|smallint|numeric|real|double precision)/.test(t)) return 1;
  if (t === "boolean") return false;
  if (t === "json" || t === "jsonb") return {};
  if (t === "date") return "2026-01-01";
  if (t.startsWith("timestamp")) return "2026-01-01T12:00:00Z";
  if (t.startsWith("time")) return "12:00";
  if (t === "interval") return "1 hour";
  if (t === "inet") return "127.0.0.1";
  if (t === "bytea") return "\\x00";
  if (/^(text|character varying|character|citext|name)/.test(t)) {
    if (/email/.test(n)) return `x-${STAMP}@test.local`;
    // Motivos con largo mínimo: un `reason_required` taparía el guard.
    if (/(reason|motivo|note|comment|justif|descr)/.test(n)) return "Matriz OPS-27: motivo de prueba";
    return "x";
  }
  return null;
}

/**
 * Error de permiso: el guard cortó. 42501 = insufficient_privilege (también lo
 * devuelve RLS al escribir); el resto son los `raise exception` de los guards.
 */
export const DENY_RE =
  /(forbidden|not_allowed|permission|denied|unauthori[sz]ed|not_authenticated|not_member|not_internal|not_staff|user_not_staff|requires_(manager|owner|supervisor)|owner_(required|only)|_owner_only|read_only|readonly|row-level security|insufficient_privilege|super_admin|internal_only|staff_only|no autorizado|sin permiso)/i;

export function classify(res: { error: { code?: string; message?: string } | null }): Outcome {
  if (!res.error) return { kind: "ok" };
  const code = res.error.code ?? "";
  const msg = (res.error.message ?? "").slice(0, 160);
  if (code === "42501" || DENY_RE.test(msg)) return { kind: "denied", code, msg };
  return { kind: "datos", code, msg };
}

async function call(c: SupabaseClient, fn: LiveFn, tenant: string, seeds: Seeds = {}): Promise<Outcome> {
  const args: Record<string, unknown> = {};
  for (const a of fn.args) if (a.n) args[a.n] = dummyValue(a, tenant);
  const real = REAL_ARGS[fn.name]?.(seeds);
  if (real) for (const [k, v] of Object.entries(real)) if (k in args) args[k] = v;
  try {
    const res = await (c.rpc(fn.name as never, args as never) as unknown as {
      abortSignal: (s: AbortSignal) => Promise<{ error: { code?: string; message?: string } | null }>;
    }).abortSignal(AbortSignal.timeout(20_000));
    return classify(res);
  } catch (e) {
    return { kind: "timeout", msg: String(e).slice(0, 160) };
  }
}

async function pool<T, R>(items: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await f(items[k]!);
      }
    }),
  );
  return out;
}

const GUARDED = new Set<RpcRoleEntry["min"]>(["cashier", "manager", "owner", "internal"]);
const CASHIER_DENIED = new Set<RpcRoleEntry["min"]>(["manager", "owner"]);
const fmt = (sig: string, o: Outcome) => `${sig} → ${o.kind}${o.code ? ` ${o.code}` : ""}${o.msg ? ` «${o.msg}»` : ""}`;

// -----------------------------------------------------------------------------
// Suite
// -----------------------------------------------------------------------------

type Ctx = {
  admin: SupabaseClient;
  anon: SupabaseClient;
  tenant: string;
  owner: { id: string; client: SupabaseClient };
  viewer: { id: string; client: SupabaseClient };
  cashier: { id: string; client: SupabaseClient };
  live: LiveFn[];
  seeds: Seeds;
  seedErrors: string[];
  viewerRes: Map<string, Outcome>;
  cashierRes: Map<string, Outcome>;
  ownerRes: Map<string, Outcome>;
  anonRes: Map<string, Outcome>;
};
const ctx = {} as Ctx;

async function makeUser(role: string) {
  const email = `${role}-${STAMP}@test.local`;
  const { data, error } = await ctx.admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: ctx.tenant },
  });
  if (error) throw error;
  const id = data.user!.id;
  await ctx.admin.from("users").upsert({ id, email, full_name: `${role} ${STAMP}` });
  const { error: tuErr } = await ctx.admin
    .from("tenant_users")
    .insert({ tenant_id: ctx.tenant, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

describe.skipIf(!enabled)("OPS-27 · matriz de RPC de escritura × rol", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    const { data: t, error } = await ctx.admin
      .from("tenants")
      .insert({ name: `Matriz ${STAMP}`, slug: `mx-${STAMP}`, status: "active" })
      .select("id")
      .single();
    if (error || !t) throw error ?? new Error("tenant");
    ctx.tenant = t.id;

    // Todas las features prendidas: así el plan no corta antes que el rol.
    const { data: feats, error: fErr } = await ctx.admin.from("features").select("key");
    if (fErr) throw fErr;
    const { error: aErr } = await ctx.admin.from("subscription_addons").insert(
      (feats as { key: string }[]).map((f) => ({ tenant_id: ctx.tenant, addon_key: f.key, status: "active", source: "granted" })),
    );
    if (aErr) throw aErr;

    ctx.owner = await makeUser("owner");
    ctx.viewer = await makeUser("viewer");
    ctx.cashier = await makeUser("cashier");
    ctx.live = liveFunctions();
    ({ seeds: ctx.seeds, errors: ctx.seedErrors } = await seedEntities(ctx.admin, ctx.tenant, ctx.owner.id));

    const probe = ctx.live.filter((f) => !RPC_READ_ONLY[f.sig] && GUARDED.has(RPC_ROLE_MANIFEST[f.sig]?.min as never));
    const internal = probe.filter((f) => RPC_ROLE_MANIFEST[f.sig]!.min === "internal");
    const anonFns = ctx.live.filter((f) => f.anon);
    const [v, o, a] = await Promise.all([
      pool(probe, 6, (f) => call(ctx.viewer.client, f, ctx.tenant, ctx.seeds)),
      pool(internal, 3, (f) => call(ctx.owner.client, f, ctx.tenant)),
      pool(anonFns, 2, (f) => call(ctx.anon, f, ctx.tenant)),
    ]);
    // Después del viewer (sobre las mismas entidades): si el cajero llegara a
    // escribir, no cambia lo que vio el viewer.
    const upper = probe.filter((f) => CASHIER_DENIED.has(RPC_ROLE_MANIFEST[f.sig]!.min));
    const c = await pool(upper, 6, (f) => call(ctx.cashier.client, f, ctx.tenant, ctx.seeds));
    ctx.cashierRes = new Map(upper.map((f, i) => [f.sig, c[i]!]));
    ctx.viewerRes = new Map(probe.map((f, i) => [f.sig, v[i]!]));
    ctx.ownerRes = new Map(internal.map((f, i) => [f.sig, o[i]!]));
    ctx.anonRes = new Map(anonFns.map((f, i) => [f.sig, a[i]!]));

    // Reporte para el artefacto del job (tmp/ está en .gitignore).
    const rows = ctx.live.map((f) => ({
      sig: f.sig,
      secdef: f.secdef,
      min: RPC_READ_ONLY[f.sig] ? "read_only" : (RPC_ROLE_MANIFEST[f.sig]?.min ?? "UNCLASSIFIED"),
      viewer: ctx.viewerRes.get(f.sig) ?? null,
      cashier: ctx.cashierRes.get(f.sig) ?? null,
      owner: ctx.ownerRes.get(f.sig) ?? null,
      anon: ctx.anonRes.get(f.sig) ?? null,
    }));
    fs.mkdirSync(path.join(ROOT, "tmp"), { recursive: true });
    fs.writeFileSync(path.join(ROOT, "tmp", "rpc-role-matrix.json"), JSON.stringify(rows, null, 1));
    const cell = (o: Outcome | null) => (o ? `${o.kind}${o.code ? ` ${o.code}` : ""}${o.msg ? ` ${o.msg.replace(/\|/g, "/")}` : ""}` : "");
    fs.writeFileSync(
      path.join(ROOT, "tmp", "rpc-role-matrix.md"),
      [
        `# Matriz RPC × rol (OPS-27) · ${rows.length} funciones`,
        "",
        `Entidades sembradas (OPS-27b): ${Object.keys(ctx.seeds).join(", ") || "ninguna"}`,
        ...ctx.seedErrors.map((e) => `- siembra fallida: ${e}`),
        "",
        "| RPC | mínimo | viewer | cashier | owner | anon |",
        "|---|---|---|---|---|---|",
        ...rows.map((r) => `| \`${r.sig}\` | ${r.min} | ${cell(r.viewer)} | ${cell(r.cashier)} | ${cell(r.owner)} | ${cell(r.anon)} |`),
      ].join("\n"),
    );
  }, 600_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    for (const u of [ctx.owner, ctx.viewer, ctx.cashier]) if (u) await ctx.admin.auth.admin.deleteUser(u.id).catch(() => undefined);
  });

  it("encuentra las RPC de escritura de authenticated", () => {
    expect(ctx.live.length).toBeGreaterThan(300);
  });

  it("toda RPC VOLATILE de authenticated está clasificada (rol mínimo o sólo lectura)", () => {
    const missing = ctx.live.filter((f) => !RPC_ROLE_MANIFEST[f.sig] && !RPC_READ_ONLY[f.sig]).map((f) => f.sig);
    expect(
      missing,
      `RPC nuevas sin clasificar: agregalas al manifiesto tests/fixtures/rpcRoleManifest.ts con su rol mínimo (internal, owner, manager, cashier, member o token), o a RPC_READ_ONLY con el motivo si no escriben:\n${missing
        .map((s) => `  "${s}": { min: "?" },`)
        .join("\n")}`,
    ).toEqual([]);
  });

  it("el manifiesto no tiene entradas viejas ni duplicadas", () => {
    const live = new Set(ctx.live.map((f) => f.sig));
    const stale = [...Object.keys(RPC_ROLE_MANIFEST), ...Object.keys(RPC_READ_ONLY)].filter((s) => !live.has(s));
    expect(stale, "Ya no existen (o dejaron de ser VOLATILE / de authenticated): sacalas del manifiesto").toEqual([]);
    const both = Object.keys(RPC_READ_ONLY).filter((s) => RPC_ROLE_MANIFEST[s]);
    expect(both, "Están en el manifiesto y en RPC_READ_ONLY a la vez").toEqual([]);
    for (const [sig, reason] of Object.entries(RPC_READ_ONLY)) expect(reason.length, sig).toBeGreaterThan(10);
  });

  it("viewer: ninguna RPC de cashier o más se ejecuta (y el guard corre antes que los datos)", () => {
    const ran: string[] = [];
    const hidden: string[] = [];
    const ratchet: string[] = [];
    for (const [sig, o] of ctx.viewerRes) {
      const mark = RPC_ROLE_MANIFEST[sig]!.viewer;
      if (o.kind === "denied") {
        if (mark) ratchet.push(sig);
      } else if (o.kind === "ok" && mark !== "trigger") ran.push(fmt(sig, o));
      else if (o.kind !== "ok" && !mark) hidden.push(fmt(sig, o));
    }
    expect(ran, "viewer (solo lectura) ejecutó sin error RPC de escritura de un rol mayor: falta el guard de rol").toEqual([]);
    expect(
      hidden,
      'viewer recibió un error de datos, no de permiso: el guard de rol no corre primero (o no existe). Poné el guard al principio; si es deuda conocida, marcala viewer: "datos" con nota',
    ).toEqual([]);
    expect(ratchet, 'Ahora niegan por permiso: sacales la marca viewer ("datos" / "trigger") del manifiesto').toEqual([]);
  });

  it("las entidades de OPS-27b se sembraron (si no, las RPC de REAL_ARGS vuelven al relleno)", () => {
    expect(ctx.seedErrors).toEqual([]);
  });

  it("cashier: ninguna RPC de manager u owner se ejecuta (y el guard corre antes que los datos) · OPS-27b", () => {
    const ran: string[] = [];
    const hidden: string[] = [];
    const ratchet: string[] = [];
    for (const [sig, o] of ctx.cashierRes) {
      const mark = RPC_ROLE_MANIFEST[sig]!.cashier;
      if (o.kind === "denied") {
        if (mark) ratchet.push(sig);
      } else if (o.kind === "ok" && mark !== "trigger") ran.push(fmt(sig, o));
      else if (o.kind !== "ok" && !mark) hidden.push(fmt(sig, o));
    }
    expect(ran, "cashier ejecutó sin error una RPC de manager u owner: falta el guard de rol (o el mínimo del manifiesto está mal)").toEqual([]);
    expect(
      hidden,
      'cashier recibió un error de datos, no de permiso, en una RPC de manager u owner. Poné el guard al principio; si es deuda conocida, marcala cashier: "datos" con nota',
    ).toEqual([]);
    expect(ratchet, 'Ahora niegan por permiso al cajero: sacales la marca cashier ("datos" / "trigger") del manifiesto').toEqual([]);
  });

  it("owner de un negocio: ninguna RPC internal se ejecuta", () => {
    const ran = [...ctx.ownerRes].filter(([, o]) => o.kind === "ok").map(([s, o]) => fmt(s, o));
    expect(ran, "el dueño de un negocio ejecutó una RPC del panel interno").toEqual([]);
    const hidden = [...ctx.ownerRes]
      .filter(([s, o]) => o.kind !== "denied" && o.kind !== "ok" && RPC_ROLE_MANIFEST[s]!.owner !== "datos")
      .map(([s, o]) => fmt(s, o));
    expect(hidden, 'owner recibió un error de datos en una RPC internal: el guard de staff no corre primero (o marcala owner: "datos")').toEqual([]);
    const ratchet = [...ctx.ownerRes].filter(([s, o]) => o.kind === "denied" && RPC_ROLE_MANIFEST[s]!.owner).map(([s]) => s);
    expect(ratchet, 'Ahora niegan por permiso: sacales la marca owner: "datos" del manifiesto').toEqual([]);
  });

  it("anon: ninguna VOLATILE ejecutable por anon contesta 2xx salvo las públicas por diseño", () => {
    const allow = new Set(
      (JSON.parse(fs.readFileSync(path.join(ROOT, "supabase", "security", "anon-allowlist.json"), "utf8")).functions as {
        sig: string;
      }[]).map((f) => f.sig),
    );
    const ran = [...ctx.anonRes].filter(([s, o]) => o.kind === "ok" && !allow.has(s)).map(([s, o]) => fmt(s, o));
    expect(ran, "anon ejecutó sin error una RPC de escritura que no es pública por diseño").toEqual([]);
  });

  it("table_order_voids tiene role_write_guard (operate, habilitado) como delivery_order_voids", () => {
    const out = execFileSync("psql", [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
      encoding: "utf8",
      input: `select c.relname || ':' || t.tgenabled::text || ':' || encode(t.tgargs, 'escape')
                from pg_trigger t join pg_class c on c.oid = t.tgrelid
               where t.tgname = 'role_write_guard' and not t.tgisinternal
                 and c.relname in ('table_order_voids', 'delivery_order_voids') order by 1;`,
    });
    expect(out.trim().split(/\r?\n/)).toEqual(["delivery_order_voids:O:operate\\000", "table_order_voids:O:operate\\000"]);
  });

  it("viewer no marca impresa una anulación de comanda real; el dueño sí (arreglo OPS-27)", async () => {
    const { data: table, error: tErr } = await ctx.admin
      .from("dining_tables")
      .insert({ tenant_id: ctx.tenant, label: `M-${STAMP}` })
      .select("id")
      .single();
    if (tErr || !table) throw tErr ?? new Error("dining_table");
    const { data: order, error: oErr } = await ctx.admin
      .from("table_orders")
      .insert({ tenant_id: ctx.tenant, table_id: table.id })
      .select("id")
      .single();
    if (oErr || !order) throw oErr ?? new Error("table_order");
    const { data: v, error: vErr } = await ctx.admin
      .from("table_order_voids")
      .insert({ tenant_id: ctx.tenant, order_id: order.id, item_id: randomUUID(), name: "Item", qty: 1, reason: "prueba OPS-27" })
      .select("id")
      .single();
    if (vErr || !v) throw vErr ?? new Error("table_order_void");

    const asViewer = await ctx.viewer.client.rpc("mark_comanda_void_printed" as never, { p_void_ids: [v.id] } as never);
    expect(classify(asViewer as never).kind).toBe("denied");
    const before = await ctx.admin.from("table_order_voids").select("printed_at").eq("id", v.id).single();
    expect(before.data?.printed_at ?? null).toBeNull();

    const asOwner = await ctx.owner.client.rpc("mark_comanda_void_printed" as never, { p_void_ids: [v.id] } as never);
    expect(asOwner.error).toBeNull();
    expect((asOwner.data as { marked: number }).marked).toBe(1);
  });

  it("ninguna llamada colgó", () => {
    const slow = [...ctx.viewerRes, ...ctx.cashierRes, ...ctx.ownerRes, ...ctx.anonRes].filter(([, o]) => o.kind === "timeout").map(([s, o]) => fmt(s, o));
    expect(slow).toEqual([]);
  });
});

describe("OPS-27 · entorno", () => {
  // En el job `rls` (con las keys locales) la matriz no se puede saltar en silencio.
  it.runIf(Boolean(process.env.CI && URL_ && SERVICE))("con las keys locales de CI, la matriz corre (DB_URL local y psql)", () => {
    expect({ dbUrlLocal: isLocal(DB_URL), psql: hasPsql }).toEqual({ dbUrlLocal: true, psql: true });
  });
});

describe("OPS-27 · clasificador", () => {
  it("permiso vs datos", () => {
    expect(classify({ error: { code: "42501", message: "x" } }).kind).toBe("denied");
    expect(classify({ error: { code: "P0001", message: "forbidden_role" } }).kind).toBe("denied");
    expect(classify({ error: { code: "42501", message: 'new row violates row-level security policy for table "x"' } }).kind).toBe("denied");
    expect(classify({ error: { code: "P0001", message: "sale_not_found" } }).kind).toBe("datos");
    expect(classify({ error: { code: "22P02", message: "invalid input syntax for type uuid" } }).kind).toBe("datos");
    expect(classify({ error: null }).kind).toBe("ok");
  });

  it("relleno por tipo", () => {
    const a = (t: string, n = "p_x", extra: Partial<Arg> = {}): Arg => ({ n, t, typtype: "b", cat: "S", enum1: null, ...extra });
    expect(dummyValue(a("uuid", "p_tenant"), "T")).toBe("T");
    expect(dummyValue(a("uuid"), "T")).toMatch(/^[0-9a-f-]{36}$/);
    expect(dummyValue(a("numeric(12,2)"), "T")).toBe(1);
    expect(dummyValue(a("jsonb"), "T")).toEqual({});
    expect(String(dummyValue(a("text", "p_reason"), "T")).length).toBeGreaterThan(10);
    expect(dummyValue(a("text[]", "p_x", { cat: "A" }), "T")).toEqual([]);
    expect(dummyValue(a("sale_status", "p_x", { typtype: "e", enum1: "open" }), "T")).toBe("open");
  });

  it("REAL_ARGS sólo nombra RPC del manifiesto", () => {
    const names = new Set(Object.keys(RPC_ROLE_MANIFEST).map((s) => s.split("(")[0]));
    for (const n of Object.keys(REAL_ARGS)) expect(names.has(n), n).toBe(true);
    // Sin entidades, el relleno queda como estaba.
    for (const f of Object.values(REAL_ARGS)) expect(f({})).toBeUndefined();
  });

  it("la marca cashier sólo va en RPC de manager u owner", () => {
    for (const [sig, e] of Object.entries(RPC_ROLE_MANIFEST)) if (e.cashier) expect(CASHIER_DENIED.has(e.min), sig).toBe(true);
  });

  it("el manifiesto usa sólo los roles conocidos", () => {
    const roles = new Set(["internal", "owner", "manager", "cashier", "member", "token"]);
    for (const [sig, e] of Object.entries(RPC_ROLE_MANIFEST)) {
      expect(roles.has(e.min), sig).toBe(true);
      if (e.viewer || e.owner || e.cashier || e.min === "member") expect((e.note ?? "").length > 5, `${sig}: una marca o un member lleva nota`).toBe(true);
    }
  });
});
