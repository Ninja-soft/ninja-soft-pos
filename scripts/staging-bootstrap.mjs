#!/usr/bin/env node
// =============================================================================
// scripts/staging-bootstrap.mjs (OPS-40)
//
// Deja un proyecto Supabase de STAGING listo desde cero, con el mismo esquema
// y las mismas Edge Functions que el repo. No crea el proyecto (eso lo decide
// y lo paga Lucas, ver docs/13-deployment.md §1.1): recibe el ref de uno que ya
// existe.
//
// Pasos, en orden:
//   1. supabase link --project-ref <ref>
//   2. control: supabase/.temp/project-ref quedó en <ref> (si no, corta)
//   3. supabase db push --linked                (todas las migraciones)
//   4. psql $STAGING_DB_URL: desprograma los pg_cron que llaman a una Edge o
//      nombran el host de prod (mismo SQL que scripts/db/unschedule-prod-crons.mjs:
//      varias migraciones traen la URL de producción fija). Va justo después
//      del push para que no le peguen a prod.
//   5. psql $STAGING_DB_URL -f supabase/seed.sql      (planes, flags, catálogos)
//   6. psql $STAGING_DB_URL -f supabase/seed-demo.sql (negocio "Demo Kiosco")
//   7. supabase functions deploy <fn> --project-ref <ref> por cada carpeta de
//      supabase/functions/ con index.ts (sin _shared); --no-verify-jwt sólo en
//      las públicas de [functions.*] de supabase/config.toml
//   8. lista los secrets de Edge a cargar (sólo nombres, nunca valores),
//      sacados de Deno.env.get("X") en supabase/functions/
//
// Guardarraíles:
//   * se niega si el ref es el de producción, si falta o si no tiene la forma
//     de un ref de Supabase (20 letras minúsculas);
//   * por defecto es DRY-RUN: imprime los comandos y no ejecuta nada. Sólo
//     ejecuta con --execute;
//   * con --execute exige STAGING_DB_URL y que su host sea el del ref (y no el
//     de prod). La URL nunca se imprime.
//
// Uso:
//   node scripts/staging-bootstrap.mjs --project-ref=<ref>             (dry-run)
//   node scripts/staging-bootstrap.mjs --project-ref=<ref> --dry-run   (idem)
//   SUPABASE_ACCESS_TOKEN=… SUPABASE_DB_PASSWORD=… STAGING_DB_URL=… \
//     node scripts/staging-bootstrap.mjs --project-ref=<ref> --execute
// =============================================================================
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfigPublic } from "./deploy-check.mjs";
import { SQL as UNSCHEDULE_PROD_CRONS_SQL } from "./db/unschedule-prod-crons.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FUNCTIONS_DIR = path.join(ROOT, "supabase", "functions");

/** Ref del proyecto de PRODUCCIÓN: este script nunca corre contra él. */
export const PROD_REF = "hrkditzrsavehnhngakb";

/** Forma de un ref de proyecto Supabase. */
export const REF_RE = /^[a-z]{20}$/;

/** Secrets que Supabase inyecta solo en toda Edge: no se cargan a mano. */
export const PLATFORM_SECRETS = Object.freeze([
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_URL",
]);

/**
 * Valida el ref. Devuelve el ref normalizado (trim) o lanza.
 * @param {unknown} ref
 */
export function validateProjectRef(ref) {
  const r = typeof ref === "string" ? ref.trim() : "";
  if (!r) throw new Error("staging-bootstrap: falta --project-ref=<ref>");
  if (r.toLowerCase() === PROD_REF) {
    throw new Error(`staging-bootstrap: ${PROD_REF} es PRODUCCIÓN; este script sólo corre contra staging`);
  }
  if (!REF_RE.test(r)) {
    throw new Error(`staging-bootstrap: ref inválido "${r}" (se esperan 20 letras minúsculas)`);
  }
  return r;
}

/**
 * Valida STAGING_DB_URL para --execute: host del ref y nunca el de prod.
 * Acepta db.<ref>.supabase.co y el pooler (usuario postgres.<ref>).
 * @param {string | undefined} url
 * @param {string} ref
 */
export function validateDbUrl(url, ref) {
  if (!url) throw new Error("staging-bootstrap: --execute exige STAGING_DB_URL (connection string del proyecto staging)");
  if (url.includes(PROD_REF)) throw new Error("staging-bootstrap: STAGING_DB_URL apunta a PRODUCCIÓN");
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error("staging-bootstrap: STAGING_DB_URL no es una URL válida");
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("staging-bootstrap: STAGING_DB_URL debe ser postgres://");
  // libpq acepta ?host= / ?hostaddr= / ?service= que pisan el host: fail closed.
  if (/[?&](host|hostaddr|service)=/i.test(u.search)) {
    throw new Error("staging-bootstrap: STAGING_DB_URL no puede traer host/hostaddr/service en la query");
  }
  const host = u.hostname.toLowerCase();
  const user = decodeURIComponent(u.username).toLowerCase();
  const direct = host === `db.${ref}.supabase.co`;
  const pooler = host.endsWith(".pooler.supabase.com") && user === `postgres.${ref}`;
  if (!direct && !pooler) {
    throw new Error(`staging-bootstrap: STAGING_DB_URL no es del proyecto ${ref}`);
  }
  return url;
}

