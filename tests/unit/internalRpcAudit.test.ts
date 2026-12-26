// @vitest-environment node
// =============================================================================
// Guard estático del criterio F2 sobre las RPC internas (SEC-42): toda acción
// del panel interno que modifica datos deja rastro en audit_logs (CLAUDE.md §3,
// regla 3). Lee supabase/migrations/ en orden, se queda con la última
// definición de cada función `internal_*` (respetando los drop function) y
// falla si una VOLATILE tiene insert/update/delete/merge en el cuerpo y no
// referencia `audit_logs`, `write_audit_log(` ni un helper `*_audit(`.
// Las excepciones viven en supabase/security/internal-audit-allowlist.json y
// sólo pueden escribir tablas temporales creadas en el mismo cuerpo.
// No necesita base: corre en el job `quality`.
// =============================================================================
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..");
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");

export interface FnDef {
  name: string;
  file: string;
  body: string;
  /** Atributos fuera del cuerpo (language, volatility, security…). */
  header: string;
}

const CREATE_RE = /create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?"?(internal_[a-z0-9_]+)"?\s*\(/gi;
const DROP_RE = /drop\s+function\s+(?:if\s+exists\s+)?(?:public\.)?"?(internal_[a-z0-9_]+)"?/gi;

/** Saca comentarios para que un `-- audit_logs` no cuente como auditoría. */
export function stripComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

/** Recorre un archivo y aplica sus create/drop de `internal_*` en orden sobre `defs`. */
export function applyMigration(defs: Map<string, FnDef>, file: string, sql: string): void {
  const events: ({ pos: number } & ({ kind: "drop"; name: string } | { kind: "create"; def: FnDef }))[] = [];
  CREATE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CREATE_RE.exec(sql))) {
    const name = m[1]!.toLowerCase();
    // Fin de la lista de argumentos (puede tener paréntesis adentro: numeric(12,2), defaults).
    let i = CREATE_RE.lastIndex;
    let depth = 1;
    while (depth > 0 && i < sql.length) {
      if (sql[i] === "(") depth++;
      else if (sql[i] === ")") depth--;
      i++;
    }
    const rest = sql.slice(i);
    const tag = /\$([a-z0-9_]*)\$/i.exec(rest);
    if (!tag) throw new Error(`${file}: no encontré el cuerpo ($$…$$) de ${name}`);
    const bodyStart = tag.index + tag[0].length;
    const bodyEnd = rest.indexOf(tag[0], bodyStart);
    if (bodyEnd < 0) throw new Error(`${file}: cuerpo sin cerrar en ${name}`);
    const after = rest.slice(bodyEnd + tag[0].length);
    const semi = after.indexOf(";");
    events.push({
      pos: m.index,
      kind: "create",
      def: {
        name,
        file,
        body: rest.slice(bodyStart, bodyEnd),
        header: `${rest.slice(0, tag.index)} ${semi < 0 ? after : after.slice(0, semi)}`,
      },
    });
    CREATE_RE.lastIndex = i + bodyEnd + tag[0].length;
  }
  DROP_RE.lastIndex = 0;
  while ((m = DROP_RE.exec(sql))) events.push({ pos: m.index, kind: "drop", name: m[1]!.toLowerCase() });
  events.sort((a, b) => a.pos - b.pos);
  for (const e of events) {
    if (e.kind === "drop") defs.delete(e.name);
    else defs.set(e.def.name, e.def);
  }
}

export function loadInternalFunctions(dir = MIGRATIONS): Map<string, FnDef> {
  const defs = new Map<string, FnDef>();
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    applyMigration(defs, f, fs.readFileSync(path.join(dir, f), "utf8"));
  }
  return defs;
}

const IDENT = String.raw`(?:only\s+)?((?:[a-z_][a-z0-9_]*\.)?"?[a-z_][a-z0-9_]*"?)`;
const DML_RES = [
  new RegExp(String.raw`\binsert\s+into\s+${IDENT}`, "gi"),
  new RegExp(String.raw`\bupdate\s+${IDENT}(?:\s+(?:as\s+)?[a-z_][a-z0-9_]*)?\s+set\b`, "gi"),
  new RegExp(String.raw`\bdelete\s+from\s+${IDENT}`, "gi"),
  new RegExp(String.raw`\bmerge\s+into\s+${IDENT}`, "gi"),
];
const AUDIT_RE = /(\baudit_logs\b|\bwrite_audit_log\s*\(|_audit\s*\()/i;
const TEMP_RE = /create\s+(?:local\s+)?temp(?:orary)?\s+table\s+(?:if\s+not\s+exists\s+)?"?([a-z_][a-z0-9_]*)"?/gi;

const clean = (t: string) => t.replace(/"/g, "").replace(/^public\./, "").toLowerCase();

export interface Analysis {
  volatile: boolean;
  writes: string[];
  audited: boolean;
  tempTables: string[];
}

export function analyze(def: FnDef): Analysis {
  const body = stripComments(def.body);
  const writes = new Set<string>();
  for (const re of DML_RES) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body))) writes.add(clean(m[1]!));
  }
  const tempTables = new Set<string>();
  TEMP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TEMP_RE.exec(body))) tempTables.add(clean(m[1]!));
  return {
    volatile: !/\b(stable|immutable)\b/i.test(stripComments(def.header)),
    writes: [...writes].sort(),
    audited: AUDIT_RE.test(body),
    tempTables: [...tempTables].sort(),
  };
}

