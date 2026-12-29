// Regla local `no-unscoped-tenant-read` (H118, PLT-37) con el RuleTester de ESLint, y el helper tenantScoped().
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
// ESLint 8 no trae tipos y la regla es CommonJS (la carga `eslint --rulesdir`).
const { RuleTester } = require("eslint");
const rule = require("../../eslint-rules/no-unscoped-tenant-read.js");

const tester = new RuleTester({
  parser: require.resolve("@typescript-eslint/parser"),
  parserOptions: { ecmaVersion: 2022, sourceType: "module" },
});

const options = [{ tables: ["pos_settings", "sales"] }];
const err = (table: string) => ({ messageId: "unscoped", data: { table } });

describe("no-unscoped-tenant-read", () => {
  tester.run("no-unscoped-tenant-read", rule, {
    valid: [
      { code: `supabase.from("pos_settings").select("*").eq("tenant_id", t).maybeSingle();`, options },
      { code: `await supabase.from("sales").select("id").order("created_at").eq("tenant_id", t);`, options },
      { code: `supabase.from("sales").select("id").match({ tenant_id: t, status: "ok" });`, options },
      { code: `supabase.from("sales").select("id").filter("tenant_id", "eq", t);`, options },
      // Tabla sin tenant_id (o no listada).
      { code: `supabase.from("plans").select("*");`, options },
      // Escrituras que devuelven lo escrito.
      { code: `supabase.from("sales").insert(row).select("id").single();`, options },
      { code: `supabase.from("pos_settings").upsert(row).select();`, options },
      // Sin select: no es una lectura.
      { code: `supabase.from("sales").update({ a: 1 }).eq("id", id);`, options },
      // Storage no es una tabla.
      { code: `supabase.storage.from("sales").list();`, options },
      // Filtro agregado después sobre la misma variable.
      {
        code: `let q = supabase.from("sales").select("id").order("n"); if (x) q = q.gte("n", 1); q = q.eq("tenant_id", t);`,
        options,
      },
      { code: `const q = supabase.from("sales").select("id"); const { data } = await q.limit(5).eq("tenant_id", t);`, options },
      { code: `await tenantScoped(supabase.from("sales").select("id"), t).eq("status", "ok");`, options },
    ],
    invalid: [
      { code: `supabase.from("pos_settings").select("*").maybeSingle();`, options, errors: [err("pos_settings")] },
      { code: "await supabase.from(`sales`).select(\"id\").eq(\"id\", id);", options, errors: [err("sales")] },
      { code: `const q = supabase.from("sales").select("id"); await q.eq("status", "ok");`, options, errors: [err("sales")] },
      // tenantScoped sobre otra cosa no cubre la consulta de adentro.
      { code: `foo(supabase.from("sales").select("id"), t);`, options, errors: [err("sales")] },
      // El filtro por tenant en otra tabla no cuenta.
      {
        code: `supabase.from("sales").select("id"); supabase.from("pos_settings").select("*").eq("tenant_id", t);`,
        options,
        errors: [err("sales")],
      },
    ],
  });

  it("la lista de tablas sale de types/database.ts (tenant_id no nulo)", () => {
    const tables: string[] = rule.tenantTablesFromTypes(readFileSync("types/database.ts", "utf8"));
    expect(tables).toContain("pos_settings");
    expect(tables).toContain("tenant_payment_methods");
    expect(tables).toContain("sales");
    // tenant_id nulo: filas globales, se pueden leer sin filtro.
    expect(tables).not.toContain("plans");
    expect(tables).not.toContain("system_emails");
    // Sin tenant_id.
    expect(tables).not.toContain("tenants");
    expect(tables).not.toContain("features");
  });
});

describe("tenantScoped()", () => {
  it("agrega .eq('tenant_id', tenantId) y devuelve el mismo builder para seguir encadenando", async () => {
    const { tenantScoped } = await import("@/lib/supabase/tenantScoped");
    const calls: Array<[string, string]> = [];
    const builder = {
      eq(column: string, value: string) {
        calls.push([column, value]);
        return builder;
      },
    };
    const out = tenantScoped(builder, "t-1");
    expect(out).toBe(builder);
    expect(calls).toEqual([["tenant_id", "t-1"]]);
  });
});
