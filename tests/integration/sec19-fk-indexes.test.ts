// @vitest-environment node
// =============================================================================
// SEC-19 · ninguna FK de public queda sin índice que la cubra.
//
// Corre con psql contra DB_URL (lo exporta `supabase status -o env` en el job
// `rls`), después de aplicar todas las migraciones. Misma regla que
// perf_fk_without_index (ADR-090) pero sobre TODAS las tablas de public: las
// columnas de la FK tienen que ser las columnas iniciales de algún índice (un
// parcial `col is not null` cuenta para FKs de una columna).
// Tabla nueva con FK → su índice en la misma migración (docs/04-database.md).
// Sin DB_URL local o sin psql, se salta. NUNCA apuntar DB_URL a producción.
// =============================================================================
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";

const DB_URL = process.env.DB_URL;
const isLocal = (() => {
  try {
    return ["127.0.0.1", "localhost", "host.docker.internal"].includes(new URL(DB_URL ?? "").hostname);
  } catch {
    return false;
  }
})();
const hasPsql = (() => {
  try {
    execFileSync("psql", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const enabled = Boolean(DB_URL && isLocal && hasPsql);

/**
 * FKs sin índice aceptadas, `tabla.constraint` → motivo. Agregar sólo con una
 * razón concreta (p. ej. tabla de configuración de una fila por negocio).
 */
const ALLOWLIST: Record<string, string> = {};

const SQL = `
select concat_ws('|', t.relname, c.conname,
       (select string_agg(a.attname, ',' order by k.ord)
          from unnest(c.conkey) with ordinality k(attnum, ord)
          join pg_catalog.pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum))
  from pg_catalog.pg_constraint c
  join pg_catalog.pg_class t on t.oid = c.conrelid
  join pg_catalog.pg_namespace n on n.oid = t.relnamespace
 where c.contype = 'f'
   and n.nspname = 'public'
   and not exists (
     select 1
       from pg_catalog.pg_index i
      where i.indrelid = c.conrelid
        and (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey
        and (i.indkey::int2[])[0:cardinality(c.conkey) - 1] <@ c.conkey
        and (
          i.indpred is null
          or (cardinality(c.conkey) = 1
              and pg_catalog.pg_get_expr(i.indpred, i.indrelid) = format(
                    '(%s IS NOT NULL)',
                    (select quote_ident(a.attname) from pg_catalog.pg_attribute a
                      where a.attrelid = c.conrelid and a.attnum = c.conkey[1])))
        )
   )
 order by 1;`;

describe.skipIf(!enabled)("SEC-19 · FKs de public cubiertas por un índice", () => {
  it("no hay FKs sin índice fuera de la allowlist", () => {
    const rows = execFileSync("psql", [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", SQL], { encoding: "utf8" })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [table, fkey, cols] = l.split("|");
        return { key: `${table}.${fkey}`, cols };
      });
    const missing = rows.filter((r) => !(r.key in ALLOWLIST)).map((r) => `${r.key} (${r.cols})`);
    expect(missing, `FKs sin índice: crear "create index if not exists <tabla>_<cols>_fk_idx" en una migración nueva`).toEqual([]);
    // La allowlist no acumula entradas que ya no hacen falta.
    const stale = Object.keys(ALLOWLIST).filter((k) => !rows.some((r) => r.key === k));
    expect(stale).toEqual([]);
  });
});

describe.skipIf(enabled || !process.env.CI)("SEC-19 · control salteado en CI", () => {
  it("avisa que no hubo control de índices de FK", () => {
    console.warn(`[sec19-fk-indexes] SALTEADO en CI: DB_URL=${DB_URL ? "sí" : "no"} local=${isLocal} psql=${hasPsql}`);
  });
});