/** Funciones que violan el criterio (sin mirar la allowlist). */
export function unaudited(defs: Map<string, FnDef>): string[] {
  return [...defs.values()]
    .filter((d) => {
      const a = analyze(d);
      return a.volatile && a.writes.length > 0 && !a.audited;
    })
    .map((d) => d.name)
    .sort();
}

const allowlist = JSON.parse(
  fs.readFileSync(path.join(ROOT, "supabase", "security", "internal-audit-allowlist.json"), "utf8"),
).functions as { name: string; reason: string }[];
const allowed = new Set(allowlist.map((f) => f.name));

describe("SEC-42 · las RPC internal_* que escriben auditan", () => {
  const defs = loadInternalFunctions();

  it("encuentra las RPC internas", () => {
    expect(defs.size).toBeGreaterThan(50);
  });

  it("toda internal_* VOLATILE con insert/update/delete referencia la auditoría", () => {
    const bad = unaudited(defs).filter((n) => !allowed.has(n));
    expect(
      bad.map((n) => `${n} (${defs.get(n)!.file}) escribe ${analyze(defs.get(n)!).writes.join(", ")}`),
      `RPC internas que modifican datos sin escribir en audit_logs. Agregá en el cuerpo un insert into audit_logs (o perform write_audit_log(...)) con actor, entidad, before/after y motivo. Si es de lectura y sólo escribe tablas temporales, sumala a supabase/security/internal-audit-allowlist.json con su motivo.`,
    ).toEqual([]);
  });

  it("las de la allowlist sólo escriben tablas temporales propias", () => {
    for (const { name, reason } of allowlist) {
      expect(reason.length, name).toBeGreaterThan(10);
      const def = defs.get(name);
      expect(def, `${name} está en la allowlist pero ya no existe: sacala`).toBeDefined();
      const a = analyze(def!);
      const real = a.writes.filter((t) => !a.tempTables.includes(t));
      expect(real, `${name} (${def!.file}) escribe tablas reales sin auditar: tiene que auditar y salir de la allowlist`).toEqual([]);
      expect(
        a.volatile && a.writes.length > 0 && !a.audited,
        `${name} ya no necesita la excepción (no escribe o ya audita): sacala de la allowlist`,
      ).toBe(true);
    }
  });
});

describe("SEC-42 · el analizador", () => {
  const run = (...files: string[]) => {
    const defs = new Map<string, FnDef>();
    files.forEach((sql, i) => applyMigration(defs, `${i}.sql`, sql));
    return unaudited(defs);
  };

  it("marca una RPC de prueba que escribe sin auditar", () => {
    expect(
      run(`create or replace function public.internal_probe(p_id uuid, p_amount numeric(12,2) default 0)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- audit_logs: pendiente (un comentario no cuenta)
  update tenants t set status = 'suspended' where t.id = p_id;
end $$;`),
    ).toEqual(["internal_probe"]);
  });

  it("acepta la que audita con insert into audit_logs o write_audit_log", () => {
    expect(
      run(
        `create function internal_a() returns void language plpgsql as $fn$ begin delete from plans where id = 1; insert into audit_logs (action) values ('x'); end $fn$;`,
        `create function internal_b() returns void language plpgsql as $$ begin insert into plans values (1); perform write_audit_log('x'); end $$;`,
      ),
    ).toEqual([]);
  });

  it("ignora las stable/immutable y las que no escriben", () => {
    expect(
      run(
        `create function internal_c() returns int language sql stable as $$ select 1 $$;`,
        `create function internal_d() returns setof plans language sql as $$ select * from plans where updated_at > now() $$;`,
      ),
    ).toEqual([]);
  });

  it("usa la última definición y respeta drop function", () => {
    const v1 = `create function internal_e() returns void language plpgsql as $$ begin update plans set x = 1; end $$;`;
    const v2 = `create or replace function internal_e() returns void language plpgsql as $$ begin update plans set x = 1; perform _plan_audit(1); end $$;`;
    expect(run(v1)).toEqual(["internal_e"]);
    expect(run(v1, v2)).toEqual([]);
    expect(run(v2, v1)).toEqual(["internal_e"]);
    expect(run(v1, `drop function if exists public.internal_e();`)).toEqual([]);
  });

  it("distingue tablas temporales de las reales", () => {
    const defs = new Map<string, FnDef>();
    applyMigration(
      defs,
      "x.sql",
      `create function internal_f() returns void language plpgsql as $$ begin
  create temporary table if not exists _t (id int) on commit drop;
  insert into _t select 1; insert into public.tenants (id) values (1);
end $$;`,
    );
    const a = analyze(defs.get("internal_f")!);
    expect(a.writes).toEqual(["_t", "tenants"]);
    expect(a.tempTables).toEqual(["_t"]);
  });
});
