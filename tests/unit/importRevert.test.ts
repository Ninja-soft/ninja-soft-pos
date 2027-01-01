// @vitest-environment node
// PRD-17 (ADR-306): lotes de importación reversibles. Textos del cliente, unión
// de lotes de los tramos y chequeos estáticos de la migración.
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const rpcMock = vi.fn();
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ rpc: rpcMock }) }));

import { mergeServerResults } from "@/lib/import/engine";
import {
  importRevertErrorMessage,
  importRevertSummary,
  revertImportBatch,
  type ImportRevertResult,
} from "@/lib/import/revert";
import type { ServerImportResult } from "@/lib/import/types";

const ROOT = path.resolve(__dirname, "..", "..");
const SQL = fs.readFileSync(
  path.join(ROOT, "supabase", "migrations", "20270213120000_prd17_importaciones_reversibles.sql"),
  "utf8",
);
const code = SQL.split("\n")
  .filter((l) => !l.trimStart().startsWith("--"))
  .join("\n");

const base: ImportRevertResult = {
  applied: true,
  already_reverted: false,
  batch_id: "b1",
  entity: "products",
  status: "partially_reverted",
  reverted: 3,
  skipped_changed: 1,
  skipped_missing: 0,
  errors: 0,
  warnings: 0,
  rows: [],
};

describe("import_revert · cliente", () => {
  it("resume revisión y resultado en lenguaje simple", () => {
    expect(importRevertSummary(base)).toBe(
      "Se revirtieron 3 filas. 1 se omite porque se cambiaron después de importar.",
    );
    expect(importRevertSummary({ ...base, applied: false, skipped_changed: 0, reverted: 1 })).toBe(
      "Se van a revertir 1 fila.",
    );
    expect(importRevertSummary({ ...base, warnings: 2 })).toMatch(/2 registros creados tienen ventas posteriores/);
    expect(importRevertSummary({ ...base, already_reverted: true })).toMatch(/ya estaba deshecha/);
  });

  it("traduce los errores del servidor", () => {
    expect(importRevertErrorMessage("import_revert_expired")).toMatch(/30 días/);
    expect(importRevertErrorMessage("import_batch_not_found")).toMatch(/No se encontró/);
    expect(importRevertErrorMessage("forbidden")).toMatch(/dueño o un encargado/);
    expect(importRevertErrorMessage("feature_not_in_plan: importacion_excel")).toMatch(/plan/);
    expect(importRevertErrorMessage("otra cosa")).toMatch(/otra cosa/);
  });

  it("llama a import_revert con el lote y el modo", async () => {
    rpcMock.mockResolvedValueOnce({ data: base, error: null });
    await expect(revertImportBatch("b1", true)).resolves.toMatchObject({ reverted: 3 });
    expect(rpcMock).toHaveBeenCalledWith("import_revert", { p_batch_id: "b1", p_apply: true });
    rpcMock.mockResolvedValueOnce({ data: null, error: { message: "forbidden" } });
    await expect(revertImportBatch("b1", false)).rejects.toThrow(/dueño o un encargado/);
  });

  it("junta los lotes de todos los tramos de un archivo", () => {
    const part = (batch: string | null): ServerImportResult => ({
      applied: true,
      created: 1,
      updated: 0,
      skipped: 0,
      errors: 0,
      rows: [],
      batch_id: batch,
    });
    expect(mergeServerResults([part("a"), part(null), part("b")]).batchIds).toEqual(["a", "b"]);
  });
});

describe("migración PRD-17", () => {
  it("nunca borra físicamente ni usa is_internal()", () => {
    expect(code).not.toMatch(/\bdelete\s+from\b/i);
    expect(code).not.toMatch(/is_internal\s*\(/i);
  });

  it("tablas con RLS, lectura por negocio o internal_scope y sin escritura por el Data API", () => {
    for (const t of ["import_batches", "import_batch_rows"]) {
      expect(code).toContain(`alter table ${t} enable row level security;`);
      expect(code).toMatch(new RegExp(`create policy ${t}_select on ${t}\\s+for select using \\(tenant_id = \\(select current_tenant_id\\(\\)\\) or \\(select internal_scope\\(\\)\\)\\)`));
      expect(code).toContain(`revoke all on ${t} from anon, authenticated;`);
      expect(code).toContain(`grant select on ${t} to authenticated;`);
    }
    expect(code).not.toMatch(/grant (insert|update|delete)[^;]* on import_batch/i);
  });

  it("toda función es SECURITY DEFINER o sql con search_path fijo y la RPC pública sólo para authenticated", () => {
    const fns = code.match(/create or replace function [a-z_]+\(/g) ?? [];
    expect(fns.length).toBeGreaterThanOrEqual(11);
    const bodies = code.split(/create or replace function /).slice(1);
    for (const b of bodies) expect(b).toMatch(/set search_path = public, pg_temp/);
    expect(code).toContain("grant execute on function import_revert(uuid, boolean) to authenticated;");
    expect(code).toContain("revoke all on function _import_revert_run(uuid) from public, anon, authenticated;");
    // No recrea create_sale ni _import_exec.
    expect(code).not.toMatch(/function create_sale\b/);
    expect(code).not.toMatch(/function _import_exec\b/);
  });

  it("el revert es dry-run por defecto, con plazo de 30 días y auditoría", () => {
    expect(code).toContain("import_revert(p_batch_id uuid, p_apply boolean default false)");
    expect(code).toContain("interval '30 days'");
    expect(code).toContain("'import_reverted'");
    expect(code).toMatch(/set deleted_at = now\(\)/);
  });

  it("está en grants.expected.json y en el manifiesto de roles", async () => {
    const grants = JSON.parse(fs.readFileSync(path.join(ROOT, "supabase", "security", "grants.expected.json"), "utf8")) as {
      functions: { sig: string; authenticated: boolean; secdef: boolean }[];
      tables: { name: string; authenticated: string; rls: boolean }[];
    };
    expect(grants.functions.find((f) => f.sig === "import_revert(p_batch_id uuid, p_apply boolean)")).toMatchObject({
      authenticated: true,
      secdef: true,
    });
    for (const t of ["import_batches", "import_batch_rows"]) {
      expect(grants.tables.find((x) => x.name === t)).toMatchObject({ authenticated: "s", rls: true });
    }
    const { RPC_ROLE_MANIFEST } = (await import("../fixtures/rpcRoleManifest")) as unknown as {
      RPC_ROLE_MANIFEST: Record<string, { min: string }>;
    };
    expect(RPC_ROLE_MANIFEST["import_revert(p_batch_id uuid, p_apply boolean)"]).toMatchObject({ min: "manager" });
  });
});
