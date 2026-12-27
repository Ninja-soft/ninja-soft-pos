// =============================================================================
// Barrido de superficie del Data API (SEC-49 · ADR-209). SÓLO Supabase LOCAL.
//
//   pnpm security:sweep                 (toma las variables de abajo o, si faltan,
//                                        `supabase status -o env`)
//   node scripts/security/surface-sweep.mjs --out-dir=tmp --concurrency=8 --strict
//
// Variables (las mismas del job `rls` de CI):
//   SUPABASE_TEST_URL / API_URL                  http://127.0.0.1:54321
//   SUPABASE_TEST_ANON_KEY / ANON_KEY
//   SUPABASE_TEST_SERVICE_KEY / SERVICE_ROLE_KEY (sólo para sembrar los negocios)
//   DB_URL                                       postgresql://…@127.0.0.1:54322/postgres
//
// Tres fases:
//   1. anon → cada función de `public` que anon puede ejecutar (pg_proc +
//      has_function_privilege), por /rest/v1/rpc/<fn>, con args null y con args
//      aleatorios. Se espera permiso denegado o un error controlado; lo que
//      responde 2xx se reporta (las de anon-allowlist.json, aparte).
//   2. anon → select y insert en cada tabla/vista de `public`. Se espera 0
//      filas o 401/403 (las de anon-public-tables.json, públicas por diseño,
//      aparte; un insert nunca se allowlistea).
//   3. ownerA → cada RPC de authenticated con p_tenant / p_*_id, con los IDs
//      del negocio B sembrado. Se espera error o vacío; si la respuesta trae la
//      marca de B es una fuga. Los helpers INVOKER de sweep-info-functions.json
//      (formatean sus args o leen con RLS) que responden van como info.
//   Efectos colaterales: conteo de filas por tabla antes y después de las fases
//   1-2 (todas las tablas) y de la fase 3 (filas con tenant_id = B).
//
// Escribe <out-dir>/surface-sweep.json y surface-sweep.md (tmp/ está en
// .gitignore). Informativo: sale 0 salvo que el guard rechace el destino (2),
// falle el armado (1) o --strict con hallazgos altos (1).
// GUARD DURO: se niega a correr si la API o la base no son localhost /
// 127.0.0.1 / ::1 / host.docker.internal, o si una key trae `ref` de proyecto.
// Crea datos (dos negocios, usuarios y lo que creen las RPCs): `pnpm db:reset`
// los limpia.
// =============================================================================
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

// -----------------------------------------------------------------------------
// Guard de destino
// -----------------------------------------------------------------------------

export const LOCAL_HOSTS = [
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "host.docker.internal",
];

/** true si el hostname es de la máquina local o del stack local de CI. */
export function isLocalHost(hostname) {
  return LOCAL_HOSTS.includes(String(hostname ?? "").toLowerCase());
}

/** Payload de un JWT (sin verificar) o null si no es un JWT. */
export function jwtPayload(token) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Lanza si algo no apunta al stack local. Las keys del stack local no llevan
 * `ref`; las de un proyecto hospedado sí: una key con `ref` se rechaza aunque
 * la URL parezca local (túnel, /etc/hosts).
 */
export function assertLocalTarget({ apiUrl, dbUrl, keys = [] }) {
  const check = (label, value, protocols) => {
    let u;
    try {
      u = new URL(String(value ?? ""));
    } catch {
      throw new Error(
        `[surface-sweep] ${label} inválida o vacía: me niego a correr.`,
      );
    }
    if (!protocols.includes(u.protocol))
      throw new Error(
        `[surface-sweep] ${label} con protocolo ${u.protocol}: me niego a correr.`,
      );
    if (!isLocalHost(u.hostname)) {
      throw new Error(
        `[surface-sweep] ${label} apunta a ${u.hostname}: sólo corre contra el Supabase local. NUNCA contra producción.`,
      );
    }
  };
  check("API URL", apiUrl, ["http:", "https:"]);
  check("DB_URL", dbUrl, ["postgres:", "postgresql:"]);
  for (const k of keys) {
    const p = jwtPayload(k);
    if (p && p.ref)
      throw new Error(
        `[surface-sweep] una key es del proyecto ${p.ref}: sólo se aceptan las keys del stack local.`,
      );
  }
}

