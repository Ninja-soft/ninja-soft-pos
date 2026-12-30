// @vitest-environment node
// PRD-75 (ADR-270): el número de Z del negocio queda con índice único y lo
// sigue asignando el trigger czc_numbering bajo lock por negocio. Si una
// migración futura recrea el trigger sin lock o con otro alcance, esto falla.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270208250000_prd75_z_numero_unico.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const files = readdirSync(DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();

/** Cuerpo de la última definición de una función en las migraciones. */
function latest(fn: string) {
  const re = new RegExp(`create or replace function (public\\.)?${fn}\\(`);
  for (const f of [...files].reverse()) {
    const s = read(f);
    const i = s.search(re);
    if (i >= 0) return { file: f, body: s.slice(i, i + s.slice(i).search(/\n\$\$;/)) };
  }
  throw new Error(`${fn} no encontrada`);
}

describe("migración PRD-75", () => {
  const sql = read(MIG);

  it("crea el índice único (tenant_id, z_number) idempotente y no toca funciones", () => {
    expect(sql).toMatch(
      /create unique index if not exists czc_tenant_z_number_key\s+on public\.cash_z_closures \(tenant_id, z_number\);/,
    );
    expect(sql).not.toMatch(/create or replace function/i);
    expect(sql).not.toMatch(/\bdrop\b/i);
  });

  it("la última czc_numbering numera por negocio después del lock por negocio", () => {
    const { file, body } = latest("trg_czc_numbering");
    expect(file < MIG).toBe(true);
    const lock = body.indexOf("perform pg_advisory_xact_lock(hashtextextended('czc:' || new.tenant_id::text, 0));");
    const znum = body.indexOf("select coalesce(max(z.z_number), 0) + 1 into new.z_number");
    expect(lock).toBeGreaterThan(0);
    expect(znum).toBeGreaterThan(lock);
    expect(body.slice(znum)).toMatch(/where z\.tenant_id = new\.tenant_id;/);
    expect(body).toMatch(/security definer/);
  });

  it("el trigger sigue BEFORE INSERT sobre cash_z_closures", () => {
    const last = [...files].reverse().find((f) => /create trigger czc_numbering/.test(read(f)))!;
    expect(read(last)).toMatch(
      /create trigger czc_numbering\s+before insert on cash_z_closures\s+for each row execute function trg_czc_numbering\(\);/,
    );
  });
});
