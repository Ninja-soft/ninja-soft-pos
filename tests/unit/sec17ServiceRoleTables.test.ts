// =============================================================================
// SEC-17 · Tablas con RLS sin policies: sólo service_role, a propósito.
//
// Sin base (job quality). Sobre `supabase/security/grants.expected.json` (que
// el job rls compara estricto contra la base local):
//   - toda tabla con RLS y 0 policies está en service-role-tables.json, con
//     grupo y motivo (una tabla nueva obliga a decidir: allowlist o policies);
//   - ninguna tiene grants para anon ni authenticated;
//   - la allowlist no acumula tablas que ya no están en ese estado;
//   - la migración SEC-17 marca el comentario de cada una.
// El control contra el catálogo real está en
// tests/integration/sec17-service-role-tables.test.ts.
// =============================================================================
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..");
const readJson = <T>(f: string): T => JSON.parse(fs.readFileSync(path.join(ROOT, "supabase", "security", f), "utf8")) as T;

type Table = { name: string; kind: string; rls: boolean; policies: number; anon: string; authenticated: string };
type Allow = { groups: Record<string, string>; tables: Record<string, { group: string; reason: string }> };

const expected = readJson<{ tables: Table[] }>("grants.expected.json");
const allow = readJson<Allow>("service-role-tables.json");
const noPolicy = expected.tables.filter((t) => t.kind === "r" && t.rls && t.policies === 0);
const migration = fs.readFileSync(path.join(ROOT, "supabase", "migrations", "20270208240000_sec17_tablas_service_role.sql"), "utf8");

// Tablas service_role only creadas DESPUÉS de SEC-17 (esa migración es
// inmutable): la migración que la crea deja la misma marca en el comentario.
const SEC17_MARKER = "service_role only (RLS sin policy a propósito, SEC-17)";
const POST_SEC17_TABLES: Record<string, string> = {
  // HW-07 (ADR-327): credenciales QR de clientes.
  customer_qr_credentials: "20270217130000_hw07_qr_cliente.sql",
};

describe("SEC-17 · tablas service_role only", () => {
  it("toda tabla con RLS sin policies está en la allowlist documentada", () => {
    const missing = noPolicy.map((t) => t.name).filter((n) => !(n in allow.tables));
    expect(missing, "agregala a supabase/security/service-role-tables.json (grupo + motivo) o creale policies").toEqual([]);
  });

  it("la allowlist no tiene tablas que ya no están en ese estado", () => {
    const names = new Set(noPolicy.map((t) => t.name));
    expect(Object.keys(allow.tables).filter((n) => !names.has(n))).toEqual([]);
  });

  it("ninguna tiene grants para anon ni authenticated", () => {
    const granted = noPolicy.filter((t) => t.anon !== "" || t.authenticated !== "").map((t) => `${t.name} anon=${t.anon} authenticated=${t.authenticated}`);
    expect(granted).toEqual([]);
  });

  it("cada entrada tiene un grupo conocido y un motivo", () => {
    const bad = Object.entries(allow.tables)
      .filter(([, v]) => !(v.group in allow.groups) || !v.reason?.trim())
      .map(([k]) => k);
    expect(bad).toEqual([]);
  });

  it("la migración SEC-17 comenta cada tabla de la allowlist", () => {
    const listed = [...migration.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]);
    const missing = Object.keys(allow.tables).filter((n) => !listed.includes(n) && !POST_SEC17_TABLES[n]);
    expect(missing).toEqual([]);
    for (const [name, file] of Object.entries(POST_SEC17_TABLES)) {
      const sql = fs.readFileSync(path.join(ROOT, "supabase", "migrations", file), "utf8");
      expect(sql, name).toMatch(new RegExp(`comment on table ${name} is[^;]*SEC-17`));
      expect(sql, name).toContain(SEC17_MARKER);
      expect(sql, name).not.toMatch(new RegExp(`create policy[^;]* on ${name}\\b`, "i"));
    }
    expect(migration).not.toMatch(/\bgrant\b[^;]*\bto\b[^;]*\b(anon|authenticated)\b/i);
    expect(migration).not.toMatch(/create policy/i);
  });
});
