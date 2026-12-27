// @vitest-environment node
// =============================================================================
// Guard estático de SEC-65 (ADR-217): todo bucket público de Storage termina,
// después de aplicar supabase/migrations/ en orden, con allowed_mime_types y
// file_size_limit, sin SVG ni HTML. Un bucket público sin tipos deja servir
// HTML o SVG con script desde una URL pública del proyecto (pentest SEC-50).
//
// Reconoce los dos formatos que usa el repo:
//   insert into storage.buckets (id, name, public[, file_size_limit, allowed_mime_types])
//   values ('x', 'x', true[, N, array[...]]) …
//   update storage.buckets b set allowed_mime_types = array[...], file_size_limit = v.limit_bytes
//   from (values ('x', N::bigint), …) as v(id, limit_bytes) where b.id = v.id;
// No necesita base: corre en el job `quality`.
// =============================================================================
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const MIGRATIONS = path.resolve(__dirname, "..", "..", "supabase", "migrations");

/** Buckets que existen en prod sin migración que los cree (ADR-217). */
const PROD_ONLY_PUBLIC = ["brand-assets"];

interface Bucket {
  public: boolean;
  size: number | null;
  mimes: string[] | null;
}

const parseArray = (s: string) => [...s.matchAll(/'([^']+)'/g)].map((m) => m[1]!);

const INSERT_RE =
  /insert\s+into\s+storage\.buckets\s*\(([^)]*)\)\s*values\s*\(\s*'([^']+)'\s*,\s*'[^']*'\s*,\s*(true|false)\s*(?:,\s*(\d+)\s*,\s*array\s*\[([^\]]*)\])?\s*\)/gi;
const UPDATE_RE =
  /update\s+storage\.buckets\s+\w+\s+set\s+allowed_mime_types\s*=\s*array\s*\[([^\]]*)\]\s*,\s*file_size_limit\s*=\s*v\.limit_bytes\s+from\s*\(\s*values([\s\S]*?)\)\s*as\s+v\s*\(/gi;

function finalState(): Map<string, Bucket> {
  const state = new Map<string, Bucket>();
  for (const id of PROD_ONLY_PUBLIC) state.set(id, { public: true, size: null, mimes: null });
  const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS, f), "utf8").replace(/--[^\n]*/g, "");
    for (const m of sql.matchAll(INSERT_RE)) {
      const id = m[2]!;
      const prev = state.get(id);
      const hasLimits = m[4] !== undefined;
      // "on conflict do nothing" con un bucket ya creado no cambia nada.
      if (prev && !hasLimits) continue;
      state.set(id, {
        public: m[3]!.toLowerCase() === "true",
        size: hasLimits ? Number(m[4]) : null,
        mimes: hasLimits ? parseArray(m[5]!) : null,
      });
    }
    for (const m of sql.matchAll(UPDATE_RE)) {
      const mimes = parseArray(m[1]!);
      for (const v of m[2]!.matchAll(/\(\s*'([^']+)'\s*,\s*(\d+)(?:::bigint)?\s*\)/g)) {
        const prev = state.get(v[1]!);
        if (!prev) continue;
        state.set(v[1]!, { ...prev, size: Number(v[2]), mimes });
      }
    }
  }
  return state;
}

describe("buckets públicos de Storage (SEC-65 · ADR-217)", () => {
  const state = finalState();
  const publicBuckets = [...state.entries()].filter(([, b]) => b.public);

  it("reconoce los 8 buckets públicos conocidos", () => {
    const ids = publicBuckets.map(([id]) => id).sort();
    expect(ids).toEqual(
      expect.arrayContaining([
        "ai-assets",
        "brand-assets",
        "catalog-assets",
        "plan-assets",
        "product-images",
        "tenant-assets",
        "transfer-logos",
        "user-avatars",
      ]),
    );
  });

  it.each(publicBuckets.map(([id, b]) => [id, b] as const))(
    "%s tiene tipos raster y tope de tamaño",
    (_id, b) => {
      expect(b.mimes, "allowed_mime_types").not.toBeNull();
      expect(b.mimes!.length).toBeGreaterThan(0);
      for (const t of b.mimes!) expect(t).toMatch(/^image\/(png|jpeg|webp|gif|avif)$/);
      expect(b.size, "file_size_limit").not.toBeNull();
      expect(b.size!).toBeGreaterThan(0);
      expect(b.size!).toBeLessThanOrEqual(10 * 1024 * 1024);
    },
  );
});
