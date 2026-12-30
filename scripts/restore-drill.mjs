#!/usr/bin/env node
// =============================================================================
// scripts/restore-drill.mjs (OPS-29, ADR-227)
//
// Simulacro de backup y restore contra el Supabase LOCAL (CI o dev con Docker).
// Nunca toca producción: todo pasa por `docker exec` al contenedor
// supabase_db_<project_id> del daemon local; no acepta URLs ni credenciales.
//
//   1. pg_dump -Fc de la base `postgres` (con el seed demo ya cargado).
//   2. createdb restore_drill en el mismo Postgres y pg_restore del dump.
//   3. Verificación origen vs. restaurada:
//        - conteos de la doc (tenants, sales, payments, cash_shifts,
//          stock_movements, audit_logs, con su max(fecha));
//        - conteo + md5 del contenido de TODAS las tablas (salvo cron.*);
//        - huella del esquema: funciones, policies, triggers, índices,
//          constraints, RLS por tabla y grants;
//        - supabase_migrations.schema_migrations igual y deploy-check
//          --applied contra la restaurada con 0 pendientes y 0 errores;
//        - audit_chain_verify de cada negocio (ok y mismos números);
//        - RLS en acción: dueña demo / usuario ajeno / anon ven lo mismo en las
//          dos bases, la dueña ve sus ventas y el ajeno y anon no ven nada.
//   4. Tiempos (dump, restore, verificación) y resultado en Markdown: a
//      $GITHUB_STEP_SUMMARY si existe y a tmp/restore-drill.{md,json}.
//   5. Borra restore_drill y el dump (salvo --keep).
//
// Uso: node scripts/restore-drill.mjs [--keep]
//      (después de `pnpm db:start` y `pnpm db:seed:demo`; en CI:
//      .github/workflows/restore-drill.yml)
// Sale con 1 si algún chequeo falla, 2 si no pudo correr.
// =============================================================================
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isLocalDockerHost } from "./seed-demo.mjs";
import { run as deployCheck } from "./deploy-check.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SRC_DB = "postgres";
export const DST_DB = "restore_drill";
const DUMP = "/tmp/restore-drill.dump";
export const DEMO_TENANT = "d0000000-0000-4000-8000-000000000001";
const DEMO_OWNER = "d0000000-0000-4000-8000-0000000000a1";
const STRANGER = "00000000-0000-4000-8000-00000000d71f";

// Esquemas que no se comparan: los del sistema y `cron` (pg_cron sólo vive en
// la base `postgres`; en restore_drill su extensión no se puede crear).
export const SKIP_SCHEMAS = ["pg_catalog", "information_schema", "pg_toast", "cron"];

// Errores de pg_restore esperables al restaurar en otra base del mismo cluster.
// Todo lo demás hace fallar el simulacro.
// Si una función o tabla propia no se restaura por esto, igual lo agarra la
// comparación de tablas y de esquema.
export const EXPECTED_RESTORE_ERRORS = [
  /ERROR: {2}can only create extension in database postgres[\s\S]*pg_cron/,
  /ERROR: {2}schema "cron" does not exist/,
  /ERROR: {2}extension "pg_cron" does not exist/,
  // OPS-52: desde Postgres 17 pg_dump también emite el setval() de las
  // secuencias de pg_cron (cron.jobid_seq, cron.runid_seq).
  /ERROR: {2}relation "cron\.[a-z_]+" does not exist/,
];

/** Separa los errores de pg_restore en esperados e inesperados. */
export function classifyRestoreErrors(stderr) {
  const blocks = [];
  for (const line of String(stderr ?? "").split(/\r?\n/)) {
    if (/^pg_restore: error:/.test(line)) blocks.push(line);
    else if (blocks.length && /^(Command was:|DETAIL:|HINT:|LINE \d+:|\s)/.test(line)) {
      blocks[blocks.length - 1] += `\n${line}`;
    }
  }
  const real = blocks.filter((b) => !/^pg_restore: error: could not execute query: $/.test(b));
  const expected = real.filter((b) => EXPECTED_RESTORE_ERRORS.some((re) => re.test(b)));
  const unexpected = real.filter((b) => !expected.includes(b));
  return { expected, unexpected };
}

