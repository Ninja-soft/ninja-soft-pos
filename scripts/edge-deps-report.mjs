#!/usr/bin/env node
// =============================================================================
// Reporte de dependencias de las Edge Functions (OPS-50).
//
// Las Edge (Deno) no pasan por package.json ni por `pnpm audit`: importan
// versiones fijadas por URL o especificador. Este script recorre
// `supabase/functions/**` (.ts/.tsx/.js/.mjs y los deno.json / import_map.json),
// junta los especificadores `npm:`, `jsr:`, `https://esm.sh/` y
// `https://deno.land/`, los agrupa por paquete con su conteo y marca:
//   - paquetes importados en más de una versión,
//   - imports sin versión fijada,
//   - la versión del mismo paquete en el front (package.json), si existe
//     (p. ej. supabase-js 2.47.10 en Edge contra ^2.106.x en el front).
//
// Sólo mira imports reales: `from "…"`, `import "…"`, `import("…")`,
// `export … from "…"` y los valores de deno.json/import_map.json. Las líneas
// de comentario (`//`, `*`) no cuentan.
//
// Uso:
//   node scripts/edge-deps-report.mjs          tabla en markdown (sirve para
//                                               $GITHUB_STEP_SUMMARY)
//   node scripts/edge-deps-report.mjs --json   salida JSON
// Informativo: sale siempre con 0. Puro Node, sin dependencias.
// =============================================================================

import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FUNCTIONS_DIR = join(ROOT, "supabase", "functions");

const SPEC_PREFIX = String.raw`(?:npm:|jsr:|https://esm\.sh/|https://deno\.land/)`;
const CODE_IMPORT_RE = new RegExp(
  String.raw`(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'\`])(${SPEC_PREFIX}[^"'\`\s]+)\1`,
  "g",
);
const JSON_VALUE_RE = new RegExp(String.raw`:\s*"(${SPEC_PREFIX}[^"\s]+)"`, "g");

/**
 * Parsea un especificador. Devuelve null si no es de un registro conocido.
 * @param {string} spec
 * @returns {{ registry: "npm"|"jsr"|"esm.sh"|"deno.land", name: string, version: string|null, spec: string } | null}
 */
