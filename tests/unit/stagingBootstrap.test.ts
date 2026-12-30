import { describe, expect, it } from "vitest";
import {
  PROD_REF,
  buildEdgeList,
  buildPlan,
  extractEnvSecrets,
  parseArgs,
  readEdgeList,
  validateDbUrl,
  validateProjectRef,
} from "@/scripts/staging-bootstrap.mjs";

const REF = "abcdefghijklmnopqrst";

describe("staging-bootstrap (OPS-40) · guardarraíl del ref", () => {
  it("rechaza el ref de producción, también en mayúsculas o con espacios", () => {
    expect(() => validateProjectRef(PROD_REF)).toThrow(/PRODUCCIÓN/);
    expect(() => validateProjectRef(PROD_REF.toUpperCase())).toThrow(/PRODUCCIÓN/);
    expect(() => validateProjectRef(` ${PROD_REF} `)).toThrow(/PRODUCCIÓN/);
  });

  it("rechaza un ref vacío o ausente", () => {
    expect(() => validateProjectRef(undefined)).toThrow(/falta --project-ref/);
    expect(() => validateProjectRef("")).toThrow(/falta --project-ref/);
    expect(() => validateProjectRef("   ")).toThrow(/falta --project-ref/);
  });

  it("rechaza refs malformados", () => {
    for (const bad of ["abc", "ABCDEFGHIJKLMNOPQRST", "abcdefghijklmnopqrs1", "abcdefghijklmnopqrstu", "abcdefghij-lmnopqrst", "abc; rm -rf /", `${PROD_REF}x`]) {
      expect(() => validateProjectRef(bad), bad).toThrow();
    }
  });

  it("acepta un ref válido de staging", () => {
    expect(validateProjectRef(REF)).toBe(REF);
  });

  it("buildPlan también aplica el guardarraíl", () => {
    expect(() => buildPlan({ ref: PROD_REF, functions: [], publicFunctions: [] })).toThrow(/PRODUCCIÓN/);
  });
});

describe("staging-bootstrap · STAGING_DB_URL", () => {
  it("exige la URL, la del ref y nunca la de prod", () => {
    expect(() => validateDbUrl(undefined, REF)).toThrow(/exige STAGING_DB_URL/);
    expect(() => validateDbUrl(`postgresql://postgres:x@db.${PROD_REF}.supabase.co:5432/postgres`, REF)).toThrow(/PRODUCCIÓN/);
    expect(() => validateDbUrl("postgresql://postgres:x@db.otroproyectoxxxxxxxx.supabase.co:5432/postgres", REF)).toThrow(/no es del proyecto/);
    expect(() => validateDbUrl(`postgresql://postgres:x@db.${REF}.supabase.co:5432/postgres?host=evil`, REF)).toThrow(/query/);
    expect(() => validateDbUrl(`https://db.${REF}.supabase.co`, REF)).toThrow(/postgres/);
  });

  it("acepta conexión directa y pooler del ref", () => {
    expect(validateDbUrl(`postgresql://postgres:x@db.${REF}.supabase.co:5432/postgres`, REF)).toBeTruthy();
    expect(validateDbUrl(`postgresql://postgres.${REF}:x@aws-0-sa-east-1.pooler.supabase.com:5432/postgres`, REF)).toBeTruthy();
  });
});

describe("staging-bootstrap · extractor de secrets", () => {
  it("dedupe, ordena y separa los provistos por Supabase", () => {
    const res = extractEnvSecrets([
      { file: "a/index.ts", text: `Deno.env.get("ZETA"); Deno.env.get('ALFA'); Deno.env.get("SUPABASE_URL")!;` },
      { file: "b/index.ts", text: `Deno.env.get("ZETA") ?? ""; Deno.env.get( "SUPABASE_SERVICE_ROLE_KEY" ); Deno.env.get("SUPABASE_ANON_KEY"); Deno.env.get("MEDIO")` },
    ]);
    expect(res.toLoad).toEqual(["ALFA", "MEDIO", "ZETA"]);
    expect(res.platform).toEqual(["SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_URL"]);
  });

  it("resuelve constantes y marca lo que no puede resolver", () => {
    const res = extractEnvSecrets([
      { file: "_shared/box.ts", text: `export const KEY_ENV = "SECRETS_ENC_KEY";` },
      { file: "x/index.ts", text: `Deno.env.get(KEY_ENV); Deno.env.get(otraVariable); const e = Deno.env.toObject();` },
    ]);
    expect(res.toLoad).toEqual(["SECRETS_ENC_KEY"]);
    expect(res.unresolved).toEqual(["x/index.ts: otraVariable"]);
    expect(res.dynamic).toEqual(["x/index.ts"]);
  });
});

describe("staging-bootstrap · lista de Edge", () => {
  it("excluye _shared, archivos y carpetas sin index.ts", () => {
    const list = buildEdgeList([
      { name: "zeta_fn", isDir: true, hasIndex: true },
      { name: "_shared", isDir: true, hasIndex: true },
      { name: "sin_index", isDir: true, hasIndex: false },
      { name: "deno.json", isDir: false, hasIndex: false },
      { name: "alfa_fn", isDir: true, hasIndex: true },
    ]);
    expect(list).toEqual(["alfa_fn", "zeta_fn"]);
  });

  it("la lista real del repo no trae _shared y tiene funciones", () => {
    const list = readEdgeList();
    expect(list.length).toBeGreaterThan(10);
    expect(list).not.toContain("_shared");
  });

  it("el plan respeta verify_jwt: --no-verify-jwt sólo en las públicas", () => {
    const steps = buildPlan({ ref: REF, functions: ["mp_webhook", "send_email"], publicFunctions: ["mp_webhook"] });
    const deploys = steps.filter((s) => s.args?.[0] === "functions");
    expect(deploys.map((s) => s.args)).toEqual([
      ["functions", "deploy", "mp_webhook", "--project-ref", REF, "--no-verify-jwt"],
      ["functions", "deploy", "send_email", "--project-ref", REF],
    ]);
    // link → control → push → crons → seeds, antes de las Edge
    expect(steps.slice(0, 6).map((s) => s.display)).toEqual([
      `npx supabase link --project-ref ${REF}`,
      `supabase/.temp/project-ref == ${REF}`,
      "npx supabase db push --linked",
      expect.stringContaining("unschedule-prod-crons"),
      expect.stringContaining("supabase/seed.sql"),
      expect.stringContaining("supabase/seed-demo.sql"),
    ]);
    expect(steps.every((s) => !s.display.includes(PROD_REF))).toBe(true);
  });
});

describe("staging-bootstrap · argumentos", () => {
  it("dry-run por defecto, --execute explícito", () => {
    expect(parseArgs([`--project-ref=${REF}`])).toMatchObject({ ref: REF, execute: false });
    expect(parseArgs([`--project-ref=${REF}`, "--execute"])).toMatchObject({ execute: true });
    expect(() => parseArgs(["--execute", "--dry-run"])).toThrow();
    expect(() => parseArgs(["--force"])).toThrow(/desconocido/);
  });
});