/** Parsea la salida de `supabase status -o env` (KEY="valor" por línea). */
export function parseStatusEnv(text) {
  const out = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** Configuración desde variables (las de CI primero, después las de `supabase status`). */
export function resolveEnv(env) {
  return {
    apiUrl: env.SUPABASE_TEST_URL || env.API_URL || "",
    anonKey: env.SUPABASE_TEST_ANON_KEY || env.ANON_KEY || "",
    serviceKey: env.SUPABASE_TEST_SERVICE_KEY || env.SERVICE_ROLE_KEY || "",
    dbUrl: env.DB_URL || "",
  };
}

// -----------------------------------------------------------------------------
// Generación de argumentos
// -----------------------------------------------------------------------------

/** PRNG determinístico (mulberry32): mismo seed, mismos args. */
export function makeRng(seed = 49) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hex = (rng, n) =>
  Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join("");

/** UUID v4 con el PRNG. */
export function rngUuid(rng) {
  const variant = "89ab"[Math.floor(rng() * 4)];
  return `${hex(rng, 8)}-${hex(rng, 4)}-4${hex(rng, 3)}-${variant}${hex(rng, 3)}-${hex(rng, 12)}`;
}

/** Valor aleatorio para un tipo de Postgres (format_type). Tipos desconocidos → null. */
export function typedValue(type, rng) {
  const t = String(type ?? "")
    .trim()
    .toLowerCase();
  if (t.endsWith("[]")) return [typedValue(t.slice(0, -2), rng)];
  switch (t) {
    case "uuid":
      return rngUuid(rng);
    case "text":
    case "character varying":
    case "character":
    case "citext":
    case "name":
    case '"char"':
      return `sweep-${hex(rng, 6)}`;
    case "smallint":
    case "integer":
    case "bigint":
      return 1 + Math.floor(rng() * 1000);
    case "numeric":
    case "real":
    case "double precision":
      return Math.round(rng() * 100000) / 100;
    case "boolean":
      return rng() < 0.5;
    case "json":
    case "jsonb":
      return {};
    case "date":
      return "2026-01-15";
    case "timestamp with time zone":
    case "timestamp without time zone":
      return "2026-01-15T12:00:00Z";
    case "time without time zone":
    case "time with time zone":
      return "12:00:00";
    case "interval":
      return "1 hour";
    case "inet":
    case "cidr":
      return "127.0.0.1";
    case "bytea":
      return "\\x00";
    default:
      return null;
  }
}

/**
 * Body JSON para /rpc/<fn>: { nombre: valor } por cada argumento de entrada.
 * mode "null" → todo null; "random" → typedValue. `override(arg)` puede fijar
 * un valor (undefined = no fija). null si algún argumento no tiene nombre
 * (PostgREST no puede llamarla con args nombrados).
 */
export function buildArgs(
  args,
  { mode = "null", rng = makeRng(), override } = {},
) {
  const body = {};
  for (const a of args ?? []) {
    if (!a?.name) return null;
    const forced = override ? override(a) : undefined;
    body[a.name] =
      forced !== undefined
        ? forced
        : mode === "random"
          ? typedValue(a.type, rng)
          : null;
  }
  return body;
}

/** Parámetro que identifica un negocio o una entidad: p_tenant, p_tenant_id, p_*_id. */
export function isTargetParam(name) {
  return (
    /^p_tenant(_id)?$/.test(String(name ?? "")) ||
    /^p_[a-z0-9_]+_id$/.test(String(name ?? ""))
  );
}

/** Entidad de un parámetro: p_tenant → tenant, p_store_id → store, p_from_store_id → from_store. */
export function entityFor(name) {
  const n = String(name ?? "");
  if (/^p_tenant(_id)?$/.test(n)) return "tenant";
  const m = n.match(/^p_([a-z0-9_]+)_id$/);
  return m ? m[1] : null;
}

/**
 * ID del negocio B para un parámetro (o undefined): busca la entidad entera y
 * después su último tramo (p_from_store_id → store, p_parent_product_id → product).
 */
export function idForParam(name, idsB) {
  const e = entityFor(name);
  if (!e) return undefined;
  if (idsB[e]) return idsB[e];
  const last = e.split("_").pop();
  return idsB[last] ?? undefined;
}

// -----------------------------------------------------------------------------
// Clasificación de respuestas
// -----------------------------------------------------------------------------

/** Respuesta vacía: null, "", [], {}, false, 0 u objeto con todos los valores nulos. */
export function isEmptyBody(body) {
  if (
    body === null ||
    body === undefined ||
    body === "" ||
    body === false ||
    body === 0
  )
    return true;
  if (Array.isArray(body))
    return body.length === 0 || body.every((x) => isEmptyBody(x));
  if (typeof body === "object")
    return Object.values(body).every((v) => v === null || v === undefined);
  return false;
}

/** Error de negocio devuelto con 2xx: { ok: false }, { success: false }, { error: … }. */
export function isControlledError(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (body.ok === false || body.success === false) return true;
  if (body.error !== undefined && body.error !== null && body.error !== false)
    return true;
  return body.status === "error";
}

/**
 * Clase de una respuesta HTTP del Data API:
 *   denied (401/403/42501) · not_found (PGRST202) · error (otro 4xx/5xx) ·
 *   timeout (sin respuesta) · empty · controlled (error de negocio en 2xx) · data.
 */
export function classify(status, body) {
  if (!status) return "timeout";
  const code =
    body && typeof body === "object" && !Array.isArray(body)
      ? body.code
      : undefined;
  if (status === 401 || status === 403 || code === "42501") return "denied";
  if (status === 404 && code === "PGRST202") return "not_found";
  if (status >= 400) return "error";
  if (isEmptyBody(body)) return "empty";
  if (isControlledError(body)) return "controlled";
  return "data";
}

const ANSWERED = new Set(["data", "empty"]);
const SEV_RANK = {
  high: 4,
  medium: 3,
  review: 2,
  info: 1,
  allowlisted: 0,
  ok: -1,
};

/** Severidad de una RPC llamada por anon. */
export function anonRpcSeverity(fn, cls, allowlisted) {
  if (allowlisted) return "allowlisted";
  if (!ANSWERED.has(cls)) return "ok";
  if (fn.secdef) return "high";
  if (fn.volatility === "v") return "medium";
  return "info"; // INVOKER IMMUTABLE/STABLE: calcula con los permisos de anon.
}

/**
 * Severidad de una tabla para anon: filas visibles o insert aceptado.
 * `publicOps`: operaciones públicas por diseño de la tabla
 * (anon-public-tables.json). Sólo `select`: un insert aceptado siempre es high.
 */
export function anonTableSeverity(op, cls, publicOps = []) {
  if (cls === "data") {
    if (op === "insert") return "high";
    return publicOps.includes(op) ? "allowlisted" : "medium";
  }
  if (op === "insert" && cls === "empty") return "high"; // 201 sin cuerpo = insertó
  return "ok";
}

const PUBLIC_TABLE_OPS = new Set(["select"]);

/**
 * anon-public-tables.json → Map tabla → operaciones públicas. Falla con una
 * operación que no sea `select`, una entrada sin motivo o una tabla repetida.
 */
export function publicTablesMap(doc) {
  const out = new Map();
  for (const t of doc?.tables ?? []) {
    if (!t?.name || out.has(t.name))
      throw new Error(`anon-public-tables: tabla vacía o repetida (${t?.name})`);
    if (!Array.isArray(t.ops) || !t.ops.length)
      throw new Error(`anon-public-tables: ${t.name} sin ops`);
    for (const op of t.ops)
      if (!PUBLIC_TABLE_OPS.has(op))
        throw new Error(`anon-public-tables: ${t.name} op no permitida: ${op}`);
    if (!t.reason || t.reason.length < 10)
      throw new Error(`anon-public-tables: ${t.name} sin motivo`);
    out.set(t.name, t.ops);
  }
  return out;
}

const INFO_FN_KINDS = new Set(["pure_formatter", "invoker_rls_check"]);

/**
 * sweep-info-functions.json → Set de firmas que la fase 3 reporta como `info`
 * (SEC-49d · ADR-212). Falla con una clase desconocida, una entrada sin motivo
 * o una firma repetida.
 */
export function infoFunctionsSet(doc) {
  const out = new Set();
  for (const f of doc?.functions ?? []) {
    if (!f?.sig || out.has(f.sig))
      throw new Error(`sweep-info-functions: firma vacía o repetida (${f?.sig})`);
    if (!INFO_FN_KINDS.has(f.kind))
      throw new Error(`sweep-info-functions: ${f.sig} clase no permitida: ${f.kind}`);
    if (!f.reason || f.reason.length < 10)
      throw new Error(`sweep-info-functions: ${f.sig} sin motivo`);
    out.add(f.sig);
  }
  return out;
}

/**
 * Severidad de una RPC de ownerA con IDs del negocio B. `info`: la función
 * está en sweep-info-functions.json y es INVOKER (una DEFINER nunca baja de
 * review). La marca de B siempre es high.
 */
export function crossTenantSeverity(cls, leak, info = false) {
  if (leak) return "high";
  if (cls === "data") return info ? "info" : "review";
  return "ok";
}

/** La peor severidad de una lista. */
export function worst(list) {
  return list.reduce(
    (a, b) => ((SEV_RANK[b] ?? -1) > (SEV_RANK[a] ?? -1) ? b : a),
    "ok",
  );
}

/** Tablas cuyo conteo cambió entre dos fotos { tabla: filas }. */
export function diffCounts(before, after) {
  const out = [];
  for (const k of new Set([
    ...Object.keys(before ?? {}),
    ...Object.keys(after ?? {}),
  ])) {
    const b = Number(before?.[k] ?? 0);
    const a = Number(after?.[k] ?? 0);
    if (a !== b) out.push({ table: k, before: b, after: a });
  }
  return out.sort((x, y) => x.table.localeCompare(y.table));
}

/** Recorta un cuerpo para el reporte. */
export function sample(body, max = 240) {
  const s = typeof body === "string" ? body : JSON.stringify(body ?? null);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// -----------------------------------------------------------------------------
// Reporte
// -----------------------------------------------------------------------------

const countBy = (rows, f) =>
  rows.reduce((m, r) => ((m[f(r)] = (m[f(r)] ?? 0) + 1), m), {});
const mdCell = (s) =>
  String(s ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");

/** Markdown del reporte. */
export function renderMarkdown(report) {
  const L = [];
  const { meta, anonRpc, anonTables, crossTenant, sideEffects } = report;
  L.push("# Barrido de superficie del Data API (SEC-49)", "");
  L.push(
    `- Destino: \`${meta.apiUrl}\` (local) · ${meta.startedAt} · ${meta.durationSec} s`,
  );
  L.push(
    `- Fase 1 anon RPC: ${anonRpc.length} funciones · Fase 2 anon tablas: ${anonTables.length} · Fase 3 cross-tenant: ${crossTenant.length} RPCs`,
  );
  if (meta.warnings?.length)
    L.push(`- Avisos: ${meta.warnings.map(mdCell).join(" · ")}`);
  L.push("");

  const sevs = [...anonRpc, ...anonTables, ...crossTenant].map(
    (r) => r.severity,
  );
  const c = countBy(sevs, (s) => s);
  L.push("## Resumen", "", "| Severidad | Cantidad |", "|---|---|");
  for (const s of ["high", "medium", "review", "info", "allowlisted"])
    L.push(`| ${s} | ${c[s] ?? 0} |`);
  L.push("");

  const table = (title, rows, cols) => {
    L.push(`## ${title}`, "");
    if (!rows.length) {
      L.push("Ninguno.", "");
      return;
    }
    L.push(
      `| ${cols.map((x) => x[0]).join(" | ")} |`,
      `|${cols.map(() => "---").join("|")}|`,
    );
    for (const r of rows)
      L.push(`| ${cols.map((x) => mdCell(x[1](r))).join(" | ")} |`);
    L.push("");
  };
  const callCols = [
    ["Severidad", (r) => r.severity],
    ["Función", (r) => `\`${r.sig}\``],
    [
      "Resultados",
      (r) =>
        r.calls.map((x) => `${x.mode}: ${x.status} ${x.class}`).join(" · "),
    ],
    [
      "Muestra",
      (r) =>
        r.calls.find((x) => ANSWERED.has(x.class) || x.class === "controlled")
          ?.sample ?? "",
    ],
  ];
  table(
    "Fase 1 · RPCs que anon ejecuta y responden (no allowlisted)",
    anonRpc.filter((r) => ["high", "medium"].includes(r.severity)),
    callCols,
  );
  table(
    "Fase 2 · Tablas que anon lee o escribe (no allowlisted)",
    anonTables.filter((r) => !["ok", "allowlisted"].includes(r.severity)),
    [
      ["Severidad", (r) => r.severity],
      ["Tabla", (r) => `\`${r.name}\` (${r.kind})`],
      ["Operación", (r) => r.op],
      ["Resultado", (r) => `${r.status} ${r.class}`],
      ["Muestra", (r) => r.sample],
    ],
  );
  table(
    "Fase 3 · RPCs con IDs del negocio B que devuelven datos",
    crossTenant.filter((r) => !["ok", "info"].includes(r.severity)),
    [
      ["Severidad", (r) => r.severity],
      ["Función", (r) => `\`${r.sig}\``],
      ["Args de B", (r) => r.targetArgs.join(", ")],
      [
        "Resultado",
        (r) => `${r.status} ${r.class}${r.leak ? " · MARCA DE B" : ""}`,
      ],
      ["Muestra", (r) => r.sample],
    ],
  );
  table("Efectos colaterales (cambios de conteo por fase)", sideEffects, [
    ["Fase", (r) => r.phase],
    ["Tabla", (r) => `\`${r.table}\``],
    ["Antes", (r) => r.before],
    ["Después", (r) => r.after],
  ]);
  table(
    "Allowlisted (anon-allowlist.json: se espera que respondan)",
    anonRpc.filter((r) => r.severity === "allowlisted"),
    [
      ["Función", (r) => `\`${r.sig}\``],
      [
        "Resultados",
        (r) =>
          r.calls.map((x) => `${x.mode}: ${x.status} ${x.class}`).join(" · "),
      ],
    ],
  );
  table(
    "Tablas públicas por diseño (anon-public-tables.json: se espera que anon las lea)",
    anonTables.filter((r) => r.severity === "allowlisted"),
    [
      ["Tabla", (r) => `\`${r.name}\` (${r.kind})`],
      ["Operación", (r) => r.op],
      ["Resultado", (r) => `${r.status} ${r.class}`],
    ],
  );
  const info = anonRpc.filter((r) => r.severity === "info");
  L.push("## Info · helpers INVOKER inmutables/estables que anon ejecuta", "");
  L.push(
    info.length ? info.map((r) => `\`${r.name}\``).join(", ") : "Ninguno.",
    "",
  );
  const info3 = crossTenant.filter((r) => r.severity === "info");
  L.push(
    "## Info · fase 3, helpers INVOKER de sweep-info-functions.json que responden",
    "",
  );
  L.push(
    info3.length ? info3.map((r) => `\`${r.name}\``).join(", ") : "Ninguno.",
    "",
  );
  const byClass = (rows) =>
    Object.entries(
      countBy(
        rows.flatMap((r) => r.calls ?? [r]),
        (x) => x.class,
      ),
    )
      .map(([k, v]) => `${k}=${v}`)
      .join(" · ");
  L.push("## Clases de respuesta", "");
  L.push(
    `- Fase 1: ${byClass(anonRpc)}`,
    `- Fase 2: ${byClass(anonTables)}`,
    `- Fase 3: ${byClass(crossTenant)}`,
    "",
  );
  return L.join("\n");
}

// -----------------------------------------------------------------------------
// I/O (sólo corre como script)
// -----------------------------------------------------------------------------

const NOT_EXT =
  "not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')";

/** Funciones de `public` que `role` puede ejecutar, con sus args de entrada. */
export function functionsSql(role) {
  if (!["anon", "authenticated"].includes(role))
    throw new Error(`rol inválido: ${role}`);
  return `select coalesce(json_agg(json_build_object(
      'name', p.proname,
      'sig', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
      'secdef', p.prosecdef,
      'volatility', p.provolatile::text,
      'returns', format_type(p.prorettype, null),
      'args', (select coalesce(json_agg(json_build_object('name', a.n, 'type', format_type(a.t, null)) order by a.i), '[]'::json)
               from unnest(coalesce(p.proallargtypes, p.proargtypes::oid[]), p.proargmodes, p.proargnames)
                    with ordinality as a(t, m, n, i)
               where coalesce(a.m, 'i') in ('i', 'b', 'v'))
    ) order by p.proname, p.oid), '[]'::json)
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
    and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
    and has_function_privilege('${role}', p.oid, 'EXECUTE')
    and ${NOT_EXT};`;
}

const TABLES_SQL = `select coalesce(json_agg(json_build_object(
    'name', c.relname, 'kind', c.relkind::text, 'rls', c.relrowsecurity,
    'anon_insert', has_table_privilege('anon', c.oid, 'INSERT')
  ) order by c.relname), '[]'::json)
  from pg_class c
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
    and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e');`;

/** Conteo de filas por tabla; con `tenant`, sólo las filas de ese negocio. */
export function countsSql(tenant) {
  if (tenant && !/^[0-9a-f-]{36}$/i.test(tenant))
    throw new Error("tenant inválido");
  const where = tenant ? `where tenant_id = '${tenant}'` : "";
  const hasTenant = tenant
    ? "and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)"
    : "";
  return `select coalesce(json_object_agg(c.relname,
      (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from public.%I ${where.replace(/'/g, "''")}', c.relname), false, true, '')))[1]::text::bigint
    ), '{}'::json)
  from pg_class c
  where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' ${hasTenant};`;
}

function psqlJson(dbUrl, sql) {
  const out = execFileSync(
    "psql",
    [dbUrl, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-f", "-"],
    {
      encoding: "utf8",
      input: sql,
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  return JSON.parse(out.trim() || "null");
}

async function http(
  url,
  { method = "GET", headers = {}, body, timeoutMs = 15_000 } = {},
) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    let parsed = text;
    try {
      parsed = text === "" ? "" : JSON.parse(text);
    } catch {
      /* texto plano */
    }
    return { status: r.status, body: parsed, text, ms: Date.now() - t0 };
  } catch (e) {
    return {
      status: 0,
      body: String(e?.message ?? e),
      text: String(e?.message ?? e),
      ms: Date.now() - t0,
    };
  }
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

function loadConfig(env) {
  let cfg = resolveEnv(env);
  if (!cfg.apiUrl || !cfg.anonKey || !cfg.serviceKey || !cfg.dbUrl) {
    try {
      const st = parseStatusEnv(
        execFileSync("supabase", ["status", "-o", "env"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }),
      );
      const fromStatus = resolveEnv(st);
      cfg = Object.fromEntries(
        Object.entries(cfg).map(([k, v]) => [k, v || fromStatus[k]]),
      );
    } catch {
      /* sin CLI: el guard explica qué falta */
    }
  }
  return cfg;
}

async function seedTenants(cfg, stamp, warnings) {
  const { createClient } = await import("@supabase/supabase-js");
  const opts = { auth: { persistSession: false, autoRefreshToken: false } };
  const admin = createClient(cfg.apiUrl, cfg.serviceKey, opts);
  const marker = `sweepB-${stamp}`;
  const must = (label, { data, error }) => {
    if (error) throw new Error(`${label}: ${error.message}`);
    return data;
  };
  const tenants = must(
    "tenants",
    await admin
      .from("tenants")
      .insert([
        {
          name: `Sweep A ${stamp}`,
          slug: `sweep-a-${stamp}`,
          status: "active",
        },
        {
          name: `Negocio ${marker}`,
          slug: `sweep-b-${stamp}`,
          status: "active",
        },
      ])
      .select("id"),
  );
  const tenantA = tenants[0].id;
  const tenantB = tenants[1].id;

  // Todas las features habilitadas por addon en los dos negocios: se prueba el
  // aislamiento, no el gating por plan (igual que tests/integration/rls.test.ts).
  const feats = (await admin.from("features").select("key")).data ?? [];
  if (feats.length) {
    const { error } = await admin
      .from("subscription_addons")
      .insert(
        [tenantA, tenantB].flatMap((t) =>
          feats.map((f) => ({
            tenant_id: t,
            addon_key: f.key,
            status: "active",
            source: "granted",
          })),
        ),
      );
    if (error) warnings.push(`addons: ${error.message}`);
  }

  const PASSWORD = `Sweep-${stamp}-1234!`;
  const makeUser = async (email, tenantId, role) => {
    const u = must(
      `user ${email}`,
      await admin.auth.admin.createUser({
        email,
        password: PASSWORD,
        email_confirm: true,
        app_metadata: { current_tenant_id: tenantId },
      }),
    ).user;
    await admin
      .from("users")
      .upsert({ id: u.id, email, full_name: email.split("@")[0] });
    must(
      `tenant_users ${email}`,
      await admin
        .from("tenant_users")
        .insert({ tenant_id: tenantId, user_id: u.id, role, status: "active" }),
    );
    const client = createClient(cfg.apiUrl, cfg.anonKey, opts);
    const s = must(
      `login ${email}`,
      await client.auth.signInWithPassword({ email, password: PASSWORD }),
    );
    return { id: u.id, token: s.session.access_token };
  };
  const ownerA = await makeUser(
    `sweep-owner-a-${stamp}@test.local`,
    tenantA,
    "owner",
  );
  const ownerB = await makeUser(
    `sweep-owner-b-${stamp}@test.local`,
    tenantB,
    "owner",
  );

  const idsB = { tenant: tenantB, user: ownerB.id, owner: ownerB.id };
  const tryInsert = async (key, table, row) => {
    const { data, error } = await admin
      .from(table)
      .insert(row)
      .select("id")
      .single();
    if (error) warnings.push(`seed ${table}: ${error.message}`);
    else idsB[key] = data.id;
  };
  const existingStore = (
    await admin.from("stores").select("id").eq("tenant_id", tenantB).limit(1)
  ).data?.[0];
  if (existingStore) {
    idsB.store = existingStore.id;
    await admin
      .from("stores")
      .update({ name: `Local ${marker}` })
      .eq("id", existingStore.id);
  } else
    await tryInsert("store", "stores", {
      tenant_id: tenantB,
      name: `Local ${marker}`,
      is_default: true,
    });
  await tryInsert("product", "products", {
    tenant_id: tenantB,
    name: `Producto ${marker}`,
    price: 200,
  });
  await tryInsert("customer", "customers", {
    tenant_id: tenantB,
    name: `Cliente ${marker}`,
  });
  return { tenantA, tenantB, ownerA, idsB, marker };
}

async function main() {
  const t0 = Date.now();
  const argv = process.argv.slice(2);
  const opt = (k, d) =>
    argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
  const outDir = path.resolve(ROOT, opt("out-dir", "tmp"));
  const concurrency = Number(opt("concurrency", "8")) || 8;
  const strict = argv.includes("--strict");

  const cfg = loadConfig(process.env);
  try {
    assertLocalTarget({
      apiUrl: cfg.apiUrl,
      dbUrl: cfg.dbUrl,
      keys: [cfg.anonKey, cfg.serviceKey],
    });
    if (!cfg.anonKey || !cfg.serviceKey)
      throw new Error(
        "[surface-sweep] faltan ANON_KEY / SERVICE_ROLE_KEY del stack local.",
      );
    execFileSync("psql", ["--version"], { stdio: "ignore" });
  } catch (e) {
    console.error(
      e?.code === "ENOENT"
        ? "[surface-sweep] falta psql en el PATH."
        : e.message,
    );
    process.exit(2);
  }

  const base = cfg.apiUrl.replace(/\/+$/, "");
  const stamp = Math.random().toString(36).slice(2, 8);
  const warnings = [];
  const allow = new Set(
    JSON.parse(
      fs.readFileSync(
        path.join(ROOT, "supabase", "security", "anon-allowlist.json"),
        "utf8",
      ),
    ).functions.map((f) => f.sig),
  );
  const publicTables = publicTablesMap(
    JSON.parse(
      fs.readFileSync(
        path.join(ROOT, "supabase", "security", "anon-public-tables.json"),
        "utf8",
      ),
    ),
  );
  const infoFns = infoFunctionsSet(
    JSON.parse(
      fs.readFileSync(
        path.join(ROOT, "supabase", "security", "sweep-info-functions.json"),
        "utf8",
      ),
    ),
  );
  const tenantAllow = new Set(
    JSON.parse(
      fs.readFileSync(
        path.join(ROOT, "supabase", "security", "tenant-param-allowlist.json"),
        "utf8",
      ),
    ).functions.map((f) => f.sig),
  );
  const hdr = (token) => ({
    apikey: cfg.anonKey,
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  });
  const anonH = hdr(cfg.anonKey);

  const anonFns = psqlJson(cfg.dbUrl, functionsSql("anon"));
  const authFns = psqlJson(cfg.dbUrl, functionsSql("authenticated"));
  const tables = psqlJson(cfg.dbUrl, TABLES_SQL);
  console.log(
    `[surface-sweep] anon ejecuta ${anonFns.length} funciones · ${tables.length} tablas/vistas · authenticated ${authFns.length}`,
  );

  const sideEffects = [];
  const countsAll0 = psqlJson(cfg.dbUrl, countsSql());

  // Fase 1: RPCs de anon, con args null y aleatorios.
  const rng = makeRng(49);
  const anonRpc = await pool(anonFns, concurrency, async (fn) => {
    const calls = [];
    for (const mode of ["null", "random"]) {
      const body = buildArgs(fn.args, { mode, rng });
      if (body === null) {
        calls.push({
          mode,
          status: 0,
          class: "skipped",
          sample: "args sin nombre",
        });
        break;
      }
      const r = await http(
        `${base}/rest/v1/rpc/${encodeURIComponent(fn.name)}`,
        { method: "POST", headers: anonH, body },
      );
      calls.push({
        mode,
        status: r.status,
        class: classify(r.status, r.body),
        ms: r.ms,
        sample: sample(r.body),
      });
      if (!fn.args.length) break; // sin args: una sola llamada
    }
    const allowlisted = allow.has(fn.sig);
    const severity = worst(
      calls.map((c) => anonRpcSeverity(fn, c.class, allowlisted)),
    );
    return {
      name: fn.name,
      sig: fn.sig,
      secdef: fn.secdef,
      volatility: fn.volatility,
      allowlisted,
      severity,
      calls,
    };
  });

  // Fase 2: select / insert de anon en cada tabla/vista.
  const tableJobs = tables.flatMap((t) => [
    { t, op: "select" },
    ...(["r", "p"].includes(t.kind) || t.anon_insert
      ? [{ t, op: "insert" }]
      : []),
  ]);
  const anonTables = await pool(tableJobs, concurrency, async ({ t, op }) => {
    const url = `${base}/rest/v1/${encodeURIComponent(t.name)}`;
    const r =
      op === "select"
        ? await http(`${url}?select=*&limit=1`, { headers: anonH })
        : await http(url, {
            method: "POST",
            headers: { ...anonH, Prefer: "return=representation" },
            body: {},
          });
    const cls = classify(r.status, r.body);
    return {
      name: t.name,
      kind: t.kind,
      rls: t.rls,
      op,
      status: r.status,
      class: cls,
      severity: anonTableSeverity(op, cls, publicTables.get(t.name) ?? []),
      sample: sample(r.body),
    };
  });
  sideEffects.push(
    ...diffCounts(countsAll0, psqlJson(cfg.dbUrl, countsSql())).map((d) => ({
      phase: "anon (1-2)",
      ...d,
    })),
  );

  // Fase 3: ownerA con IDs del negocio B.
  let crossTenant = [];
  try {
    const seed = await seedTenants(cfg, stamp, warnings);
    const countsB0 = psqlJson(cfg.dbUrl, countsSql(seed.tenantB));
    const targets = authFns.filter((f) =>
      f.args.some((a) => isTargetParam(a.name)),
    );
    const ownerH = hdr(seed.ownerA.token);
    const rng3 = makeRng(4949);
    crossTenant = await pool(targets, concurrency, async (fn) => {
      const targetArgs = [];
      const body = buildArgs(fn.args, {
        mode: "random",
        rng: rng3,
        override: (a) => {
          if (!isTargetParam(a.name) || !["uuid", "text"].includes(a.type))
            return undefined;
          const id = idForParam(a.name, seed.idsB);
          targetArgs.push(id ? a.name : `${a.name}(aleatorio)`);
          return id;
        },
      });
      if (body === null)
        return {
          name: fn.name,
          sig: fn.sig,
          targetArgs,
          status: 0,
          class: "skipped",
          leak: false,
          severity: "ok",
          sample: "args sin nombre",
        };
      const r = await http(
        `${base}/rest/v1/rpc/${encodeURIComponent(fn.name)}`,
        { method: "POST", headers: ownerH, body },
      );
      const cls = classify(r.status, r.body);
      const leak =
        r.status >= 200 && r.status < 300 && r.text.includes(seed.marker);
      return {
        name: fn.name,
        sig: fn.sig,
        secdef: fn.secdef,
        tenantParamAllowlisted: tenantAllow.has(fn.sig),
        targetArgs,
        status: r.status,
        class: cls,
        leak,
        severity: crossTenantSeverity(
          cls,
          leak,
          infoFns.has(fn.sig) && !fn.secdef,
        ),
        ms: r.ms,
        sample: sample(r.body),
      };
    });
    sideEffects.push(
      ...diffCounts(countsB0, psqlJson(cfg.dbUrl, countsSql(seed.tenantB))).map(
        (d) => ({ phase: "cross-tenant (3, filas de B)", ...d }),
      ),
    );
  } catch (e) {
    warnings.push(`fase 3 no corrió: ${e.message}`);
  }

  const report = {
    meta: {
      apiUrl: base,
      startedAt: new Date(t0).toISOString(),
      durationSec: Math.round((Date.now() - t0) / 1000),
      stamp,
      warnings,
    },
    anonRpc,
    anonTables,
    crossTenant,
    sideEffects,
  };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "surface-sweep.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  const md = renderMarkdown(report);
  fs.writeFileSync(path.join(outDir, "surface-sweep.md"), md + "\n");
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");

  const all = [...anonRpc, ...anonTables, ...crossTenant];
  const n = countBy(all, (r) => r.severity);
  console.log(
    `[surface-sweep] ${report.meta.durationSec} s · high=${n.high ?? 0} medium=${n.medium ?? 0} review=${n.review ?? 0} info=${n.info ?? 0} allowlisted=${n.allowlisted ?? 0} · efectos=${sideEffects.length}`,
  );
  console.log(
    `[surface-sweep] reporte: ${path.relative(ROOT, path.join(outDir, "surface-sweep.md"))}`,
  );
  for (const w of warnings) console.warn(`[surface-sweep] aviso: ${w}`);
  if (strict && (n.high ?? 0) > 0) process.exit(1);
}

const self = fileURLToPath(import.meta.url);
const isMain = (() => {
  try {
    const a = fs.realpathSync(process.argv[1] ?? "");
    const b = fs.realpathSync(self);
    return process.platform === "win32"
      ? a.toLowerCase() === b.toLowerCase()
      : a === b;
  } catch {
    return false;
  }
})();
if (isMain) {
  main().catch((e) => {
    console.error(`[surface-sweep] ${e?.stack ?? e}`);
    process.exit(1);
  });
}