/** Líneas "clave|valor…" → Map. */
export function parseRows(text) {
  const out = new Map();
  for (const l of String(text ?? "").split(/\r?\n/)) {
    if (!l.trim()) continue;
    const i = l.indexOf("|");
    if (i < 0) out.set(l.trim(), "");
    else out.set(l.slice(0, i), l.slice(i + 1));
  }
  return out;
}

/** Diferencias entre dos Map (origen vs. restaurada). */
export function diffMaps(a, b) {
  const diffs = [];
  for (const [k, v] of a) {
    if (!b.has(k)) diffs.push({ key: k, src: v, dst: "(falta)" });
    else if (b.get(k) !== v) diffs.push({ key: k, src: v, dst: b.get(k) });
  }
  for (const [k, v] of b) if (!a.has(k)) diffs.push({ key: k, src: "(falta)", dst: v });
  return diffs;
}

function projectId() {
  const toml = fs.readFileSync(path.join(ROOT, "supabase", "config.toml"), "utf8");
  const m = toml.match(/^\s*project_id\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error("project_id no encontrado en supabase/config.toml");
  return m[1];
}

/**
 * Guardarraíl: sólo el daemon Docker de esta máquina.
 * @param {Record<string, string | undefined>} [env]
 */
export function assertLocalDocker(env = process.env) {
  if (env.DOCKER_CONTEXT && env.DOCKER_CONTEXT !== "default") {
    throw new Error(`restore-drill: DOCKER_CONTEXT=${env.DOCKER_CONTEXT}; sólo el contexto default (daemon local)`);
  }
  if (!isLocalDockerHost(env.DOCKER_HOST)) {
    throw new Error("restore-drill: DOCKER_HOST no es local; sólo el daemon de esta máquina");
  }
}

/** El endpoint real del CLI (contexto actual, incluso desde ~/.docker/config.json). */
export function isLocalDockerEndpoint(host) {
  return Boolean(host) && isLocalDockerHost(host);
}

function assertLocalDockerEndpoint() {
  const r = spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { encoding: "utf8" });
  const host = (r.stdout ?? "").trim();
  if (r.status !== 0 || !isLocalDockerEndpoint(host)) {
    throw new Error(`restore-drill: el contexto de Docker no apunta al daemon local (${host || r.stderr?.trim() || "?"})`);
  }
}

let CONTAINER = "";
const PGUSER = "supabase_admin";