/**
 * Edge Functions a desplegar: carpetas con index.ts, sin las que empiezan con
 * "_" (_shared). Ordenadas.
 * @param {{ name: string, isDir: boolean, hasIndex: boolean }[]} entries
 */
export function buildEdgeList(entries) {
  return entries
    .filter((e) => e.isDir && e.hasIndex && !e.name.startsWith("_") && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();
}

/** Lee supabase/functions/ del disco y arma la lista. */
export function readEdgeList(dir = FUNCTIONS_DIR) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).map((d) => ({
    name: d.name,
    isDir: d.isDirectory(),
    hasIndex: d.isDirectory() && fs.existsSync(path.join(dir, d.name, "index.ts")),
  }));
  return buildEdgeList(entries);
}

const ENV_GET_RE = /Deno\.env\.get\(\s*(?:"([A-Za-z_][A-Za-z0-9_]*)"|'([A-Za-z_][A-Za-z0-9_]*)'|([A-Za-z_$][A-Za-z0-9_$]*))\s*\)/g;
const CONST_RE = /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g;

/**
 * Secrets de Edge a partir del código: Deno.env.get("X") / ('X'), y
 * Deno.env.get(CONST) si CONST es un `const CONST = "X"` de algún archivo.
 * Devuelve nombres únicos y ordenados, separando los que provee Supabase.
 * `dynamic` lista los archivos que leen Deno.env.toObject() (nombres que no
 * se pueden sacar con un regex: revisar a mano).
 * @param {{ file: string, text: string }[]} sources
 */
export function extractEnvSecrets(sources) {
  const consts = new Map();
  for (const { text } of sources) {
    for (const m of text.matchAll(CONST_RE)) consts.set(m[1], m[2]);
  }
  const names = new Set();
  const unresolved = new Set();
  const dynamic = new Set();
  for (const { file, text } of sources) {
    for (const m of text.matchAll(ENV_GET_RE)) {
      const literal = m[1] ?? m[2];
      if (literal) names.add(literal);
      else if (consts.has(m[3])) names.add(consts.get(m[3]));
      else unresolved.add(`${file}: ${m[3]}`);
    }
    if (/Deno\.env\.toObject\(\)/.test(text)) dynamic.add(file);
  }
  const all = [...names].sort();
  return {
    toLoad: all.filter((n) => !PLATFORM_SECRETS.includes(n)),
    platform: all.filter((n) => PLATFORM_SECRETS.includes(n)),
    unresolved: [...unresolved].sort(),
    dynamic: [...dynamic].sort(),
  };
}

/** Lee todos los .ts de supabase/functions/ (incluye _shared). */
export function readFunctionSources(dir = FUNCTIONS_DIR) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk(p);
      } else if (/\.(ts|tsx|js|mjs)$/.test(e.name) && !/\.test\.ts$/.test(e.name)) {
        out.push({ file: path.relative(ROOT, p).split(path.sep).join("/"), text: fs.readFileSync(p, "utf8") });
      }
    }
  };
  walk(dir);
  return out;
}

const FN_NAME_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Pasos del bootstrap. `display` es lo que se imprime (sin la URL de la base).
 * @param {{ ref: string, functions: string[], publicFunctions: string[] }} opts
 */
