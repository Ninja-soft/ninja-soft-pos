import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// OPS-19 (ADR-231) · Guardarraíles del workflow nocturno contra producción.
// El repo es público: el service role no puede salir del paso de la sesión,
// nada se sube como artefacto y el smoke (que escribe en el tenant QA) sólo
// corre con la variable NIGHTLY_PROD_SMOKE=1.

const read = (f: string) => readFileSync(path.resolve(".github/workflows", f), "utf8");
const nightly = read("nightly.yml");
const drift = read("drift.yml");

/** Devuelve el bloque de un step por su `name:` (hasta el próximo step o job). */
function step(src: string, name: string): string {
  const start = src.indexOf(`- name: ${name}`);
  expect(start, `step "${name}"`).toBeGreaterThan(-1);
  const rest = src.slice(start + 1);
  const next = rest.search(/\n {6}- (name|uses):|\n {2}[a-z-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("nightly.yml (OPS-19)", () => {
  it("corre todos los días a las 09:00 UTC y a mano", () => {
    expect(nightly).toContain('- cron: "0 9 * * *"');
    expect(nightly).toMatch(/\n {2}workflow_dispatch:/);
  });

  it("el service role sólo llega al paso de la sesión QA", () => {
    // El gate sólo pregunta si existe (`!= ''`); el valor se lee una sola vez.
    expect(nightly.match(/secrets\.PROD_SERVICE_ROLE_KEY \}\}/g)).toHaveLength(1);
    expect(step(nightly, "Sesión QA")).toContain("SUPABASE_SERVICE_ROLE_KEY: ${{ secrets.PROD_SERVICE_ROLE_KEY }}");
    expect(nightly.match(/SUPABASE_SERVICE_ROLE_KEY/g)).toHaveLength(1);
  });

  it("los tokens de la sesión se enmascaran antes de pasar a $GITHUB_ENV", () => {
    const s = step(nightly, "Sesión QA");
    expect(s.indexOf("::add-mask::$E2E_ACCESS_TOKEN")).toBeLessThan(s.indexOf("GITHUB_ENV"));
    expect(s).toContain("::add-mask::$E2E_REFRESH_TOKEN");
  });

  it("el smoke contra prod exige NIGHTLY_PROD_SMOKE=1, sin reintentos ni trazas", () => {
    expect(step(nightly, "Habilitado y secrets")).toContain('if [ "$ENABLED" != "1" ]');
    expect(step(nightly, "Smoke de piloto contra prod")).toContain("--retries=0 --trace=off");
  });

  it("nunca sube artefactos (las trazas llevan cookies de sesión)", () => {
    expect(nightly).not.toContain("upload-artifact");
  });

  it("el smoke sólo corre desde main y no hereda todos los secrets al drift", () => {
    expect(step(nightly, "Habilitado y secrets")).toContain('"$REF" != "refs/heads/main"');
    const code = nightly.split("\n").filter((l) => !l.trim().startsWith("#"));
    expect(code.some((l) => l.includes("secrets: inherit"))).toBe(false);
  });

  it("sólo los jobs que abren issues tienen issues: write", () => {
    const top = nightly.slice(0, nightly.indexOf("\njobs:"));
    expect(top).not.toContain("issues: write");
  });

  it("el drift corre una sola vez por noche, llamado desde nightly", () => {
    expect(nightly).toContain("uses: ./.github/workflows/drift.yml");
    expect(drift).toMatch(/\n {2}workflow_call:/);
    expect(drift).not.toMatch(/\n {2}schedule:/);
  });
});