export function parseSpecifier(spec) {
  let registry;
  let rest;
  if (spec.startsWith("npm:")) {
    registry = "npm";
    rest = spec.slice(4);
  } else if (spec.startsWith("jsr:")) {
    registry = "jsr";
    rest = spec.slice(4);
  } else if (spec.startsWith("https://esm.sh/")) {
    registry = "esm.sh";
    rest = spec.slice("https://esm.sh/".length).replace(/^v\d+\//, "");
  } else if (spec.startsWith("https://deno.land/")) {
    registry = "deno.land";
    rest = spec.slice("https://deno.land/".length).replace(/^x\//, "");
  } else {
    return null;
  }
  rest = rest.replace(/^\/+/, "").split(/[?#]/)[0];
  if (!rest) return null;

  const parts = rest.split("/");
  const scoped = parts[0].startsWith("@");
  if (scoped && parts.length < 2) return null;
  const head = scoped ? `${parts[0]}/${parts[1]}` : parts[0];
  const at = head.lastIndexOf("@");
  const hasVersion = at > 0;
  const name = hasVersion ? head.slice(0, at) : head;
  const version = hasVersion ? head.slice(at + 1) || null : null;
  if (!name || name === "@") return null;
  return { registry, name, version, spec };
}

/**
 * Extrae los especificadores importados de un archivo.
 * @param {string} source contenido del archivo
 * @param {{ json?: boolean }} [opts]
 * @returns {string[]}
 */
export function extractSpecifiers(source, opts = {}) {
  const out = [];
  if (opts.json) {
    for (const m of source.matchAll(JSON_VALUE_RE)) out.push(m[1]);
    return out;
  }
  for (const line of source.split(/\r?\n/)) {
    const t = line.trimStart();
    if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue;
    for (const m of line.matchAll(CODE_IMPORT_RE)) out.push(m[2]);
  }
  return out;
}

/**
 * Agrupa imports por paquete.
 * @param {{ file: string, spec: string }[]} imports
 * @param {Record<string, string>} frontDeps dependencias + devDependencies de package.json
 */
export function buildReport(imports, frontDeps = {}) {
  /** @type {Map<string, { name: string, registries: Set<string>, versions: Map<string, number>, files: Set<string>, count: number }>} */
  const byPkg = new Map();
  for (const { file, spec } of imports) {
    const p = parseSpecifier(spec);
    if (!p) continue;
    const key = p.registry === "deno.land" ? `deno.land/${p.name}` : p.registry === "jsr" ? `jsr:${p.name}` : p.name;
    let e = byPkg.get(key);
    if (!e) {
      e = { name: key, registries: new Set(), versions: new Map(), files: new Set(), count: 0 };
      byPkg.set(key, e);
    }
    e.registries.add(p.registry);
    const v = p.version ?? "(sin fijar)";
    e.versions.set(v, (e.versions.get(v) ?? 0) + 1);
    e.files.add(file);
    e.count += 1;
  }
  const packages = [...byPkg.values()]
    .map((e) => ({
      name: e.name,
      registries: [...e.registries].sort(),
      count: e.count,
      files: e.files.size,
      versions: Object.fromEntries([...e.versions.entries()].sort()),
      multipleVersions: e.versions.size > 1,
      unpinned: e.versions.has("(sin fijar)"),
      front: frontDeps[e.name] ?? null,
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return {
    packages,
    multipleVersions: packages.filter((p) => p.multipleVersions).map((p) => p.name),
    unpinned: packages.filter((p) => p.unpinned).map((p) => p.name),
  };
}

/** @param {ReturnType<typeof buildReport>} report */
export function renderMarkdown(report) {
  const lines = ["## Dependencias de Edge Functions (OPS-50)", ""];
  if (report.packages.length === 0) {
    lines.push("Sin imports de `npm:`, `jsr:`, `esm.sh` ni `deno.land`.");
    return lines.join("\n") + "\n";
  }
  lines.push("| Paquete | Origen | Versiones (imports) | Archivos | Front (package.json) | Aviso |");
  lines.push("|---|---|---|---|---|---|");
  for (const p of report.packages) {
    const versions = Object.entries(p.versions)
      .map(([v, n]) => `${v} (${n})`)
      .join(", ");
    const avisos = [];
    if (p.multipleVersions) avisos.push("más de una versión");
    if (p.unpinned) avisos.push("sin versión fijada");
    lines.push(
      `| \`${p.name}\` | ${p.registries.join(", ")} | ${versions} | ${p.files} | ${p.front ? `\`${p.front}\`` : "—"} | ${avisos.join("; ") || "—"} |`,
    );
  }
  lines.push("");
  lines.push(
    report.multipleVersions.length
      ? `**Más de una versión:** ${report.multipleVersions.map((n) => `\`${n}\``).join(", ")}.`
      : "Ningún paquete se importa en más de una versión.",
  );
  if (report.unpinned.length) {
    lines.push(`**Sin versión fijada:** ${report.unpinned.map((n) => `\`${n}\``).join(", ")}.`);
  }
  return lines.join("\n") + "\n";
}

function walk(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

/** Recorre supabase/functions y devuelve los imports encontrados. */
export function collectImports(dir = FUNCTIONS_DIR) {
  const imports = [];
  for (const full of walk(dir)) {
    const base = full.split(/[\\/]/).pop() ?? "";
    const isJson = base === "deno.json" || base === "deno.jsonc" || base === "import_map.json";
    if (!isJson && !/\.(ts|tsx|js|mjs)$/.test(base)) continue;
    const file = relative(ROOT, full).replace(/\\/g, "/");
    for (const spec of extractSpecifiers(readFileSync(full, "utf8"), { json: isJson })) {
      imports.push({ file, spec });
    }
  }
  return imports;
}

function main() {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const frontDeps = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) };
  const report = buildReport(collectImports(), frontDeps);
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(renderMarkdown(report));
  }
}

// realpath de ambos lados: un symlink o la capitalización de Windows no dejan
// el script sin correr.
const isMain = (() => {
  try {
    const a = realpathSync(process.argv[1] ?? "");
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();
if (isMain) main();
