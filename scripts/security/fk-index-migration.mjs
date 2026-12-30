// =============================================================================
// Índices que cubren FKs sin índice (SEC-19).
//
//   node scripts/security/fk-index-migration.mjs <unindexed_fks.json>          → reporte
//   node scripts/security/fk-index-migration.mjs <unindexed_fks.json> --write  → escribe las 2 migraciones
//
// Entrada: export del advisor de performance `unindexed_foreign_keys` de prod
// (`[{ schema, table, fkey, attnums }]`). NO se commitea.
//
// Por cada FK:
//   1. Resuelve las columnas desde supabase/migrations: primero un
//      `constraint <fkey> foreign key (<cols>)` explícito; si no, la convención
//      de nombre por defecto `<tabla>_<col>_fkey`, verificando que la tabla
//      declare esa columna con `references` (create table / alter table add
//      column) o un `foreign key (<col>)` sin nombre. Lo que no se resuelve
//      con seguridad queda en `skipped` y no genera índice.
//   2. Se saltea si un índice de las migraciones (create index, PK o unique)
//      ya tiene esas columnas como prefijo inicial. Como el advisor, un índice
//      parcial también cuenta (`{ strictPartial: true }` lo limita a
//      `<col> is not null`, la regla de perf_fk_without_index).
//   3. Genera `create index if not exists <tabla>_<cols>_fk_idx on public.<tabla> (<cols>);`
//      con el nombre recortado a 63 caracteres + hash corto si hace falta.
// Las dos migraciones de salida (operación / finanzas) se ignoran al leer las
// migraciones, así regenerar da el mismo resultado.
// =============================================================================
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");
export const OUT_FILES = {
  operacion: "20270208190000_sec19_fk_indexes_operacion.sql",
  finanzas: "20270208190100_sec19_fk_indexes_finanzas.sql",
};
const OWN = /_sec19_fk_indexes_/;
export const PG_MAX_IDENT = 63;

const ID = String.raw`"?([A-Za-z_][A-Za-z0-9_$]*)"?`;
const unq = (s) => s.trim().replace(/^"|"$/g, "").toLowerCase();