export function buildPlan({ ref, functions, publicFunctions }) {
  const r = validateProjectRef(ref);
  const pub = new Set(publicFunctions);
  /** @type {{ title: string, kind: "cli" | "psql" | "check", args?: string[], file?: string, input?: string, display: string }[]} */
  const steps = [
    { title: "Linkear el repo al proyecto staging", kind: "cli", args: ["link", "--project-ref", r], display: `npx supabase link --project-ref ${r}` },
    { title: "Controlar que el link quedó en staging", kind: "check", display: `supabase/.temp/project-ref == ${r}` },
    { title: "Aplicar todas las migraciones", kind: "cli", args: ["db", "push", "--linked"], display: "npx supabase db push --linked" },
    {
      title: "Desprogramar pg_cron que llaman a Edge / al host de prod",
      kind: "psql",
      input: UNSCHEDULE_PROD_CRONS_SQL,
      display: 'psql "$STAGING_DB_URL" -At -f - < (SQL de scripts/db/unschedule-prod-crons.mjs)',
    },
    { title: "Seed base (planes, flags, catálogos)", kind: "psql", file: "supabase/seed.sql", display: 'psql "$STAGING_DB_URL" -v ON_ERROR_STOP=1 -f supabase/seed.sql' },
    { title: 'Seed demo (negocio "Demo Kiosco")', kind: "psql", file: "supabase/seed-demo.sql", display: 'psql "$STAGING_DB_URL" -v ON_ERROR_STOP=1 -f supabase/seed-demo.sql' },
  ];
  for (const fn of functions) {
    if (!FN_NAME_RE.test(fn)) throw new Error(`staging-bootstrap: nombre de Edge inválido "${fn}"`);
    const args = ["functions", "deploy", fn, "--project-ref", r];
    if (pub.has(fn)) args.push("--no-verify-jwt");
    steps.push({ title: `Deploy Edge ${fn}${pub.has(fn) ? " (pública)" : ""}`, kind: "cli", args, display: `npx supabase ${args.join(" ")}` });
  }
  return steps;
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  const out = { ref: undefined, execute: false, dryRun: false, help: false };
  for (const a of argv) {
    if (a.startsWith("--project-ref=")) out.ref = a.slice("--project-ref=".length);
    else if (a === "--execute") out.execute = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`staging-bootstrap: argumento desconocido ${a}`);
  }
  if (out.execute && out.dryRun) throw new Error("staging-bootstrap: --execute y --dry-run no van juntos");
  return out;
}

/** Texto de los secrets a cargar (sólo nombres). */
export function formatSecrets(s, ref) {
  const lines = [`Secrets de Edge a cargar en ${ref} (sólo nombres; valores de staging, nunca los de prod):`];
  for (const n of s.toLoad) lines.push(`  - ${n}`);
  lines.push("Provistos por Supabase (no se cargan):");
  for (const n of s.platform) lines.push(`  - ${n} (provisto por Supabase)`);
  if (s.unresolved.length) {
    lines.push("Lecturas con nombre no resuelto (revisar a mano):");
    for (const u of s.unresolved) lines.push(`  - ${u}`);
  }
  if (s.dynamic.length) {
    lines.push("Archivos que leen Deno.env.toObject() (pueden usar más variables opcionales, revisar a mano):");
    for (const f of s.dynamic) lines.push(`  - ${f}`);
  }
  lines.push(`Cargar con: npx supabase secrets set --project-ref ${ref} NOMBRE=valor …  (o el dashboard)`);
  return lines.join("\n");
}

function run(step, ref, dbUrl) {
  if (step.kind === "check") {
    const p = path.join(ROOT, "supabase", ".temp", "project-ref");
    const linked = fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim() : "";
    if (linked !== ref) throw new Error(`staging-bootstrap: el repo quedó linkeado a "${linked || "(nada)"}", no a ${ref}; corto`);
    return;
  }
  const win = process.platform === "win32";
  const r =
    step.kind === "cli"
      ? spawnSync(win ? "npx.cmd" : "npx", ["supabase", ...step.args], { cwd: ROOT, stdio: "inherit", shell: win })
      : spawnSync(
          "psql",
          [dbUrl, "-v", "ON_ERROR_STOP=1", ...(step.file ? ["-f", path.join(ROOT, step.file)] : ["-At", "-f", "-"])],
          { cwd: ROOT, stdio: step.input ? ["pipe", "inherit", "inherit"] : "inherit", input: step.input },
        );
  if (r.error) throw new Error(`staging-bootstrap: no se pudo ejecutar "${step.display}": ${r.error.message}`);
  if (r.status !== 0) throw new Error(`staging-bootstrap: "${step.display}" terminó con código ${r.status}`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Uso: node scripts/staging-bootstrap.mjs --project-ref=<ref> [--dry-run | --execute]");
    return;
  }
  const ref = validateProjectRef(args.ref);
  const functions = readEdgeList();
  const publicFunctions = parseConfigPublic(fs.readFileSync(path.join(ROOT, "supabase", "config.toml"), "utf8"));
  const steps = buildPlan({ ref, functions, publicFunctions });
  const secrets = extractEnvSecrets(readFunctionSources());
  const execute = args.execute;
  const dbUrl = execute ? validateDbUrl(process.env.STAGING_DB_URL, ref) : "";

  console.log(`staging-bootstrap · proyecto ${ref} · ${execute ? "EJECUTANDO" : "DRY-RUN (no ejecuta nada; --execute para correr)"}`);
  console.log(`${functions.length} Edge Functions (${functions.filter((f) => publicFunctions.includes(f)).length} públicas sin JWT)\n`);
  steps.forEach((s, i) => {
    console.log(`[${i + 1}/${steps.length}] ${s.title}\n    ${s.display}`);
    if (execute) run(s, ref, dbUrl);
  });
  console.log(`\n${formatSecrets(secrets, ref)}`);
  if (!execute) console.log("\nDry-run: no se ejecutó nada.");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
