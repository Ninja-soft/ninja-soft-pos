// @vitest-environment node
// OPS-63 (ADR-277): payments.store_id denormalizada desde la venta y
// payments_branch_scope sin el exists sobre sales, con la misma semántica que
// la definición vigente (20261105100000, ADR-080).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270209150000_ops63_payments_store_id.sql";
const BASE = "20261105100000_rls_sucursal_cobros_traslados.sql";
const read = (f: string) =>
  readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);
/** Sin comentarios de línea: para buscar sentencias. */
const code = sql.replace(/--.*$/gm, "");

function policy(src: string, name: string): string {
  const m = src.match(new RegExp(`create policy ${name} on [\\s\\S]*?;`));
  expect(m, name).not.toBeNull();
  return m![0];
}

/** Lógica normalizada: sin `public.`, initplans como tokens, espacios colapsados. */
function logic(p: string): string {
  return p
    .replace(/public\./g, "")
    .replace(/\(select internal_scope\(\)\)/g, "SCOPE")
    .replace(/\(\(select user_allowed_store_ids\(\)\)::uuid\[\]\)/g, "ALLOWED")
    .replace(/\s+/g, " ")
    .trim();
}

function fn(name: string): string {
  const start = code.indexOf(`create or replace function public.${name}()`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = code.indexOf("$$;", start);
  return code.slice(start, end);
}

describe("OPS-63 · payments.store_id", () => {
  it("es la última migración que define payments_branch_scope", () => {
    const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > MIG);
    for (const f of later)
      expect(read(f).includes("create policy payments_branch_scope "), f).toBe(
        false,
      );
    const prev = readdirSync(DIR).filter(
      (f) =>
        f.endsWith(".sql") &&
        f < MIG &&
        read(f).includes("create policy payments_branch_scope "),
    );
    expect(prev).toEqual([BASE]);
  });

  it("la policy previa es el exists sobre sales que se reemplaza", () => {
    expect(logic(policy(read(BASE), "payments_branch_scope"))).toBe(
      "create policy payments_branch_scope on payments as restrictive for select using ( SCOPE or exists ( select 1 from sales s where s.id = payments.sale_id and s.store_id = any ALLOWED ) );",
    );
  });

  it("la nueva policy: restrictive, internal_scope() en initplan, misma lista de sucursales sobre la columna", () => {
    const p = policy(sql, "payments_branch_scope");
    expect(code).toContain(
      "drop policy if exists payments_branch_scope on public.payments;",
    );
    expect(p).toContain("(select public.internal_scope())");
    expect(p).toContain("((select public.user_allowed_store_ids())::uuid[])");
    expect(p).not.toMatch(/is_internal\(\)/);
    expect(p).not.toMatch(/\bexists\b|\bsales\b/);
    expect(logic(p)).toBe(
      "create policy payments_branch_scope on payments as restrictive for select using (SCOPE or store_id = any ALLOWED);",
    );
  });

  it("columna nullable con FK a stores, backfill desde la venta del mismo negocio", () => {
    expect(code).toMatch(
      /add column if not exists store_id uuid references public\.stores\(id\);/,
    );
    expect(code).not.toMatch(/store_id[^;]*not null/);
    const backfill =
      code.match(/update public\.payments p[\s\S]*?;/)?.[0] ?? "";
    expect(backfill).toContain("set store_id = s.store_id");
    expect(backfill).toContain("s.id = p.sale_id");
    expect(backfill).toContain("s.tenant_id = p.tenant_id");
  });

  it("el trigger de payments toma siempre la sucursal de la venta (sin la RLS del que escribe)", () => {
    const body = fn("trg_payments_store_id");
    expect(body).toMatch(/security definer/);
    expect(body).toMatch(/set search_path = public, pg_temp/);
    expect(body).toContain("new.store_id := (");
    expect(body).toContain("s.id = new.sale_id");
    expect(body).toContain("s.tenant_id = new.tenant_id");
    expect(code).toMatch(
      /create trigger payments_store_id_sync\s+before insert or update of sale_id, tenant_id, store_id on public\.payments\s+for each row execute function public\.trg_payments_store_id\(\);/,
    );
    expect(code).toContain(
      "revoke all on function public.trg_payments_store_id() from public, anon, authenticated;",
    );
  });

  it("si cambia la sucursal o el negocio de una venta, se propaga a sus cobros", () => {
    const body = fn("trg_sales_store_id_propagate");
    expect(body).toMatch(/security definer/);
    expect(body).toContain("where p.sale_id = new.id");
    expect(code).toMatch(
      /create trigger sales_store_id_propagate\s+after update of store_id, tenant_id on public\.sales/,
    );
    expect(code).toContain(
      "revoke all on function public.trg_sales_store_id_propagate() from public, anon, authenticated;",
    );
  });

  it("índice que cubre la FK de store_id (SEC-19)", () => {
    expect(code).toMatch(
      /create index if not exists payments_store_created_idx\s+on public\.payments \(store_id, created_at desc\);/,
    );
  });

  it("el seed de perf (triggers apagados) carga store_id explícito", () => {
    const seed = readFileSync(
      join(__dirname, "..", "..", "supabase", "seed-perf.sql"),
      "utf8",
    );
    expect(seed).toMatch(
      /insert into public\.payments \(tenant_id, sale_id, store_id,/,
    );
  });
});