function dockerExec(args, input) {
  const r = spawnSync(
    "docker",
    ["exec", ...(input != null ? ["-i"] : []), "-e", "PGPASSWORD=postgres", CONTAINER, ...args],
    { input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (r.error) throw new Error(`docker exec: ${r.error.message}`);
  return r;
}

/** psql dentro del contenedor (host 127.0.0.1 del propio contenedor). */
function psql(db, sql, { stop = true } = {}) {
  const r = dockerExec(
    ["psql", "-X", "-q", "-t", "-A", "-h", "127.0.0.1", "-U", PGUSER, "-d", db, "-v", `ON_ERROR_STOP=${stop ? 1 : 0}`, "-f", "-"],
    sql,
  );
  if (stop && r.status !== 0) throw new Error(`psql (${db}) terminó con ${r.status}:\n${r.stderr}`);
  return r;
}
const q = (db, sql) => psql(db, sql).stdout;

// ---------------------------------------------------------------------------
// Consultas de verificación (se corren igual en las dos bases)
// ---------------------------------------------------------------------------
export const DOC_COUNTS_SQL = `
select 'tenants|' || count(*) || '|' || coalesce(max(created_at)::text, '') from public.tenants
union all select 'sales|' || count(*) || '|' || coalesce(max(created_at)::text, '') from public.sales
union all select 'payments|' || count(*) || '|' || coalesce(max(created_at)::text, '') from public.payments
union all select 'cash_shifts|' || count(*) || '|' || coalesce(max(opened_at)::text, '') from public.cash_shifts
union all select 'stock_movements|' || count(*) || '|' || coalesce(max(created_at)::text, '') from public.stock_movements
union all select 'audit_logs|' || count(*) || '|' || coalesce(max(created_at)::text, '') from public.audit_logs;
`;

const skipList = SKIP_SCHEMAS.map((s) => `'${s}'`).join(", ");

const TABLES_SQL = `
select n.nspname || '.' || c.relname
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind in ('r', 'p')
   and n.nspname not in (${skipList})
   and n.nspname not like 'pg_temp%' and n.nspname not like 'pg_toast_temp%'
   and not (n.nspname = 'public' and c.relname = '_restore_drill_paused_jobs')
   -- Tablas propias de una extensión (p. ej. net._http_response de pg_net):
   -- pg_dump no copia sus filas salvo que la extensión las marque con
   -- pg_extension_config_dump; son colas / caché, no datos del negocio.
   and not exists (
     select 1 from pg_depend d join pg_extension e on e.oid = d.refobjid
      where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'
        and not (c.oid = any (coalesce(e.extconfig, '{}'::oid[]))))
 order by 1;
`;

function quoteIdent(s) {
  return `"${s.replace(/"/g, '""')}"`;
}

/** count + md5 del contenido de cada tabla (ordenado por el texto de la fila). */
export function tableDigestSql(tables) {
  return (
    tables
      .map((t) => {
        const [schema, ...rest] = t.split(".");
        const rel = `${quoteIdent(schema)}.${quoteIdent(rest.join("."))}`;
        return `select '${t.replace(/'/g, "''")}|' || count(*) || '|' || md5(coalesce(string_agg(x::text, E'\\n' order by x::text collate "C"), '')) from ${rel} x`;
      })
      .join("\nunion all ") + ";\n"
  );
}

// Huella del esquema, una fila por objeto: "tipo:clave|definición en base64".
// search_path fijo: regclass, pg_get_*def y las vistas se imprimen calificados
// igual en las dos bases, aunque difiera el search_path por base.
const b64 = (expr) => `translate(encode(convert_to(${expr}, 'UTF8'), 'base64'), E'\\n', '')`;
export const SCHEMA_SQL = `
set search_path = pg_catalog;
select case when exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
            then 'extfunction:' else 'function:' end || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')|'
       || ${b64("p.prosecdef::text || '|' || coalesce((select string_agg(a::text, ',' order by a::text collate \"C\") from unnest(p.proacl) a), '') || '|' || pg_get_functiondef(p.oid)")}
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname not in (${skipList}) and p.prokind in ('f', 'p')
union all
select 'policy:' || schemaname || '.' || tablename || '.' || policyname || '|'
       || ${b64("permissive || '|' || roles::text || '|' || cmd || '|' || coalesce(qual, '') || '|' || coalesce(with_check, '')")}
  from pg_policies where schemaname not in (${skipList})
union all
select 'trigger:' || t.tgrelid::regclass::text || '.' || t.tgname || '|' || ${b64("t.tgenabled::text || '|' || pg_get_triggerdef(t.oid)")}
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
 where not t.tgisinternal and n.nspname not in (${skipList})
union all
select 'index:' || schemaname || '.' || indexname || '|' || ${b64("indexdef")}
  from pg_indexes where schemaname not in (${skipList})
union all
select 'constraint:' || c.conrelid::regclass::text || '.' || c.conname || '|' || ${b64("pg_get_constraintdef(c.oid)")}
  from pg_constraint c join pg_namespace n on n.oid = c.connamespace
 where n.nspname not in (${skipList}) and c.conrelid <> 0
union all
select 'rls:' || n.nspname || '.' || c.relname || '|' || c.relrowsecurity::text || ',' || c.relforcerowsecurity::text
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind in ('r', 'p') and n.nspname not in (${skipList})
union all
select 'grant:' || grantee || ':' || table_schema || '.' || table_name || ':' || privilege_type || '|'
  from information_schema.role_table_grants
 where table_schema not in (${skipList}) and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')
union all
select 'view:' || v.schemaname || '.' || v.viewname || '|' || ${b64(`(select string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod), ', ' order by a.attnum) from pg_attribute a where a.attrelid = (quote_ident(v.schemaname) || '.' || quote_ident(v.viewname))::regclass and a.attnum > 0 and not a.attisdropped) || E'\\n' || v.definition`)}
  from pg_views v where v.schemaname not in (${skipList})
union all
select 'extension:' || extname || '|' || extversion from pg_extension where extname <> 'pg_cron';
`;

/** Filas de SCHEMA_SQL → resumen por tipo (cuántos objetos). */
export function schemaKinds(rows) {
  const out = {};
  for (const k of rows.keys()) {
    const kind = k.slice(0, k.indexOf(":"));
    out[kind] = (out[kind] ?? 0) + 1;
  }
  return out;
}

