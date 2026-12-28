// @vitest-environment node
// scripts/deploy-check.mjs --summary (SEC-68 · ADR-239): la salida que va a
// logs, resúmenes e issues de un repo público lleva sólo códigos y conteos,
// nunca nombres de migraciones, Edge Functions, lints ni objetos.
import { describe, it, expect, beforeAll } from "vitest";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

type Finding = { code: string; severity: string; object: string; detail: string };
type Res = { findings: Finding[]; advisors?: Record<string, number> | null };
type Mod = {
  PUBLIC_FUNCTIONS: string[];
  summarize: (res: Res) => { status: string; errors: number; warnings: number; codes: string[]; line: string };
  publicError: (e: unknown) => string;
};

const ROOT = path.resolve(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "deploy-check.mjs");
let mod: Mod;

beforeAll(async () => {
  mod = (await import(/* @vite-ignore */ pathToFileURL(SCRIPT).href)) as Mod;
});

const sample: Res = {
  findings: [
    { code: "M3", severity: "error", object: "20270101000000_secret_table.sql", detail: "no aplicada y más vieja que 20270102000000" },
    { code: "R1", severity: "error", object: "hidden_fn", detail: "desplegada sin JWT y no está en la lista pública" },
    { code: "A1", severity: "error", object: "anon_security_definer_function_executable", detail: "20 > umbral 19: public.leaky_rpc" },
    { code: "A1", severity: "error", object: "function_search_path_mutable", detail: "1 > umbral 0: public.other_fn" },
    { code: "R3", severity: "warn", object: "mp_webhook", detail: "está en el repo pero no desplegada" },
  ],
  advisors: { anon_security_definer_function_executable: 20, function_search_path_mutable: 1, rls_disabled_in_public: 2 },
};

describe("deploy-check --summary", () => {
  it("cuenta por código y suma los lints de advisors", () => {
    const s = mod.summarize(sample);
    expect(s.status).toBe("FAIL");
    expect(s.errors).toBe(4);
    expect(s.warnings).toBe(1);
    expect(s.codes).toEqual(["A1: 2", "M3: 1", "R1: 1", "R3: 1", "ADV-security: 23"]);
    expect(s.line).toBe("deploy-check: FAIL · errores: 4 · avisos: 1 · A1: 2, M3: 1, R1: 1, R3: 1, ADV-security: 23");
  });

  it("no filtra objetos, detalles ni nombres de lints", () => {
    const { line } = mod.summarize(sample);
    for (const f of sample.findings) {
      expect(line).not.toContain(f.object);
      expect(line).not.toContain(f.detail);
    }
    for (const k of Object.keys(sample.advisors!)) expect(line).not.toContain(k);
    expect(line).not.toMatch(/\d{14}/);
    expect(line).not.toMatch(/public\./);
  });

  it("un código inesperado no se imprime tal cual", () => {
    const s = mod.summarize({ findings: [{ code: "public.leaky_rpc", severity: "warn", object: "x", detail: "y" }] });
    expect(s.line).not.toContain("leaky");
    expect(s.codes).toEqual(["??: 1"]);
  });

  it("OK sin hallazgos y sin advisors", () => {
    expect(mod.summarize({ findings: [], advisors: null }).line).toBe("deploy-check: OK · errores: 0 · avisos: 0 · sin hallazgos");
  });

  it("publicError sólo deja pasar los mensajes de forma fija", () => {
    expect(mod.publicError(new Error("Management API (advisors) 401"))).toBe("deploy-check: ERROR · Management API (advisors) 401");
    expect(mod.publicError(new Error("--remote necesita SUPABASE_ACCESS_TOKEN y SUPABASE_PROJECT_REF"))).toContain("faltan");
    const leaky = mod.publicError(new Error("ENOENT: /home/runner/work/abcdefghijklmnop.supabase.co/x"));
    expect(leaky).not.toContain("abcdefghijklmnop");
    expect(leaky).not.toContain("ENOENT");
    const suffixed = mod.publicError(new Error("Management API (advisors) 401 https://api.supabase.com/v1/projects/abcdefghijklmnop"));
    expect(suffixed).not.toContain("abcdefghijklmnop");
  });

  it("el CLI con --summary imprime una sola línea sin la lista de Edge públicas", () => {
    const out = execFileSync(process.execPath, [SCRIPT, "--summary"], { cwd: ROOT, encoding: "utf8" });
    const lines = out.trim().split(/\r?\n/);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^deploy-check: OK · errores: 0 · avisos: \d+ · /);
    for (const fn of mod.PUBLIC_FUNCTIONS) expect(out).not.toContain(fn);
  });

  it("el CLI con --summary y --remote sin secrets falla con un mensaje genérico", () => {
    const env = { ...process.env, SUPABASE_ACCESS_TOKEN: "", SUPABASE_PROJECT_REF: "" };
    let code = 0;
    let stderr = "";
    try {
      execFileSync(process.execPath, [SCRIPT, "--remote", "--summary"], { cwd: ROOT, encoding: "utf8", env, stdio: "pipe" });
    } catch (e) {
      const err = e as { status: number; stderr: string };
      code = err.status;
      stderr = err.stderr;
    }
    expect(code).toBe(2);
    expect(stderr.trim()).toBe("deploy-check: ERROR · faltan SUPABASE_ACCESS_TOKEN / SUPABASE_PROJECT_REF");
  });
});
