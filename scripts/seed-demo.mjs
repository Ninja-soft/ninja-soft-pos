#!/usr/bin/env node
// =============================================================================
// scripts/seed-demo.mjs (OPS-16, ADR-218)
//
// Aplica supabase/seed-demo.sql (negocio "Demo Kiosco") contra el Supabase
// LOCAL. Idempotente: correrlo de nuevo no duplica nada.
//
// Base de datos, en este orden:
//   1. DATABASE_URL o DB_URL (la que deja `supabase status -o env`) con psql;
//   2. sin URL o sin psql: `docker exec` al contenedor supabase_db_<project_id>.
// Guardarraíl: se niega a correr si la URL de la base (o SUPABASE_TEST_URL, si
// está definida) no apunta a 127.0.0.1 / localhost. Nunca contra prod.
//
// Uso: pnpm db:seed:demo   (después de pnpm db:start o pnpm db:reset)
// =============================================================================
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SEED_FILE = path.join(ROOT, "supabase", "seed-demo.sql");
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * true si la URL (postgres:// o http://) apunta a la máquina local.
 * @param {string | undefined | null} url
 */
export function isLocalUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    // libpq acepta ?host= / ?hostaddr= / ?service= que pisan el host de la
    // URL: cualquier parámetro en la query se rechaza (fail closed).
    if (u.search !== "") return false;
    return LOCAL_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Resuelve contra qué base correr y valida el guardarraíl. Lanza si alguna URL
 * definida no es local.
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveTarget(env = process.env) {
  const dbUrl = env.DATABASE_URL || env.DB_URL || "";
  if (dbUrl && !isLocalUrl(dbUrl)) {
    throw new Error(
      `seed-demo: la base no es local (${redact(dbUrl)}); sólo 127.0.0.1 / localhost`,
    );
  }
  if (env.SUPABASE_TEST_URL && !isLocalUrl(env.SUPABASE_TEST_URL)) {
    throw new Error(
      `seed-demo: SUPABASE_TEST_URL no es local (${env.SUPABASE_TEST_URL}); sólo 127.0.0.1 / localhost`,
    );
  }
  if (
    !dbUrl &&
    env.DOCKER_CONTEXT &&
    env.DOCKER_CONTEXT !== "default"
  ) {
    throw new Error(
      `seed-demo: DOCKER_CONTEXT=${env.DOCKER_CONTEXT}; sólo el contexto default (daemon local)`,
    );
  }
  if (!dbUrl && !isLocalDockerHost(env.DOCKER_HOST)) {
    throw new Error(
      `seed-demo: DOCKER_HOST no es local (${redact(env.DOCKER_HOST ?? "")}); sólo el daemon de esta máquina`,
    );
  }
  return dbUrl ? { kind: "url", url: dbUrl } : { kind: "docker" };
}

/**
 * Sin DOCKER_HOST (socket por defecto), unix:// o npipe:// es el daemon local;
 * tcp:// sólo si apunta a 127.0.0.1 / localhost.
 * @param {string | undefined} dockerHost
 */
export function isLocalDockerHost(dockerHost) {
  if (!dockerHost) return true;
  if (/^(unix|npipe):\/\//i.test(dockerHost)) return true;
  try {
    return LOCAL_HOSTS.has(new URL(dockerHost).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function redact(url) {
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    u.search = "";
    return u.toString();
  } catch {
    return "<url inválida>";
  }
}

function projectId() {
  const toml = fs.readFileSync(
    path.join(ROOT, "supabase", "config.toml"),
    "utf8",
  );
  const m = toml.match(/^\s*project_id\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error("project_id no encontrado en supabase/config.toml");
  return m[1];
}

function hasPsql() {
  const r = spawnSync("psql", ["--version"], { stdio: "ignore" });
  return !r.error && r.status === 0;
}

/**
 * Ambiente de psql sin variables PG* (PGHOSTADDR, PGSERVICE…): libpq las
 * aplica encima de la URI y podrían desviar la conexión validada como local.
 * @param {Record<string, string | undefined>} [env]
 */
export function psqlEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => !/^PG/i.test(k)),
  );
}

const PSQL_ARGS = ["-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-f", "-"];

/**
 * Aplica un SQL de seed (por defecto el demo) y devuelve el JSON de la línea de
 * resumen que empieza con `marker` (o null). OPS-17 lo reusa para seed-e2e.sql.
 * @param {Record<string, string | undefined>} [env]
 * @param {{ file?: string, marker?: string, label?: string }} [opts]
 */
export function runSeed(env = process.env, opts = {}) {
  const { file = SEED_FILE, marker = "seed_demo ", label = "seed-demo" } = opts;
  const sql = fs.readFileSync(file, "utf8");
  const line = runSql(sql, env, label)
    .split(/\r?\n/)
    .find((l) => l.startsWith(marker));
  return line ? JSON.parse(line.slice(marker.length)) : null;
}

/**
 * Corre un SQL contra la base LOCAL (mismo guardarraíl y mismo camino psql /
 * docker que runSeed) y devuelve el stdout. OPS-44 lo usa para los EXPLAIN.
 * @param {string} sql
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [label]
 */
export function runSql(sql, env = process.env, label = "seed-demo") {
  return runSqlFull(sql, env, label).stdout;
}

/**
 * Igual que runSql pero devuelve también el stderr (los NOTICE de psql).
 * OPS-67 lo usa para los planes anidados de auto_explain.
 * @param {string} sql
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [label]
 * @returns {{ stdout: string, stderr: string }}
 */
export function runSqlFull(sql, env = process.env, label = "seed-demo") {
  const target = resolveTarget(env);
  const r =
    target.kind === "url" && hasPsql()
      ? spawnSync("psql", [target.url, ...PSQL_ARGS], {
          input: sql,
          encoding: "utf8",
          env: psqlEnv(),
        })
      : spawnSync(
          "docker",
          [
            "exec",
            "-i",
            `supabase_db_${projectId()}`,
            "psql",
            "-U",
            "postgres",
            "-d",
            "postgres",
            ...PSQL_ARGS,
          ],
          { input: sql, encoding: "utf8" },
        );
  if (r.error)
    throw new Error(
      `${label}: no se pudo ejecutar psql/docker: ${r.error.message}`,
    );
  if (r.status !== 0) {
    throw new Error(
      `${label}: psql terminó con código ${r.status}\n${r.stderr ?? ""}`,
    );
  }
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function isMain() {
  try {
    return (
      fs.realpathSync(process.argv[1] ?? "") ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const summary = runSeed();
    console.log("[seed-demo] listo:", JSON.stringify(summary));
    console.log(
      "[seed-demo] usuarios: owner|manager|cashier|viewer@demo.ninjasoft.local · password Demo-ninja-1234!",
    );
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