/** Quita comentarios `--` y `/* *\/` (fuera de literales simples). */
export function stripComments(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'") {
      const j = sql.indexOf("'", i + 1);
      const end = j === -1 ? sql.length : j + 1;
      out += sql.slice(i, end);
      i = end;
    } else if (c === "-" && sql[i + 1] === "-") {
      const j = sql.indexOf("\n", i);
      i = j === -1 ? sql.length : j;
    } else if (c === "/" && sql[i + 1] === "*") {
      const j = sql.indexOf("*/", i + 2);
      i = j === -1 ? sql.length : j + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Contenido entre el paréntesis de `open` y su cierre balanceado. */
function balanced(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

/** Separa por comas de primer nivel. */
function splitTop(body) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const ch of body) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

const colList = (s) => splitTop(s).map(unq);
const isIdent = (s) => /^[a-z_][a-z0-9_$]*$/.test(s);

/**
 * Modelo mínimo del esquema a partir de los textos de las migraciones (en orden):
 *   fkCols:   Map<table, Map<col, true>>   columnas declaradas con references
 *   named:    Map<fkeyName, {table, cols}> constraints FK con nombre explícito
 *   indexes:  Map<indexName, {table, cols, partial, where, unique}>
 *   keys:     [{table, cols, kind}]        PK / unique de tabla o columna
 *   relnames: Set<string>                  nombres de índices/constraints usados
 */
export function parseMigrations(texts) {
  const fkCols = new Map();
  const named = new Map();
  const indexes = new Map();
  const keys = [];
  const relnames = new Set();
  const addFkCol = (table, col) => {
    if (!fkCols.has(table)) fkCols.set(table, new Map());
    fkCols.get(table).set(col, true);
  };

  const tableConstraint = (table, def) => {
    let m = def.match(new RegExp(String.raw`^constraint\s+${ID}\s+(.*)$`, "is"));
    let cname = null;
    let rest = def;
    if (m) {
      cname = m[1].toLowerCase();
      rest = m[2];
      relnames.add(cname);
    }
    m = rest.match(/^foreign\s+key\s*\(([^)]*)\)\s*references\b/is);
    if (m) {
      const cols = colList(m[1]);
      if (cname) named.set(cname, { table, cols });
      if (cols.length === 1) addFkCol(table, cols[0]);
      return true;
    }
    m = rest.match(/^(primary\s+key|unique(?:\s+nulls\s+(?:not\s+)?distinct)?)\s*\(([^)]*)\)/is);
    if (m) {
      keys.push({ table, cols: colList(m[2]), kind: /^primary/i.test(m[1]) ? "pk" : "unique", name: cname });
      return true;
    }
    return Boolean(cname) || /^(check|exclude)\b/i.test(rest);
  };

  const columnDef = (table, def) => {
    const m = def.match(new RegExp(String.raw`^${ID}\s+(.*)$`, "is"));
    if (!m) return;
    const col = m[1].toLowerCase();
    const rest = m[2];
    if (/\breferences\b/i.test(rest)) addFkCol(table, col);
    if (/\bprimary\s+key\b/i.test(rest)) keys.push({ table, cols: [col], kind: "pk" });
    else if (/(^|\s)unique\b/i.test(rest)) keys.push({ table, cols: [col], kind: "unique" });
  };

  for (const raw of texts) {
    const sql = stripComments(raw);

    // create table [if not exists] [public.]t ( ... )
    const ct = new RegExp(String.raw`create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?(?:"?public"?\.)?${ID}\s*\(`, "gi");
    for (let m; (m = ct.exec(sql)); ) {
      const table = m[1].toLowerCase();
      const body = balanced(sql, m.index + m[0].length - 1);
      if (body == null) continue;
      for (const def of splitTop(body)) {
        if (!tableConstraint(table, def) && !/^like\b/i.test(def)) columnDef(table, def);
      }
    }

    // alter table [if exists] [only] [public.]t <clauses>;
    const at = new RegExp(String.raw`alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:"?public"?\.)?${ID}\s+([^;]*);`, "gi");
    for (let m; (m = at.exec(sql)); ) {
      const table = m[1].toLowerCase();
      for (const clause of splitTop(m[2])) {
        let c = clause.match(/^add\s+column\s+(?:if\s+not\s+exists\s+)?(.*)$/is);
        if (c) {
          columnDef(table, c[1]);
          continue;
        }
        c = clause.match(/^add\s+(constraint\s+.*|foreign\s+key.*|primary\s+key.*|unique.*)$/is);
        if (c) {
          tableConstraint(table, c[1]);
          continue;
        }
        c = clause.match(new RegExp(String.raw`^drop\s+constraint\s+(?:if\s+exists\s+)?${ID}`, "i"));
        if (c) {
          const name = c[1].toLowerCase();
          named.delete(name);
          for (let k = keys.length - 1; k >= 0; k--) if (keys[k].name === name) keys.splice(k, 1);
        }
      }
    }

    // create [unique] index [concurrently] [if not exists] name on [only] [public.]t [using m] (cols) [where ...]
    const ci = new RegExp(
      String.raw`create\s+(unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?${ID}\s+on\s+(?:only\s+)?(?:"?public"?\.)?${ID}\s*(?:using\s+\w+\s*)?\(`,
      "gi",
    );
    for (let m; (m = ci.exec(sql)); ) {
      const open = m.index + m[0].length - 1;
      const body = balanced(sql, open);
      if (body == null) continue;
      const name = m[2].toLowerCase();
      const after = sql.slice(open + body.length + 2).match(/^\s*(?:include\s*\([^)]*\)\s*)?(?:with\s*\([^)]*\)\s*)?(where\s+[^;]*)?;/is);
      const where = after?.[1] ? after[1].replace(/^where\s+/i, "").trim() : null;
      relnames.add(name);
      if (indexes.has(name) && /if\s+not\s+exists/i.test(m[0])) continue; // no-op en Postgres
      indexes.set(name, {
        table: m[3].toLowerCase(),
        cols: splitTop(body).map((s) => s.trim().replace(/\s+(asc|desc)(\s+nulls\s+(first|last))?$/i, "").replace(/^"|"$/g, "").toLowerCase()),
        partial: Boolean(where),
        where,
        unique: Boolean(m[1]),
      });
    }

    // drop index [concurrently] [if exists] [public.]name[, ...]
    const di = /drop\s+index\s+(?:concurrently\s+)?(?:if\s+exists\s+)?([^;]*);/gi;
    for (let m; (m = di.exec(sql)); ) {
      for (const n of m[1].split(",")) {
        const name = unq(n.replace(/\s+(cascade|restrict)\s*$/i, "").replace(/^"?public"?\./i, ""));
        indexes.delete(name);
      }
    }
  }
  return { fkCols, named, indexes, keys, relnames };
}