/**
 * Las expresiones (CHECK, WHEN de triggers, vistas, policies) se guardan como
 * árbol y se vuelven a imprimir: al restaurar, `(a AND b) AND c` vuelve como
 * `a AND b AND c`. Sin paréntesis ni espacios se comparan los operandos y
 * operadores, que es lo que importa.
 */
export function normalizeDef(kind, def) {
  if (!["constraint", "trigger", "view", "policy"].includes(kind)) return def;
  // Fuera de los literales '...': se sacan paréntesis y espacios; adentro, nada.
  const squash = (txt) =>
    txt
      .split(/('(?:[^']|'')*')/)
      .map((part, i) => (i % 2 ? part : part.replace(/[()\s]+/g, "")))
      .join("");
  // En las vistas, Postgres también agrega o saca alias `AS x` en las ramas de
  // un UNION; los nombres y tipos de columna de la vista van en la primera
  // línea de la definición y se comparan tal cual.
  if (kind === "view") {
    const nl = def.indexOf("\n");
    const cols = nl < 0 ? def : def.slice(0, nl);
    const body = nl < 0 ? "" : def.slice(nl + 1);
    return `${cols}\n${squash(body.replace(/\s+AS\s+"?[A-Za-z_][\w$]*"?/g, ""))}`;
  }
  return squash(def);
}

/** Primer tramo distinto entre dos textos (para el reporte). */
export function firstDifference(a, b, ctx = 60) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - ctx);
  return { at: i, src: a.slice(from, i + ctx), dst: b.slice(from, i + ctx) };
}

// ALTER DATABASE … SET (pg_dump no los copia: van con la base, no con el dump).
// Sólo los nombres: los valores pueden ser secretos.
const DB_SETTINGS_SQL = (db) => `
select coalesce(r.rolname, '(todos)') || '|' ||
       (select string_agg(split_part(c, '=', 1), ',' order by c) from unnest(s.setconfig) c)
  from pg_db_role_setting s
  join pg_database d on d.oid = s.setdatabase
  left join pg_roles r on r.oid = s.setrole
 where d.datname = '${db}'
 order by 1;
`;

const MIGRATIONS_SQL = `select version || ' ' || coalesce(name, '') from supabase_migrations.schema_migrations order by version;`;

const AUDIT_SQL = `
begin;
set local request.jwt.claims to '{"role":"service_role"}';
select t.id || '|' || (v ->> 'ok') || '|checked=' || coalesce(v ->> 'checked', '') || '|last_seq=' || coalesce(v ->> 'last_seq', '')
       || '|head_seq=' || coalesce(v ->> 'head_seq', '') || '|unsealed=' || coalesce(v ->> 'unsealed', '')
       || '|issues=' || jsonb_array_length(coalesce(v -> 'issues', '[]'::jsonb))
  from public.tenants t
 cross join lateral public.audit_chain_verify(t.id) v
 order by t.id;
rollback;
`;

const RLS_TABLES = ["tenants", "sales", "payments", "products", "customers", "cash_shifts", "stock_movements", "audit_logs"];

function rlsAsSql(label, role, claims) {
  const counts = RLS_TABLES.map((t) => `select '${label}.${t}|' || count(*) from public.${t}`).join("\nunion all ");
  return `begin;
set local request.jwt.claims to '${claims.replace(/'/g, "''")}';
set local role ${role};
${counts};
rollback;
`;
}

export const OWNER_CLAIMS = JSON.stringify({
  sub: DEMO_OWNER,
  role: "authenticated",
  aud: "authenticated",
  email: "owner@demo.ninjasoft.local",
  app_metadata: { provider: "email", current_tenant_id: DEMO_TENANT },
});
const STRANGER_CLAIMS = JSON.stringify({ sub: STRANGER, role: "authenticated", aud: "authenticated", app_metadata: {} });

