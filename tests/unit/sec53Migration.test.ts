// @vitest-environment node
// SEC-53 (ADR-260): la migración 20270208150000 guarda el token del link
// público de presupuestos como sha256 en quote_public_links y recrea
// quote_share, quote_email_prepare, quote_public_get y quote_public_respond.
// Cada copia tiene que ser la última definición + sólo lo marcado.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270208150000_sec53_presupuesto_token_hash.sql";
const SEC53B = "20270209100000_sec53b_presupuesto_token_contract.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

// Función → migración con su última definición anterior y líneas que SEC-53 saca.
const FNS = {
  quote_share: {
    re: /create or replace function quote_share\(/,
    base: "20261120100100_presupuestos.sql",
    removed: [
      "  v_token := coalesce(v_q.public_token, _quote_token());\n",
      "     set public_token = v_token,\n         status = case when status = 'draft' then 'sent' else status end,\n",
    ],
  },
  quote_email_prepare: {
    re: /create or replace function quote_email_prepare\(/,
    base: "20261121100000_presupuestos_v2.sql",
    removed: [
      "  v_token := coalesce(v_q.public_token, _quote_token());\n  if v_q.public_token is null then\n    update quotes set public_token = v_token where id = p_id;\n  end if;\n",
    ],
  },
  quote_public_get: {
    re: /create or replace function quote_public_get\(/,
    base: "20270208130000_sec54_presupuesto_publico_estado.sql",
    removed: ["  select * into v_q from quotes where public_token = p_token and deleted_at is null;\n"],
  },
  quote_public_respond: {
    re: /create or replace function quote_public_respond\(/,
    base: "20270208130000_sec54_presupuesto_publico_estado.sql",
    removed: ["    select * into v_q from quotes where public_token = p_token and deleted_at is null for update;\n"],
  },
} as const;
type Fn = keyof typeof FNS;

const body = (s: string, re: RegExp) => {
  const i = s.search(re);
  expect(i, String(re)).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
const strip = (s: string) => s.replace(/[ \t]*-- SEC-53 >>>[\s\S]*?-- <<< SEC-53\n/g, "").replace(/\s+/g, " ");
const block = (b: string) => [...b.matchAll(/-- SEC-53 >>>([\s\S]*?)-- <<< SEC-53/g)].map((m) => m[1]).join("\n");

describe("migración SEC-53", () => {
  for (const fn of Object.keys(FNS) as Fn[]) {
    it(`${fn} = la última definición + sólo lo marcado`, () => {
      const f = FNS[fn];
      let orig = body(read(f.base), f.re) + "\n";
      for (const line of f.removed) {
        expect(orig.split(line).length, `${fn}: ${line}`).toBe(2);
        orig = orig.replace(line, "");
      }
      const mine = body(sql, f.re) + "\n";
      expect(orig.length).toBeGreaterThan(800);
      expect(mine).toMatch(/-- SEC-53 >>>/);
      expect(strip(mine)).toBe(orig.replace(/\s+/g, " "));
    });

    it(`${fn}: no hay definición posterior`, () => {
      // SEC-53b (20270209100000, ADR-271) recrea quote_share / quote_email_prepare
      // sin el camino legacy; tests/unit/sec53bMigration.test.ts compara esa copia.
      const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > MIG && f !== SEC53B);
      for (const f of later) expect(read(f), f).not.toMatch(FNS[fn].re);
      const between = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > FNS[fn].base && f < MIG);
      for (const f of between) expect(read(f), f).not.toMatch(new RegExp(`function (public\\.)?${fn}\\(`));
    });
  }

  it("nunca escribe ni busca por el token en claro", () => {
    for (const fn of Object.keys(FNS) as Fn[]) {
      const b = block(body(sql, FNS[fn].re));
      // Sólo comentarios mencionan public_token = …; el código no.
      const code = b
        .split("\n")
        .filter((l) => !l.trim().startsWith("--"))
        .join("\n");
      expect(code, fn).not.toMatch(/public_token\s*=/);
    }
    for (const fn of ["quote_public_get", "quote_public_respond"] as const) {
      const b = block(body(sql, FNS[fn].re));
      expect(b).toContain("from quote_public_links l");
      expect(b).toContain("l.public_token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')");
      expect(b).toContain("l.revoked_at is null and q.deleted_at is null");
    }
    expect(block(body(sql, FNS.quote_public_respond.re))).toContain("for update of q");
    for (const fn of ["quote_share", "quote_email_prepare"] as const) {
      expect(block(body(sql, FNS[fn].re))).toContain("v_token := _quote_link_issue(v_tenant, p_id, v_q.public_token);");
    }
  });

  it("tabla de hashes sin acceso por el Data API y backfill de los tokens viejos", () => {
    expect(sql).toContain("public_token_hash text not null check (public_token_hash ~ '^[0-9a-f]{64}$')");
    expect(sql).toContain("create unique index if not exists quote_public_links_token_key on quote_public_links (public_token_hash);");
    expect(sql).toContain("alter table quote_public_links enable row level security;");
    expect(sql).toContain("revoke all on table public.quote_public_links from public, anon, authenticated;");
    expect(sql).not.toMatch(/create policy [^;]* on quote_public_links/);
    expect(sql).not.toMatch(/grant [^;]* on (table )?(public\.)?quote_public_links to (anon|authenticated)/);
    expect(sql).toContain("where q.public_token is not null and q.deleted_at is null");
    expect(sql).toContain("select quote_public_links_backfill();");
    expect(sql).toContain("revoke all on function quote_public_links_backfill() from public, anon, authenticated;");
    expect(sql).toContain("revoke all on function _quote_link_issue(uuid, uuid, text) from public, anon, authenticated;");
    // Expand: la columna vieja no se borra ni se vacía en esta migración.
    expect(sql).not.toMatch(/drop column[^;]*public_token/);
    expect(sql).not.toMatch(/update quotes[^;]*set public_token\s*=\s*null/);
  });

  it("_quote_link_issue: token viejo vigente se reusa, si no uno nuevo con sólo el hash y tope de 50", () => {
    const b = body(sql, /create or replace function _quote_link_issue\(/);
    expect(b).toContain("return p_legacy;");
    expect(b).toContain("v_token := _quote_token();");
    expect(b).toContain("encode(sha256(convert_to(v_token, 'UTF8')), 'hex')");
    expect(b).toContain("limit 50");
    expect(b).not.toMatch(/update quotes/);
  });

  it("grants re-declarados iguales", () => {
    expect(sql).toContain("revoke all on function quote_share(uuid) from public, anon;");
    expect(sql).toContain("grant execute on function quote_share(uuid) to authenticated;");
    expect(sql).toContain("revoke all on function quote_email_prepare(uuid, text[], text, text) from public, anon;");
    expect(sql).toContain("grant execute on function quote_email_prepare(uuid, text[], text, text) to authenticated;");
    expect(sql).toContain("revoke all on function quote_public_get(text) from public;");
    expect(sql).toContain("grant execute on function quote_public_get(text) to anon, authenticated;");
    expect(sql).toContain("revoke all on function quote_public_respond(text, boolean, text, text) from public;");
    expect(sql).toContain("grant execute on function quote_public_respond(text, boolean, text, text) to anon, authenticated;");
  });
});