/** Resuelve las columnas de una FK del advisor. `{cols, how}` o `{reason}`. */
export function resolveFk(model, fk) {
  const table = fk.table.toLowerCase();
  const fkey = fk.fkey.toLowerCase();
  const explicit = model.named.get(fkey);
  if (explicit) {
    if (explicit.table !== table) return { reason: `el constraint ${fkey} es de ${explicit.table}, no de ${table}` };
    if (fk.attnums && explicit.cols.length !== fk.attnums.length) return { reason: "cantidad de columnas distinta a attnums" };
    return { cols: explicit.cols, how: "constraint explícito" };
  }
  const prefix = `${table}_`;
  if (!fkey.startsWith(prefix) || !fkey.endsWith("_fkey")) return { reason: "nombre fuera de la convención <tabla>_<col>_fkey y sin constraint explícito" };
  const col = fkey.slice(prefix.length, -"_fkey".length);
  if (!isIdent(col)) return { reason: "columna inválida derivada del nombre" };
  if (fk.attnums && fk.attnums.length !== 1) return { reason: "FK compuesta sin constraint explícito" };
  if (!model.fkCols.get(table)?.has(col)) return { reason: `no se encontró ${table}.${col} con references en las migraciones` };
  return { cols: [col], how: "convención" };
}

