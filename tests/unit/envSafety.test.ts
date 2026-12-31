// SEC-46: guard estático de variables de entorno peligrosas en el código de la app
// (app/, lib/, modules/, components/, hooks/).
//  1. Nadie lee `process.env.NEXT_PUBLIC_*OVERRIDE*` (un override público de
//     flags termina en el bundle del navegador; NEXT_PUBLIC_FEATURE_FLAGS_OVERRIDE
//     se quitó de .env.example) y ningún nombre `NEXT_PUBLIC_*` lleva
//     SERVICE_ROLE u OVERRIDE.
//  2. `process.env.*SERVICE_ROLE*` sólo se lee en los route handlers server-only
//     de SERVER_ONLY_READERS (CLAUDE.md §3.2: service_role nunca en frontend).
//  3. Un archivo "use client" no menciona SERVICE_ROLE salvo el texto de ayuda
//     del import de catálogos (comando para correr el script server-side).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const DIRS = ["app", "lib", "modules", "components", "hooks"];
const EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

/** Route handlers (server-only por definición) que necesitan la service key. */
const SERVER_ONLY_READERS = ["app/api/client-error/route.ts", "app/api/health/route.ts"];
/** Texto de ayuda (no es una lectura): `SUPABASE_SERVICE_ROLE_KEY=... node scripts/import_catalog.cjs`. */
const HELP_TEXT = { file: "components/internal/catalogs/CatalogExcelImport.tsx", line: /^\{`SUPABASE_URL=\.\.\.\s+SUPABASE_SERVICE_ROLE_KEY=\.\.\.\s/ };

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (EXT.test(name)) out.push(full);
  }
  return out;
}

const NAME = String.raw`[A-Za-z_$][\w$]*`;
/** Nombres de env leídos: process.env.X, process.env["X"], const { X } = process.env. */
function envReads(src: string): string[] {
  const names: string[] = [];
  for (const m of src.matchAll(new RegExp(String.raw`process\.env\s*(?:\?\.)?\s*\.\s*(${NAME})`, "g"))) names.push(m[1]!);
  for (const m of src.matchAll(/process\.env\s*(?:\?\.)?\s*\[\s*["'`]([^"'`]+)["'`]\s*\]/g)) names.push(m[1]!);
  for (const m of src.matchAll(/\{([^{}]*)\}\s*=\s*process\.env\b/g)) {
    for (const part of m[1]!.split(",")) {
      const key = (part.split(":")[0] ?? "").trim().replace(/^\.\.\./, "");
      if (key) names.push(key);
    }
  }
  return names;
}

const isPublicOverride = (n: string) => /^NEXT_PUBLIC_\w*OVERRIDE/.test(n);
const isServiceRole = (n: string) => /SERVICE_ROLE/.test(n);
const isClient = (src: string) => /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(src);

const files = DIRS.flatMap((d) => walk(path.join(root, d))).map((f) => ({
  rel: path.relative(root, f).split(path.sep).join("/"),
  src: readFileSync(f, "utf8"),
}));

describe("envReads (detector)", () => {
  it("encuentra las tres formas de leer", () => {
    expect(envReads(`const a = process.env.SUPABASE_SERVICE_ROLE_KEY;`)).toEqual(["SUPABASE_SERVICE_ROLE_KEY"]);
    expect(envReads(`process.env["NEXT_PUBLIC_FEATURE_FLAGS_OVERRIDE"]`)).toEqual(["NEXT_PUBLIC_FEATURE_FLAGS_OVERRIDE"]);
    expect(envReads(`const { A, SERVICE_ROLE_KEY: k } = process.env;`)).toEqual(["A", "SERVICE_ROLE_KEY"]);
    expect(envReads(`// SUPABASE_SERVICE_ROLE_KEY en un comentario`)).toEqual([]);
  });
  it("clasifica nombres", () => {
    expect(isPublicOverride("NEXT_PUBLIC_FEATURE_FLAGS_OVERRIDE")).toBe(true);
    expect(isPublicOverride("NEXT_PUBLIC_SUPABASE_URL")).toBe(false);
    expect(isServiceRole("SUPABASE_SERVICE_ROLE_KEY")).toBe(true);
    expect(isClient(`"use client";\nimport x from "y";`)).toBe(true);
    expect(isClient(`// comentario\n'use client';`)).toBe(true);
    expect(isClient(`import "server-only";`)).toBe(false);
  });
});

describe("env safety (SEC-46)", () => {
  it("escanea el código de la app", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("nadie lee process.env.NEXT_PUBLIC_*OVERRIDE* ni existe un NEXT_PUBLIC_ con SERVICE_ROLE/OVERRIDE", () => {
    const bad: string[] = [];
    for (const { rel, src } of files) {
      for (const n of envReads(src)) if (isPublicOverride(n)) bad.push(`${rel}: process.env.${n}`);
      for (const m of src.matchAll(/NEXT_PUBLIC_\w*(?:SERVICE_ROLE|OVERRIDE)\w*/g)) bad.push(`${rel}: ${m[0]}`);
    }
    expect(bad).toEqual([]);
  });

  it("process.env.*SERVICE_ROLE* sólo en route handlers server-only de la allowlist", () => {
    const bad: string[] = [];
    const readers = new Set<string>();
    for (const { rel, src } of files) {
      if (!envReads(src).some(isServiceRole)) continue;
      readers.add(rel);
      if (!SERVER_ONLY_READERS.includes(rel)) bad.push(rel);
    }
    expect(bad).toEqual([]);
    // La allowlist no queda vieja y sólo tiene route handlers de servidor.
    expect([...readers].sort()).toEqual([...SERVER_ONLY_READERS].sort());
    for (const rel of SERVER_ONLY_READERS) {
      expect(rel).toMatch(/^app\/api\/.+\/route\.ts$/);
      expect(isClient(files.find((f) => f.rel === rel)!.src)).toBe(false);
    }
  });

  it('ningún archivo "use client" menciona SERVICE_ROLE (salvo el texto de ayuda del import de catálogos)', () => {
    const bad: string[] = [];
    let helpSeen = false;
    for (const { rel, src } of files) {
      if (!isClient(src)) continue;
      src.split(/\r?\n/).forEach((line, i) => {
        if (!/SERVICE_ROLE/.test(line)) return; // en mayúsculas: nombre de env (el rol `service_role` en comentarios no cuenta)
        if (rel === HELP_TEXT.file && HELP_TEXT.line.test(line)) {
          helpSeen = true;
          return;
        }
        bad.push(`${rel}:${i + 1}`);
      });
    }
    expect(bad).toEqual([]);
    expect(helpSeen).toBe(true);
  });
});
