// @vitest-environment node
// =============================================================================
// SEC-17 · tablas con RLS sin policies contra el catálogo de la base local.
//
// Corre con psql contra DB_URL (lo exporta `supabase status -o env` en el job
// `rls`), con todas las migraciones aplicadas:
//   - cada tabla de public con RLS y sin policies está en
//     supabase/security/service-role-tables.json (y la lista no tiene sobras);
//   - ninguna le da a anon ni a authenticated ningún privilegio de tabla
//     (SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER) ni de
//     columna;
//   - su comentario lleva la marca SEC-17.
// Sin DB_URL local o sin psql, se salta. NUNCA apuntar DB_URL a producción.
// =============================================================================
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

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

const ROOT = path.resolve(__dirname, "..", "..");
const allow = JSON.parse(fs.readFileSync(path.join(ROOT, "supabase", "security", "service-role-tables.json"), "utf8")) as {
  tables: Record<string, unknown>;
};

const SQL = `
select concat_ws('|', c.relname,
       (select string_agg(r || ':' || p, ',' order by r, p)
          from unnest(array['anon', 'authenticated']) r,
               unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
         where has_table_privilege(r, c.oid, p)),
       (select string_agg(distinct r || ':col', ',')
          from unnest(array['anon', 'authenticated']) r
         where has_any_column_privilege(r, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')),
       case when coalesce(obj_description(c.oid, 'pg_class'), '') like '%SEC-17%' then 'marked' else 'unmarked' end)
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public'
   and c.relkind in ('r', 'p')
   and c.relrowsecurity
   and not exists (select 1 from pg_catalog.pg_policy pol where pol.polrelid = c.oid)
 order by 1;`;

describe.skipIf(!enabled)("SEC-17 · tablas con RLS sin policies (catálogo local)", () => {
  it("están en la allowlist, sin grants para anon/authenticated y con la marca", () => {
    const rows = execFileSync("psql", [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", SQL], { encoding: "utf8" })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const parts = l.split("|");
        // concat_ws omite los NULL: el último campo siempre es la marca.
        return { name: parts[0] ?? "", grants: parts.slice(1, -1).filter(Boolean), mark: parts[parts.length - 1] ?? "" };
      });
    expect(rows.length).toBeGreaterThan(0);

    const names = rows.map((r) => r.name);
    const missing = names.filter((n) => !(n in allow.tables));
    expect(missing, "tabla con RLS sin policies fuera de supabase/security/service-role-tables.json").toEqual([]);
    expect(Object.keys(allow.tables).filter((n) => !names.includes(n)), "allowlist con tablas que ya no están en ese estado").toEqual([]);

    const granted = rows.filter((r) => r.grants.length).map((r) => `${r.name}: ${r.grants.join(",")}`);
    expect(granted, "revocar en una migración nueva: revoke all on table public.<t> from anon, authenticated").toEqual([]);

    expect(rows.filter((r) => r.mark !== "marked").map((r) => r.name)).toEqual([]);
  });
});

describe.skipIf(enabled || !process.env.CI)("SEC-17 · control salteado en CI", () => {
  it("avisa que no hubo control de tablas service_role", () => {
    console.warn(`[sec17] SALTEADO en CI: DB_URL=${DB_URL ? "sí" : "no"} local=${isLocal} psql=${hasPsql}`);
  });
});
