// @vitest-environment node
// SEC-69 (ADR-273): las policies RESTRICTIVE por sucursal de sales,
// cash_shifts, cash_movements y cash_z_closures pasan a internal_scope(), con
// el resto de la expresión idéntico a la definición vigente, y el guardarraíl
// rls_internal_scope_leaks() deja de filtrar por PERMISSIVE.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270209110000_sec69_branch_scope_internal_scope.sql";
const BASE = "20261013110000_personal_por_sucursal.sql";
const read = (f: string) =>
  readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

const POLICIES = {
  cash_shifts_branch_scope: "cash_shifts",
  cash_movements_branch_scope: "cash_movements",
  czc_branch_scope: "cash_z_closures",
  sales_branch_scope: "sales",
} as const;

/** Texto del `create policy <name> ... ;` de un archivo. */
function policy(src: string, name: string): string {
  const m = src.match(new RegExp(`create policy ${name} on [\\s\\S]*?;`));
  expect(m, name).not.toBeNull();
  return m![0];
}

/** Normaliza para comparar la lógica: sin `public.`, sin `(select ...)` del initplan, espacios colapsados. */
function logic(p: string): string {
  return p
    .replace(/public\./g, "")
    .replace(/\(select internal_scope\(\)\)/g, "SCOPE")
    .replace(/\bis_internal\(\)/g, "SCOPE")
    .replace(/\s+/g, " ")
    .trim();
}

describe("SEC-69 · migración de alcance por sucursal", () => {
  it("es la última migración que define estas policies", () => {
    const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > MIG);
    for (const f of later) {
      for (const name of Object.keys(POLICIES)) {
        expect(
          read(f).includes(`create policy ${name} `),
          `${f}: ${name}`,
        ).toBe(false);
      }
    }
  });

  for (const [name, table] of Object.entries(POLICIES)) {
    it(`${name}: restrictive, internal_scope() y misma lógica que ${BASE}`, () => {
      const p = policy(sql, name);
      expect(p).toContain(`on public.${table}`);
      expect(p).toMatch(/as restrictive for select/);
      expect(p).toContain("(select public.internal_scope())");
      expect(p).not.toMatch(/is_internal\(\)/);
      expect(sql).toContain(
        `drop policy if exists ${name} on public.${table};`,
      );
      expect(logic(p)).toBe(logic(policy(read(BASE), name)));
    });
  }

  it("rls_internal_scope_leaks() incluye las RESTRICTIVE", () => {
    const fn = sql.slice(
      sql.indexOf(
        "create or replace function public.rls_internal_scope_leaks()",
      ),
    );
    expect(fn.length).toBeGreaterThan(0);
    const body = fn.slice(0, fn.indexOf("$$;"));
    expect(body).not.toMatch(/permissive\s*=/);
    expect(body).toContain("like '%is_internal()%'");
    expect(body).toContain("'tenant_id', 'user_id'");
    expect(sql).toContain(
      "grant execute on function public.rls_internal_scope_leaks() to service_role;",
    );
    expect(sql).toContain(
      "revoke all on function public.rls_internal_scope_leaks() from public, anon, authenticated;",
    );
  });

  it("ninguna create policy de la migración usa is_internal()", () => {
    const policies = sql.match(/create policy [\s\S]*?;/g) ?? [];
    expect(policies).toHaveLength(4);
    for (const p of policies) expect(p).not.toMatch(/is_internal\(\)/);
  });
});