const notNullPred = (col, where) =>
  where != null && where.replace(/[()\s"]/g, "").toLowerCase() === `${col}isnotnull`;

/** Índice/PK/unique de las migraciones que cubre `cols` como prefijo inicial, o null. */
export function coveringIndex(model, table, cols, { strictPartial = false } = {}) {
  const covers = (icols) => cols.length <= icols.length && cols.every((c, i) => icols[i] === c);
  for (const [name, ix] of model.indexes) {
    if (ix.table !== table || !covers(ix.cols)) continue;
    if (strictPartial && ix.partial && !(cols.length === 1 && notNullPred(cols[0], ix.where))) continue;
    return name;
  }
  for (const k of model.keys) if (k.table === table && covers(k.cols)) return `${k.kind}(${k.cols.join(", ")})`;
  return null;
}

/** `<tabla>_<cols>_fk_idx`, ≤ 63 caracteres; si no entra, recorta y agrega 6 hex de sha1. */
export function indexName(table, cols) {
  const base = `${table}_${cols.join("_")}`;
  const full = `${base}_fk_idx`;
  if (full.length <= PG_MAX_IDENT) return full;
  const hash = crypto.createHash("sha1").update(full).digest("hex").slice(0, 6);
  const tail = `_${hash}_fk_idx`;
  return `${base.slice(0, PG_MAX_IDENT - tail.length).replace(/_+$/, "")}${tail}`;
}

const FINANZAS = [
  /^acc_/,
  /^treasury_/,
  /^cheques$/,
  /^settlement_/,
  /^platform_/,
  /^payment_/,
  /^pending_charge/,
  /^tax_/,
  /^sale_tax_lines$/,
  /^nubceo_/,
  /^mp_/,
  /^arca_/,
  /^terminal_transactions$/,
  /^customer_account_/,
  /^account_collection_/,
  /^supplier_(invoice|payment|credit)/,
  /^email_addon_/,
];
/** Dominio de la migración: finanzas (contabilidad, tesorería, cobros, fiscal, plataforma) u operación. */
export const domainOf = (table) => (FINANZAS.some((r) => r.test(table)) ? "finanzas" : "operacion");

/** Plan completo: índices por dominio + salteadas con motivo. Determinista (orden por nombre). */
export function plan(fks, model) {
  const create = { operacion: [], finanzas: [] };
  const skipped = [];
  const seen = new Set();
  const names = new Map();
  const sorted = [...fks].sort((a, b) => `${a.table}.${a.fkey}`.localeCompare(`${b.table}.${b.fkey}`));
  for (const fk of sorted) {
    if ((fk.schema ?? "public") !== "public") {
      skipped.push({ ...fk, reason: "esquema distinto de public" });
      continue;
    }
    const r = resolveFk(model, fk);
    if (!r.cols) {
      skipped.push({ ...fk, reason: r.reason });
      continue;
    }
    const table = fk.table.toLowerCase();
    const cover = coveringIndex(model, table, r.cols);
    if (cover) {
      skipped.push({ ...fk, cols: r.cols, reason: `ya cubierta por ${cover}` });
      continue;
    }
    const key = `${table}(${r.cols.join(",")})`;
    if (seen.has(key)) {
      skipped.push({ ...fk, cols: r.cols, reason: "mismas columnas que otra FK de la lista" });
      continue;
    }
    seen.add(key);
    const name = indexName(table, r.cols);
    if (model.relnames.has(name) || names.has(name)) throw new Error(`nombre de índice repetido: ${name}`);
    names.set(name, key);
    create[domainOf(table)].push({ table, cols: r.cols, fkey: fk.fkey, name });
  }
  return { create, skipped };
}

const HEADERS = {
  operacion: "operación (POS, stock, ventas, logística, salón, agenda, staff, productos, compras…)",
  finanzas: "finanzas (contabilidad, tesorería, cheques, liquidaciones, plataforma, cobros, impuestos, ARCA, nubceo, MP…)",
};

/** SQL de una migración. Sólo comentarios y `create index if not exists … on public.…`. */
export function migrationSql(domain, items, { source = "unindexed_foreign_keys" } = {}) {
  const out = [
    "-- =============================================================================",
    `-- SEC-19 · Índices para FKs sin índice — ${HEADERS[domain]}`,
    "-- =============================================================================",
    "-- Generada por scripts/security/fk-index-migration.mjs desde el advisor de",
    `-- performance \`${source}\` de producción. NO EDITAR A MANO: regenerar.`,
    "-- Cambio puramente aditivo: un índice por FK cuyas columnas no son el prefijo",
    "-- de ningún índice. Sin CONCURRENTLY (las tablas son chicas y la migración",
    "-- corre en una transacción). No se borra ningún índice sin uso.",
    `-- ${items.length} índices.`,
    "-- =============================================================================",
    "",
  ];
  for (const it of items) out.push(`create index if not exists ${it.name} on public.${it.table} (${it.cols.join(", ")});`);
  return out.join("\n") + "\n";
}

export function readMigrations(dir = MIGRATIONS) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql") && !OWN.test(f))
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
}

const self = fileURLToPath(import.meta.url);
const isMain = (() => {
  try {
    const a = fs.realpathSync(process.argv[1] ?? "");
    const b = fs.realpathSync(self);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();
if (isMain) {
  const args = process.argv.slice(2);
  const input = args.find((a) => !a.startsWith("--"));
  if (!input) {
    console.error("uso: node scripts/security/fk-index-migration.mjs <unindexed_fks.json> [--write]");
    process.exit(2);
  }
  const fks = JSON.parse(fs.readFileSync(path.resolve(input), "utf8"));
  const { create, skipped } = plan(fks, parseMigrations(readMigrations()));
  for (const d of Object.keys(OUT_FILES)) console.log(`${d}: ${create[d].length} índices`);
  console.log(`salteadas: ${skipped.length}`);
  for (const s of skipped) console.log(`  - ${s.table}.${s.fkey}: ${s.reason}`);
  if (args.includes("--write")) {
    for (const [d, f] of Object.entries(OUT_FILES)) {
      fs.writeFileSync(path.join(MIGRATIONS, f), migrationSql(d, create[d]));
      console.log(`escrita ${f}`);
    }
  }
}