/** Visibilidad por rol. anon sin grant → "denied" (también vale como aislado). */
function rlsProbe(db) {
  const rows = new Map();
  for (const [k, v] of parseRows(q(db, rlsAsSql("owner", "authenticated", OWNER_CLAIMS)))) rows.set(k, v);
  for (const [k, v] of parseRows(q(db, rlsAsSql("stranger", "authenticated", STRANGER_CLAIMS)))) rows.set(k, v);
  for (const t of RLS_TABLES) {
    const r = psql(
      db,
      `begin;\nset local request.jwt.claims to '{"role":"anon"}';\nset local role anon;\nselect 'anon.${t}|' || count(*) from public.${t};\nrollback;\n`,
      { stop: false },
    );
    const got = parseRows(r.stdout).get(`anon.${t}`);
    rows.set(`anon.${t}`, got ?? (/permission denied/i.test(r.stderr) ? "denied" : `error: ${r.stderr.trim().split("\n")[0]}`));
  }
  return rows;
}

/** Reglas de RLS sobre el resultado de rlsProbe (por base). */
export function rlsViolations(rows) {
  const out = [];
  const n = (k) => Number(rows.get(k));
  if (!(n("owner.sales") > 0)) out.push(`la dueña demo no ve sus ventas (owner.sales=${rows.get("owner.sales")})`);
  if (!(n("owner.tenants") >= 1)) out.push(`la dueña demo no ve su negocio (owner.tenants=${rows.get("owner.tenants")})`);
  for (const t of RLS_TABLES) {
    const s = rows.get(`stranger.${t}`);
    if (s !== "0") out.push(`usuario ajeno ve ${t} (${s})`);
    const a = rows.get(`anon.${t}`);
    if (a !== "0" && a !== "denied") out.push(`anon ve ${t} (${a})`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Corrida
// ---------------------------------------------------------------------------
function timed(fn) {
  const t = process.hrtime.bigint();
  const value = fn();
  return { value, ms: Number((process.hrtime.bigint() - t) / 1_000_000n) };
}

const fmt = (ms) => `${(ms / 1000).toFixed(1)} s`;

export function renderMarkdown(res) {
  const L = [];
  L.push(`## Simulacro de backup y restore (OPS-29)`);
  L.push("");
  L.push(`Resultado: **${res.ok ? "OK" : "FALLA"}** · base local \`${SRC_DB}\` → \`${DST_DB}\` (mismo Postgres, datos del seed demo; nunca prod)`);
  L.push("");
  L.push("| Etapa | Tiempo |");
  L.push("|---|---|");
  L.push(`| pg_dump -Fc (${(res.dumpBytes / 1024 / 1024).toFixed(1)} MiB) | ${fmt(res.times.dump)} |`);
  L.push(`| createdb + pg_restore | ${fmt(res.times.restore)} |`);
  L.push(`| Verificación | ${fmt(res.times.verify)} |`);
  L.push(`| **Total** | **${fmt(res.times.dump + res.times.restore + res.times.verify)}** |`);
  L.push("");
  L.push("| Chequeo | Resultado | Detalle |");
  L.push("|---|---|---|");
  for (const c of res.checks) L.push(`| ${c.name} | ${c.ok ? "OK" : "FALLA"} | ${String(c.detail).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
  for (const i of res.infos ?? []) L.push(`| ${i.name} | INFO | ${String(i.detail).replace(/\|/g, "\\|")} |`);
  L.push("");
  L.push("### Conteos de la doc (origen = restaurada)");
  L.push("");
  L.push("| Tabla | Filas | Máx. fecha |");
  L.push("|---|---|---|");
  for (const [k, v] of res.docCounts) {
    const [n, max] = v.split("|");
    L.push(`| ${k} | ${n} | ${max || "-"} |`);
  }
  if (res.restoreErrors.expected.length) {
    L.push("");
    L.push(`<details><summary>Errores esperados de pg_restore (${res.restoreErrors.expected.length}, pg_cron)</summary>`);
    L.push("");
    L.push("```");
    for (const e of res.restoreErrors.expected) L.push(e);
    L.push("```");
    L.push("</details>");
  }
  for (const c of res.checks.filter((x) => !x.ok && x.diffs?.length)) {
    L.push("");
    L.push(`### Diferencias: ${c.name}`);
    L.push("");
    L.push("```");
    for (const d of c.diffs.slice(0, 50)) L.push(typeof d === "string" ? d : `${d.key}: origen=${d.src} restaurada=${d.dst}`);
    L.push("```");
  }
  return L.join("\n") + "\n";
}

const PAUSE_CRON_SQL = `
do $p$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    create table if not exists public._restore_drill_paused_jobs (jobid bigint primary key);
    insert into public._restore_drill_paused_jobs select jobid from cron.job where active on conflict do nothing;
    update cron.job set active = false where active;
  end if;
end $p$;
`;
const RESUME_CRON_SQL = `
do $p$ begin
  if to_regclass('public._restore_drill_paused_jobs') is not null then
    update cron.job set active = true where jobid in (select jobid from public._restore_drill_paused_jobs);
    drop table public._restore_drill_paused_jobs;
  end if;
end $p$;
`;

async function drill(st) {
  const keep = process.argv.includes("--keep");
  assertLocalDocker();
  assertLocalDockerEndpoint();
  CONTAINER = `supabase_db_${projectId()}`;
  const checks = st.checks;
  const infos = st.infos;
  const check = (name, ok, detail, diffs) => {
    checks.push({ name, ok, detail, diffs });
    console.log(`[restore-drill] ${ok ? "OK   " : "FALLA"} ${name}: ${detail}`);
  };

  psql(SRC_DB, `drop database if exists ${DST_DB} with (force);`);
  // Los jobs SQL de pg_cron (p. ej. audit-chain-seal cada 5 min) escriben en
  // el origen: se pausan mientras dura el simulacro para que origen y dump no
  // se separen. La tabla de pausa se crea antes del dump y se ignora abajo.
  psql(SRC_DB, PAUSE_CRON_SQL);
  st.cronPaused = true;

  // 1) Dump
  const dump = timed(() => dockerExec(["pg_dump", "-h", "127.0.0.1", "-U", PGUSER, "-d", SRC_DB, "-Fc", "-f", DUMP]));
  if (dump.value.status !== 0) throw new Error(`pg_dump falló:\n${dump.value.stderr}`);
  const dumpBytes = Number(dockerExec(["stat", "-c", "%s", DUMP]).stdout.trim()) || 0;
  st.dumpBytes = dumpBytes;
  st.times.dump = dump.ms;
  console.log(`[restore-drill] dump ${dumpBytes} bytes en ${fmt(dump.ms)}`);

  // 2) Restore en una base nueva del mismo cluster
  const restore = timed(() => {
    // Misma codificación y collation que la base de origen (template0).
    const [enc, coll, ctype] = q(SRC_DB, `select pg_encoding_to_char(encoding) || '|' || datcollate || '|' || datctype from pg_database where datname = '${SRC_DB}';`)
      .trim()
      .split("|");
    psql(SRC_DB, `create database ${DST_DB} template template0 encoding '${enc}' lc_collate '${coll}' lc_ctype '${ctype}';`);
    return dockerExec(["pg_restore", "-h", "127.0.0.1", "-U", PGUSER, "-d", DST_DB, DUMP]);
  });
  const restoreErrors = classifyRestoreErrors(restore.value.stderr);
  st.restoreErrors = restoreErrors;
  st.times.restore = restore.ms;
  console.log(`[restore-drill] restore en ${fmt(restore.ms)} (pg_restore exit ${restore.value.status})`);
  // Salida distinta de 0 sin ningún error reconocido (proceso cortado, error
  // del archivador): también es falla.
  const exitUnexplained = restore.value.status !== 0 && restoreErrors.expected.length === 0 && restoreErrors.unexpected.length === 0;
  if (exitUnexplained) restoreErrors.unexpected.push(`pg_restore salió con ${restore.value.status} sin errores reconocibles:\n${restore.value.stderr.slice(-2000)}`);
  check(
    "pg_restore sin errores inesperados",
    restoreErrors.unexpected.length === 0,
    `${restoreErrors.unexpected.length} inesperados, ${restoreErrors.expected.length} esperados (pg_cron sólo vive en la base postgres)`,
    restoreErrors.unexpected,
  );

  // 3) Verificación
  let docCounts = new Map();
  const verify = timed(() => {
    // 3a. Conteos de la doc
    docCounts = parseRows(q(SRC_DB, DOC_COUNTS_SQL));
    const docDiff = diffMaps(docCounts, parseRows(q(DST_DB, DOC_COUNTS_SQL)));
    check("Conteos de la doc", docDiff.length === 0, docDiff.length ? `${docDiff.length} distintos` : [...docCounts].map(([k, v]) => `${k}=${v.split("|")[0]}`).join(", "), docDiff);
    if (!(Number(docCounts.get("sales")?.split("|")[0]) > 0)) check("Hay datos del seed demo", false, "sales = 0: ¿corrió pnpm db:seed:demo?");

    // 3b. Todas las tablas: conteo + md5 del contenido
    const tables = q(SRC_DB, TABLES_SQL).split(/\r?\n/).filter(Boolean);
    const digestSql = tableDigestSql(tables);
    const srcT = parseRows(q(SRC_DB, digestSql));
    const dstTables = q(DST_DB, TABLES_SQL).split(/\r?\n/).filter(Boolean);
    const missing = tables.filter((t) => !dstTables.includes(t));
    const dstT = parseRows(q(DST_DB, tableDigestSql(dstTables)));
    const tDiff = diffMaps(srcT, dstT);
    const rows = [...srcT.values()].reduce((s, v) => s + Number(v.split("|")[0]), 0);
    check(
      "Todas las tablas (filas + md5)",
      tDiff.length === 0,
      tDiff.length ? `${tDiff.length} tablas distintas (${missing.length} faltan)` : `${tables.length} tablas, ${rows} filas idénticas`,
      tDiff,
    );

    // 3c. Huella del esquema
    const srcSchema = parseRows(q(SRC_DB, SCHEMA_SQL));
    const dstSchema = parseRows(q(DST_DB, SCHEMA_SQL));
    const decode = (v) => (v && v !== "(falta)" ? Buffer.from(v, "base64").toString("utf8") : String(v));
    const raw = diffMaps(srcSchema, dstSchema);
    const isExt = (d) => d.key.startsWith("extfunction:");
    const normalized = [];
    const sDiff = [];
    for (const d of raw.filter((x) => !isExt(x))) {
      const kind = d.key.slice(0, d.key.indexOf(":"));
      if (d.src === "(falta)" || d.dst === "(falta)" || kind === "extension" || kind === "rls" || kind === "grant") {
        sDiff.push(d);
        continue;
      }
      const a = decode(d.src);
      const b = decode(d.dst);
      if (normalizeDef(kind, a) === normalizeDef(kind, b)) {
        normalized.push(d.key);
        continue;
      }
      const f = firstDifference(a, b);
      sDiff.push({ key: d.key, src: `…${f.src}…`, dst: `…${f.dst}…` });
    }
    const extDiff = raw.filter(isExt).map((d) => {
      const a = decode(d.src).split("|")[0];
      const b = decode(d.dst).split("|")[0];
      return `${d.key} (security definer: origen=${a}, restaurada=${b})`;
    });
    infos.push({
      name: "Funciones de extensiones distintas (no viajan en el dump)",
      detail: extDiff.length ? extDiff.join("; ") : "ninguna",
      diffs: extDiff,
    });
    if (normalized.length) {
      infos.push({
        name: "Expresiones iguales salvo paréntesis (re-impresión de Postgres)",
        detail: `${normalized.length}: ${normalized.slice(0, 20).join(", ")}${normalized.length > 20 ? "…" : ""}`,
      });
    }
    const kinds = schemaKinds(srcSchema);
    const rlsOn = [...srcSchema].filter(([k, v]) => k.startsWith("rls:public.") && v.startsWith("true")).length;
    check(
      "Esquema (funciones, policies, triggers, índices, constraints, RLS, grants, vistas, extensiones)",
      sDiff.length === 0,
      sDiff.length
        ? `${sDiff.length} objetos distintos`
        : Object.entries(kinds).map(([k, n]) => `${k}=${n}`).join(", ") + `; RLS activa en ${rlsOn} tablas de public`,
      sDiff,
    );

    // 3c'. Configuración por base (informativo: un restore real la toma del
    // proyecto nuevo, no del dump).
    const srcSet = parseRows(q(SRC_DB, DB_SETTINGS_SQL(SRC_DB)));
    const dstSet = parseRows(q(SRC_DB, DB_SETTINGS_SQL(DST_DB)));
    const setDiff = diffMaps(srcSet, dstSet);
    infos.push({
      name: "ALTER DATABASE … SET (no viaja en el dump)",
      detail: srcSet.size ? [...srcSet].map(([k, v]) => `${k}: ${v}`).join("; ") : "la base de origen no tiene",
      diffs: setDiff,
    });

    // 3d. Historial de migraciones + deploy-check --applied
    const srcM = q(SRC_DB, MIGRATIONS_SQL).trim();
    const dstM = q(DST_DB, MIGRATIONS_SQL).trim();
    check("schema_migrations igual", srcM === dstM, `${dstM.split(/\r?\n/).filter(Boolean).length} versiones`);
    return { dstM };
  });

  const t3 = process.hrtime.bigint();
  const appliedFile = path.join(ROOT, "tmp", "restore-drill-applied.txt");
  fs.mkdirSync(path.dirname(appliedFile), { recursive: true });
  fs.writeFileSync(appliedFile, verify.value.dstM + "\n");
  const dc = await deployCheck(["node", "deploy-check", `--applied=${appliedFile}`], ROOT);
  const dcErrors = dc.findings.filter((f) => f.severity === "error");
  check(
    "deploy-check --applied (restaurada)",
    dc.plan && dc.plan.pending.length === 0 && dcErrors.length === 0,
    `última ${dc.plan?.lastApplied}, ${dc.plan?.pending.length} pendientes, ${dcErrors.length} errores`,
    [...(dc.plan?.pending ?? []), ...dcErrors.map((f) => `${f.code} ${f.object}: ${f.detail}`)],
  );

  // 3e. Cadena de auditoría
  const srcA = parseRows(q(SRC_DB, AUDIT_SQL));
  const dstA = parseRows(q(DST_DB, AUDIT_SQL));
  const aDiff = diffMaps(srcA, dstA);
  const notOk = [...dstA].filter(([, v]) => !v.startsWith("true|")).map(([k, v]) => `${k}: ${v}`);
  const demo = dstA.get(DEMO_TENANT);
  check(
    "audit_chain_verify (todos los negocios)",
    aDiff.length === 0 && notOk.length === 0 && Boolean(demo),
    `${dstA.size} negocios ok; demo: ${demo ?? "(no está)"}`,
    [...aDiff, ...notOk],
  );

  // 3f. RLS en acción
  const srcR = rlsProbe(SRC_DB);
  const dstR = rlsProbe(DST_DB);
  const rDiff = diffMaps(srcR, dstR);
  const rViol = rlsViolations(dstR);
  check(
    "RLS en acción (dueña / ajeno / anon)",
    rDiff.length === 0 && rViol.length === 0,
    `dueña ve ${dstR.get("owner.sales")} ventas y ${dstR.get("owner.audit_logs")} audit_logs; ajeno 0; anon ${dstR.get("anon.sales")}`,
    [...rDiff, ...rViol],
  );
  st.times.verify = verify.ms + Number((process.hrtime.bigint() - t3) / 1_000_000n);
  st.docCounts = docCounts;

  if (!keep) {
    psql(SRC_DB, `drop database if exists ${DST_DB} with (force);`);
    dockerExec(["rm", "-f", DUMP]);
  }
}

/** Corre el simulacro y SIEMPRE deja el reporte (también si se cortó a mitad). */
async function main() {
  const st = {
    checks: [],
    infos: [],
    times: { dump: 0, restore: 0, verify: 0 },
    dumpBytes: 0,
    docCounts: new Map(),
    restoreErrors: { expected: [], unexpected: [] },
    cronPaused: false,
    error: null,
  };
  try {
    await drill(st);
  } catch (e) {
    st.error = e instanceof Error ? e.message : String(e);
    console.error(st.error);
  } finally {
    if (st.cronPaused) {
      try {
        psql(SRC_DB, RESUME_CRON_SQL);
      } catch (e) {
        console.error(`no se pudieron reactivar los jobs de pg_cron: ${e instanceof Error ? e.message : e}`);
      }
    }
  }
  if (st.error) st.checks.push({ name: "El simulacro terminó", ok: false, detail: st.error.split("\n")[0] });
  const res = { ok: !st.error && st.checks.every((c) => c.ok), date: new Date().toISOString(), ...st };
  const md = renderMarkdown(res);
  fs.mkdirSync(path.join(ROOT, "tmp"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "tmp", "restore-drill.md"), md);
  fs.writeFileSync(
    path.join(ROOT, "tmp", "restore-drill.json"),
    JSON.stringify({ ...res, docCounts: Object.fromEntries(res.docCounts) }, null, 2),
  );
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log(md);
  return st.error ? 2 : res.ok ? 0 : 1;
}

function isMain() {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(2);
    });
}
