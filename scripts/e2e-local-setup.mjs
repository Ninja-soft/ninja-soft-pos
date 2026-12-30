#!/usr/bin/env node
// =============================================================================
// scripts/e2e-local-setup.mjs (OPS-17, ADR-221)
//
// Deja listo el suite E2E (tests/e2e) contra el Supabase LOCAL:
//   1. lee las claves del stack local (`supabase status -o env`, o API_URL /
//      ANON_KEY / SERVICE_ROLE_KEY / DB_URL si ya están en el ambiente);
//   2. aplica supabase/seed-e2e.sql (tenant "NinjaSoft QA local");
//   3. corre scripts/e2e-session.mjs (magic link admin + verify) con el owner QA
//      y, desde OPS-28, con el encargado y el solo lectura del mismo negocio
//      (E2E_MANAGER_* / E2E_VIEWER_*, tests/e2e/permisos-roles.spec.ts);
//   4. exporta E2E_* (+ NEXT_PUBLIC_SUPABASE_* locales para el build) a
//      $GITHUB_ENV en CI o a un .env/.ps1 temporal en la máquina.
//
// Guardarraíl: aborta si la API o la base no son 127.0.0.1 / localhost. Nunca
// contra prod. No imprime tokens (en CI además los enmascara).
//
// Uso: pnpm db:start && pnpm e2e:local
// =============================================================================
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isLocalUrl, runSeed } from "./seed-demo.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SEED_E2E_FILE = path.join(ROOT, "supabase", "seed-e2e.sql");

export const QA_TENANT_ID = "e2e00000-0000-4000-8000-000000000001";
export const QA_OWNER_EMAIL = "qa-owner@e2e.ninjasoft.local";
// OPS-28: personal del mismo negocio para el spec de permisos por rol.
export const QA_ROLE_EMAILS = {
  MANAGER: "qa-manager@e2e.ninjasoft.local",
  VIEWER: "qa-viewer@e2e.ninjasoft.local",
};
export const QA_CUSTOMER_NAME = "E2E Cliente QA";

/**
 * Parsea la salida de `supabase status -o env` (KEY="valor" por línea).
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseStatusEnv(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.trim().match(/^([A-Z][A-Z0-9_]*)=(?:"(.*)"|'(.*)'|(.*))$/);
    if (m) out[m[1]] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return out;
}

/**
 * Valida el guardarraíl y arma la configuración del stack local. Lanza si la
 * API o la base (si viene) no son locales, o si falta alguna clave.
 * @param {Record<string, string | undefined>} vars
 */
export function resolveLocalStack(vars) {
  const apiUrl = (vars.API_URL ?? "").replace(/\/$/, "");
  const dbUrl = vars.DB_URL ?? "";
  if (!apiUrl) throw new Error("e2e-local: falta API_URL (¿corriste `pnpm db:start`?)");
  if (!isLocalUrl(apiUrl)) {
    throw new Error(`e2e-local: la API no es local (${safeHost(apiUrl)}); sólo 127.0.0.1 / localhost`);
  }
  if (dbUrl && !isLocalUrl(dbUrl)) {
    throw new Error(`e2e-local: la base no es local (${safeHost(dbUrl)}); sólo 127.0.0.1 / localhost`);
  }
  const anonKey = vars.ANON_KEY ?? "";
  const serviceKey = vars.SERVICE_ROLE_KEY ?? "";
  if (!anonKey || !serviceKey) throw new Error("e2e-local: faltan ANON_KEY / SERVICE_ROLE_KEY del stack local");
  return { apiUrl, dbUrl, anonKey, serviceKey };
}

function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return "<url inválida>";
  }
}

/**
 * Formatea las variables para $GITHUB_ENV (KEY=valor), bash o PowerShell.
 * @param {Record<string, string>} vars
 * @param {"github" | "sh" | "ps1"} kind
 */
