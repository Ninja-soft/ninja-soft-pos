// @vitest-environment node
// =============================================================================
// SEC-67 (ADR-238): anon sólo lee por el Data API las tablas de
// supabase/security/anon-public-tables.json. Recorre cada tabla/vista de
// grants.expected.json con la anon key: las de la allowlist responden, el
// resto da permission denied (42501), no "0 filas por RLS". Las RPC públicas
// (SECURITY DEFINER) siguen andando sin grants de tabla.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción. Sólo lee.
// =============================================================================
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const enabled = Boolean(URL_ && ANON);

const ROOT = path.resolve(__dirname, "..", "..");
const read = (f: string) => JSON.parse(fs.readFileSync(path.join(ROOT, "supabase", "security", f), "utf8"));

describe.skipIf(!enabled)("SEC-67 · anon sin SELECT fuera de la allowlist", () => {
  const anon = () => createClient(URL_!, ANON!, { auth: { persistSession: false } });

  it("cada tabla/vista de public: allowlist legible, el resto 42501", async () => {
    const allow = new Set((read("anon-public-tables.json").tables as { name: string }[]).map((t) => t.name));
    const tables = (read("grants.expected.json").tables as { name: string; kind: string }[]).filter((t) =>
      ["r", "p", "v", "m"].includes(t.kind),
    );
    expect(tables.length).toBeGreaterThan(200);
    const sb = anon();
    const leaks: string[] = [];
    const broken: string[] = [];
    const names = tables.map((t) => t.name);
    for (let i = 0; i < names.length; i += 20) {
      await Promise.all(
        names.slice(i, i + 20).map(async (name) => {
          const { error } = await sb.from(name as never).select("*").limit(1);
          if (allow.has(name)) {
            if (error) broken.push(`${name}: ${error.code} ${error.message}`);
          } else if (!(error?.code === "42501" && /permission denied/i.test(error.message))) {
            leaks.push(`${name}: ${error ? `${error.code} ${error.message}` : "SELECT aceptado"}`);
          }
        }),
      );
    }
    expect(broken, "la allowlist tiene que seguir legible para anon").toEqual([]);
    expect(leaks, "anon no debe tener SELECT fuera de anon-public-tables.json").toEqual([]);
  }, 120_000);

  it("las RPC públicas no dependen de grants de tabla (SECURITY DEFINER)", async () => {
    const sb = anon();
    for (const [fn, args] of [
      ["public_catalog", { p_slug: "sec67-no-existe" }],
      ["public_catalog_order_status", { p_token: "sec67-no-existe" }],
      ["quote_public_get", { p_token: "sec67-no-existe" }],
      ["public_product_sheet", { p_slug: "sec67-no-existe", p_product: "00000000-0000-0000-0000-000000000000" }],
      ["ai_public_config", {}],
    ] as const) {
      const { error } = await sb.rpc(fn as never, args as never);
      // Pueden responder vacío o con un error propio (token inválido, rate
      // limit), nunca con un permission denied (de tabla o de la función) ni
      // con la función inexistente (PGRST202).
      expect(error?.message ?? "", fn).not.toMatch(/permission denied for/i);
      expect(error?.code, fn).not.toBe("PGRST202");
    }
  });
});
