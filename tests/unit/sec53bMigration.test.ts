// @vitest-environment node
// SEC-53b (ADR-271): contracción de SEC-53. La migración 20270209100000 borra
// quotes.public_token (token en claro), saca el camino legacy de
// _quote_link_issue / quote_share / quote_email_prepare y recrea
// _quote_snapshot y quote_delete sin la columna. Cada copia tiene que ser la
// última definición + sólo lo marcado entre "-- SEC-53b >>>" / "-- <<< SEC-53b".
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270209100000_sec53b_presupuesto_token_contract.sql";
const SEC53 = "20270208150000_sec53_presupuesto_token_hash.sql";
const BASE = "20261120100100_presupuestos.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

// Función → migración con su última definición anterior y el código que SEC-53b
// saca (o reemplaza) de esa copia; lo nuevo va dentro de los bloques marcados.
const FNS = {
  _quote_link_issue: {
    re: /create or replace function _quote_link_issue\(/,
    base: SEC53,
    edits: [
      ["(p_tenant uuid, p_quote uuid, p_legacy text)", "(p_tenant uuid, p_quote uuid)"],
      ["  v_hash  text;\n", ""],
      [
        "  if p_legacy is not null then\n" +
          "    v_hash := encode(sha256(convert_to(p_legacy, 'UTF8')), 'hex');\n" +
          "    insert into quote_public_links (tenant_id, quote_id, public_token_hash, created_by)\n" +
          "    values (p_tenant, p_quote, v_hash, auth.uid())\n" +
          "    on conflict (public_token_hash) do nothing;\n" +
          "    if exists (select 1 from quote_public_links l\n" +
          "                where l.public_token_hash = v_hash and l.quote_id = p_quote and l.revoked_at is null) then\n" +
          "      return p_legacy;\n" +
          "    end if;\n" +
          "  end if;\n",
        "",
      ],
    ],
  },
  quote_share: {
    re: /create or replace function quote_share\(/,
    base: SEC53,
    edits: [
      ["  v_token := _quote_link_issue(v_tenant, p_id, v_q.public_token);\n", ""],
      ["  if v_q.public_token is null or v_q.status = 'draft' then\n", ""],
      [
        "    perform _quote_audit(v_tenant, p_id, 'quote_shared',\n" +
          "      jsonb_build_object('status', v_q.status), jsonb_build_object('status', case when v_q.status = 'draft' then 'sent' else v_q.status end));\n" +
          "  end if;\n",
        "",
      ],
    ],
  },
  quote_email_prepare: {
    re: /create or replace function quote_email_prepare\(/,
    base: SEC53,
    edits: [["  v_token := _quote_link_issue(v_tenant, p_id, v_q.public_token);\n", ""]],
  },
  _quote_snapshot: {
    re: /create or replace function _quote_snapshot\(/,
    base: BASE,
    edits: [["    'quote', to_jsonb(q) - 'public_token',\n", ""]],
  },
  quote_delete: {
    re: /create or replace function quote_delete\(/,
    base: BASE,
    edits: [["  update quotes set deleted_at = now(), public_token = null, updated_by = auth.uid() where id = p_id;\n", ""]],
  },
} as const;
type Fn = keyof typeof FNS;

const body = (s: string, re: RegExp) => {
  const i = s.search(re);
  expect(i, String(re)).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end) + "\n";
};
/** Sin líneas de comentario (los bloques SEC-53 de la copia base son sólo marcas). */
const code = (s: string) =>
  s
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n");
const stripMine = (s: string) => code(s.replace(/[ \t]*-- SEC-53b >>>[\s\S]*?-- <<< SEC-53b\n/g, ""));
const blocks = (s: string) => code([...s.matchAll(/-- SEC-53b >>>([\s\S]*?)-- <<< SEC-53b/g)].map((m) => m[1]).join("\n"));
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

describe("migración SEC-53b", () => {
  for (const fn of Object.keys(FNS) as Fn[]) {
    it(`${fn} = la última definición + sólo lo marcado`, () => {
      const f = FNS[fn];
      let orig = code(body(read(f.base), f.re));
      for (const [from, to] of f.edits) {
        expect(orig.split(from).length, `${fn}: ${from}`).toBe(2);
        orig = orig.replace(from, to);
      }
      const mine = body(sql, f.re);
      expect(mine).toMatch(/-- SEC-53b >>>/);
      expect(norm(stripMine(mine))).toBe(norm(orig));
    });

    it(`${fn}: no hay definición entre la base y esta migración, ni posterior`, () => {
      const files = readdirSync(DIR).filter((x) => x.endsWith(".sql"));
      const any = new RegExp(`function (public\\.)?${fn}\\(`);
      for (const x of files.filter((x) => x > FNS[fn].base && x < MIG)) expect(read(x), x).not.toMatch(FNS[fn].re);
      for (const x of files.filter((x) => x > MIG)) expect(read(x), x).not.toMatch(any);
    });
  }

  it("ninguna copia lee ni escribe quotes.public_token", () => {
    for (const fn of Object.keys(FNS) as Fn[]) {
      expect(code(body(sql, FNS[fn].re)), fn).not.toMatch(/public_token(?!_hash)/);
      expect(code(body(sql, FNS[fn].re)), fn).not.toMatch(/p_legacy/);
    }
    for (const fn of ["quote_share", "quote_email_prepare"] as const) {
      expect(blocks(body(sql, FNS[fn].re))).toContain("v_token := _quote_link_issue(v_tenant, p_id);");
    }
    expect(blocks(body(sql, FNS.quote_share.re))).toContain("perform _quote_audit(v_tenant, p_id, 'quote_shared',");
    expect(blocks(body(sql, FNS._quote_snapshot.re))).toContain("'quote', to_jsonb(q),");
    const del = blocks(body(sql, FNS.quote_delete.re));
    expect(del).toContain("update quotes set deleted_at = now(), updated_by = auth.uid() where id = p_id;");
    expect(norm(del)).toContain(
      "update quote_public_links set revoked_at = now() where quote_id = p_id and tenant_id = v_tenant and revoked_at is null;",
    );
  });

  it("re-backfill antes de borrar la columna y drops en orden", () => {
    const back = sql.indexOf("insert into quote_public_links (tenant_id, quote_id, public_token_hash, created_at, created_by)");
    const drop = sql.indexOf("alter table quotes drop column if exists public_token;");
    expect(back).toBeGreaterThan(0);
    expect(drop).toBeGreaterThan(back);
    expect(sql).toContain("where q.public_token is not null and q.deleted_at is null\non conflict (public_token_hash) do nothing;");
    expect(sql.indexOf("drop function if exists _quote_link_issue(uuid, uuid, text);")).toBeGreaterThan(
      sql.indexOf("create or replace function quote_email_prepare("),
    );
    expect(sql).toContain("drop function if exists quote_public_links_backfill();");
    // La función de backfill no se vuelve a crear ni se llama.
    expect(sql).not.toMatch(/create or replace function quote_public_links_backfill/);
    expect(sql).not.toMatch(/select quote_public_links_backfill\(\)/);
  });

  it("grants re-declarados iguales; el helper nuevo sin acceso del cliente", () => {
    expect(sql).toContain("revoke all on function _quote_link_issue(uuid, uuid) from public, anon, authenticated;");
    expect(sql).toContain("revoke all on function quote_share(uuid) from public, anon;");
    expect(sql).toContain("grant execute on function quote_share(uuid) to authenticated;");
    expect(sql).toContain("revoke all on function quote_email_prepare(uuid, text[], text, text) from public, anon;");
    expect(sql).toContain("grant execute on function quote_email_prepare(uuid, text[], text, text) to authenticated;");
    expect(sql).toContain("revoke all on function _quote_snapshot(uuid) from public, anon, authenticated;");
    expect(sql).toContain("revoke all on function quote_delete(uuid) from public, anon;");
    expect(sql).toContain("grant execute on function quote_delete(uuid) to authenticated;");
    expect(sql).not.toMatch(/grant [^;]* on (table )?(public\.)?quote_public_links to (anon|authenticated)/);
  });
});