export function formatEnv(vars, kind) {
  for (const [k, v] of Object.entries(vars)) {
    if (/[\r\n']/.test(v)) throw new Error(`e2e-local: valor inválido para ${k}`);
  }
  const entries = Object.entries(vars);
  if (kind === "github") return entries.map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
  if (kind === "ps1") return entries.map(([k, v]) => `$env:${k} = '${v}'`).join("\r\n") + "\r\n";
  return entries.map(([k, v]) => `export ${k}='${v}'`).join("\n") + "\n";
}

/** Claims del JWT sin verificar la firma (sólo para el guardarraíl de tenant). */
export function jwtClaims(token) {
  const part = String(token).split(".")[1];
  if (!part) throw new Error("e2e-local: el access token no es un JWT");
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

function readStatus(env) {
  if (env.API_URL && env.ANON_KEY && env.SERVICE_ROLE_KEY) {
    return { API_URL: env.API_URL, ANON_KEY: env.ANON_KEY, SERVICE_ROLE_KEY: env.SERVICE_ROLE_KEY, DB_URL: env.DB_URL ?? "" };
  }
  const shell = process.platform === "win32";
  for (const [cmd, args] of [
    ["supabase", ["status", "-o", "env"]],
    ["npx", ["supabase", "status", "-o", "env"]],
  ]) {
    const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", shell });
    if (!r.error && r.status === 0 && r.stdout) return parseStatusEnv(r.stdout);
  }
  throw new Error("e2e-local: `supabase status -o env` falló (¿está levantado el stack local?)");
}

function runSession(stack, email = QA_OWNER_EMAIL) {
  const env = { ...process.env };
  // Una sesión vieja (por ejemplo la de prod) no tiene que pisar la local.
  for (const k of ["E2E_SUPABASE_REF", "E2E_ACCESS_TOKEN", "E2E_REFRESH_TOKEN"]) delete env[k];
  Object.assign(env, {
    SUPABASE_URL: stack.apiUrl,
    NEXT_PUBLIC_SUPABASE_URL: stack.apiUrl,
    SUPABASE_SERVICE_ROLE_KEY: stack.serviceKey,
    SUPABASE_ANON_KEY: stack.anonKey,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: stack.anonKey,
    E2E_EMAIL: email,
    E2E_QA_TENANT_ID: QA_TENANT_ID,
  });
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "e2e-session.mjs")], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });
  if (r.status !== 0) {
    throw new Error(`e2e-local: e2e-session.mjs falló (${email})\n${r.stderr ?? ""}`);
  }
  const file = path.join(tmpdir(), "ninjapos-e2e-session.env");
  /** @type {Record<string, string>} */
  const vars = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^export ([A-Z0-9_]+)='(.*)'$/);
    if (m) vars[m[1]] = m[2];
  }
  // Los archivos de e2e-session.mjs ya no hacen falta: no dejar tokens sueltos.
  for (const f of [file, path.join(tmpdir(), "ninjapos-e2e-session.ps1")]) fs.rmSync(f, { force: true });
  return vars;
}

function assertQaTenant(accessToken) {
  const tenant = jwtClaims(accessToken ?? "").app_metadata?.current_tenant_id;
  if (tenant !== QA_TENANT_ID) {
    throw new Error("e2e-local: la sesión no pertenece al tenant QA local: abortado");
  }
}

export function main(env = process.env) {
  const stack = resolveLocalStack(readStatus(env));
  // runSeed revalida que la base sea local (DB_URL) o usa docker exec.
  const summary = runSeed(
    { ...env, DATABASE_URL: "", DB_URL: stack.dbUrl, SUPABASE_TEST_URL: stack.apiUrl },
    { file: SEED_E2E_FILE, marker: "seed_e2e ", label: "seed-e2e" },
  );
  console.log("[e2e-local] seed:", JSON.stringify(summary));

  const session = runSession(stack);
  assertQaTenant(session.E2E_ACCESS_TOKEN);
  // OPS-28: una sesión por rol (encargado y solo lectura), mismo guardarraíl.
  /** @type {Record<string, string>} */
  const roleVars = {};
  for (const [prefix, email] of Object.entries(QA_ROLE_EMAILS)) {
    const s = runSession(stack, email);
    assertQaTenant(s.E2E_ACCESS_TOKEN);
    roleVars[`E2E_${prefix}_ACCESS_TOKEN`] = s.E2E_ACCESS_TOKEN;
    roleVars[`E2E_${prefix}_REFRESH_TOKEN`] = s.E2E_REFRESH_TOKEN;
  }

  const vars = {
    E2E_ACCESS_TOKEN: session.E2E_ACCESS_TOKEN,
    E2E_REFRESH_TOKEN: session.E2E_REFRESH_TOKEN,
    E2E_SUPABASE_REF: session.E2E_SUPABASE_REF,
    E2E_QA_TENANT_ID: QA_TENANT_ID,
    E2E_CUSTOMER_NAME: QA_CUSTOMER_NAME,
    ...roleVars,
    NEXT_PUBLIC_SUPABASE_URL: stack.apiUrl,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: stack.anonKey,
  };

  if (env.GITHUB_ENV) {
    // Enmascara los tokens en el log de Actions antes de exportarlos.
    for (const [k, v] of Object.entries(vars)) {
      if (/_(ACCESS|REFRESH)_TOKEN$/.test(k)) console.log(`::add-mask::${v}`);
    }
    fs.appendFileSync(env.GITHUB_ENV, formatEnv(vars, "github"));
    console.log(`[e2e-local] sesión del tenant QA exportada a $GITHUB_ENV (${Object.keys(vars).join(", ")})`);
    return;
  }
  const shPath = path.join(tmpdir(), "ninjapos-e2e-local.env");
  const psPath = path.join(tmpdir(), "ninjapos-e2e-local.ps1");
  fs.writeFileSync(shPath, formatEnv(vars, "sh"), { mode: 0o600 });
  fs.writeFileSync(psPath, formatEnv(vars, "ps1"), { mode: 0o600 });
  console.log("[e2e-local] sesión del tenant QA lista (se consume: regenerala antes de cada corrida completa):");
  console.log(`  bash:       source "${shPath}"`);
  console.log(`  PowerShell: . "${psPath}"`);
}

function isMain() {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
