// @vitest-environment node
// SEC-70b (ADR-280): platform_request_mp_amount_sync() arma la URL de la Edge
// con platform_secrets.internal_cron ->> 'url' (como los crons de OPS-61) en
// vez de tener el host de prod fijo, y el resto queda igual a la definición de
// 20270106100000_billing_robusto. Además, guard: ninguna función (última
// definición en supabase/migrations/) puede tener el host de prod en el cuerpo.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270209180000_sec70b_mp_amount_url.sql";
const BASE = "20270106100000_billing_robusto.sql";
const FN = "platform_request_mp_amount_sync";
const PROD_HOST = /hrkditzrsavehnhngakb/i;

const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const files = readdirSync(DIR)
  .filter((f) => /^\d{14}_.*\.sql$/.test(f))
  .sort();

interface Def {
  file: string;
  /** `create ... function ... $tag$ cuerpo $tag$` completo. */
  text: string;
  body: string;
}

const CREATE_RE = /create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?"?([a-z0-9_]+)"?\s*\(/gi;
const DROP_RE = /drop\s+function\s+(?:if\s+exists\s+)?(?:public\.)?"?([a-z0-9_]+)"?/gi;

/** Aplica los create/drop function de un archivo, en orden, sobre `defs` (por nombre). */
export function applyFunctions(defs: Map<string, Def>, file: string, src: string): void {
  // Sin líneas de comentario: un `-- drop function x` no borra la definición.
  const sql = src.replace(/^[ \t]*--[^\n]*$/gm, "");
  const events: { pos: number; name: string; def?: Def }[] = [];
  CREATE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CREATE_RE.exec(sql))) {
    const name = m[1]!.toLowerCase();
    let i = CREATE_RE.lastIndex;
    let depth = 1;
    while (depth > 0 && i < sql.length) {
      if (sql[i] === "(") depth++;
      else if (sql[i] === ")") depth--;
      i++;
    }
    const rest = sql.slice(i);
    const tag = /\$([a-z0-9_]*)\$/i.exec(rest);
    if (!tag) throw new Error(`${file}: sin cuerpo $$…$$ en ${name}`);
    const start = tag.index + tag[0].length;
    const end = rest.indexOf(tag[0], start);
    if (end < 0) throw new Error(`${file}: cuerpo sin cerrar en ${name}`);
    events.push({
      pos: m.index,
      name,
      def: { file, text: sql.slice(m.index, i + end + tag[0].length), body: rest.slice(start, end) },
    });
    CREATE_RE.lastIndex = i + end + tag[0].length;
  }
  DROP_RE.lastIndex = 0;
  while ((m = DROP_RE.exec(sql))) events.push({ pos: m.index, name: m[1]!.toLowerCase() });
  events.sort((a, b) => a.pos - b.pos);
  for (const e of events) {
    if (e.def) defs.set(e.name, e.def);
    else defs.delete(e.name);
  }
}

function latestDefs(): Map<string, Def> {
  const defs = new Map<string, Def>();
  for (const f of files) applyFunctions(defs, f, read(f));
  return defs;
}

const defOf = (file: string) => {
  const d = new Map<string, Def>();
  applyFunctions(d, file, read(file));
  const def = d.get(FN);
  expect(def, `${file}: ${FN}`).toBeDefined();
  return def!;
};

describe("SEC-70b · platform_request_mp_amount_sync sin URL de prod", () => {
  const prev = defOf(BASE);
  const next = defOf(MIG);

  it("es la última definición de la función", () => {
    expect(latestDefs().get(FN)?.file).toBe(MIG);
  });

  it("la definición previa tenía el host de prod fijo (lo que se arregla)", () => {
    expect(PROD_HOST.test(prev.body)).toBe(true);
  });

  it("arma la URL con platform_secrets.internal_cron ->> 'url'", () => {
    expect(PROD_HOST.test(read(MIG))).toBe(false);
    expect(next.body).not.toMatch(/https?:\/\/[a-z0-9-]+\.supabase\.co/i);
    expect(next.body).toContain("select secrets into v_sec from platform_secrets where key = 'internal_cron';");
    expect(next.body).toContain("v_url := nullif(btrim(v_sec ->> 'url'), '');");
    expect(next.body).toContain("url := v_url || '/functions/v1/mp_update_subscription_amount',");
  });

  it("sin url o con una url que no es origen: WARNING y null, sin excepción", () => {
    const body = next.body;
    const noUrl = body.slice(body.indexOf("if v_url is null then"));
    expect(noUrl).toMatch(/^if v_url is null then\s+raise warning '[^']*'[^;]*;\s+return null;/);
    expect(body).toContain("if v_url !~ '^https?://[A-Za-z0-9.-]+(:[0-9]+)?$' then");
    expect(body).not.toMatch(/raise\s+exception/i);
    // Las guardas de url van antes del pedido.
    expect(body.indexOf("if v_url is null")).toBeLessThan(body.indexOf("net.http_post"));
  });

  it("firma, SECURITY DEFINER, search_path y grants iguales", () => {
    const header = (t: string) => t.slice(0, t.indexOf("$function$")).replace(/\s+/g, " ").trim();
    expect(header(next.text)).toBe(header(prev.text));
    expect(header(next.text)).toContain("security definer");
    expect(header(next.text)).toContain("set search_path to 'public', 'pg_temp'");
    expect(read(MIG)).toContain(
      "revoke all on function public.platform_request_mp_amount_sync(text) from public, anon, authenticated;",
    );
  });

  it("fuera de la URL y de las guardas nuevas, el cuerpo es el mismo", () => {
    const norm = (b: string) =>
      b
        .replace(/url := 'https:\/\/[^']+\/functions\/v1\/mp_update_subscription_amount'/, "url := URL")
        .replace(/url := v_url \|\| '\/functions\/v1\/mp_update_subscription_amount'/, "url := URL")
        .replace(/\n\s*v_url text;/, "")
        .replace(/\n\s*v_url := [\s\S]*?\n\s*end if;\n\s*if v_url !~[\s\S]*?\n\s*end if;/, "")
        .replace(/\s+/g, " ")
        .trim();
    expect(norm(next.body)).toBe(norm(prev.body));
  });
});

describe("ninguna función vigente tiene el host de prod en el cuerpo (SEC-70b)", () => {
  it("última definición de cada función en supabase/migrations/", () => {
    const bad = [...latestDefs()]
      .filter(([, d]) => PROD_HOST.test(d.body))
      .map(([n, d]) => `${n} (${d.file})`);
    expect(bad, "armá la URL con platform_secrets.internal_cron ->> 'url' (ADR-280)").toEqual([]);
  });

  it("el parser ve las funciones y detecta el host", () => {
    const d = new Map<string, Def>();
    applyFunctions(
      d,
      "x.sql",
      "create or replace function public.f(p numeric(12,2) default 0) returns int language sql as $f$ select 'https://hrkditzrsavehnhngakb.supabase.co' $f$;\n" +
        "create function g() returns int language sql as $$ select 1 $$;\ndrop function if exists g();",
    );
    expect([...d.keys()]).toEqual(["f"]);
    expect(PROD_HOST.test(d.get("f")!.body)).toBe(true);
    expect(latestDefs().size).toBeGreaterThan(100);
  });
});
