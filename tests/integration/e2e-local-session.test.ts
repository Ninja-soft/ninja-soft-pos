// @vitest-environment node
// =============================================================================
// OPS-17 · Tenant QA local + sesión E2E (supabase/seed-e2e.sql, ADR-221).
//
// Corre DESPUÉS de `node scripts/e2e-local-setup.mjs` (job `rls` de CI, o a
// mano con el .env que deja el script) y verifica, como el owner QA y sólo con
// el access token (no rota el refresh token, que el suite necesita):
//   * global-setup de Playwright arma las cookies e imprime "sesión inyectada";
//   * el tenant QA tiene lo que pide tests/e2e/README.md: cuenta_corriente y
//     medidas_bultos, una caja, "E2E Cliente QA" con saldo y un catálogo de
//     Tiendita de regalo con productos;
//   * con la clave de servicio y DB_URL: correr el seed otra vez no duplica nada.
// Sin la sesión local (E2E_* del tenant QA local) se salta.
// =============================================================================
import fs from "node:fs";
import { describe, it, expect, beforeAll, vi } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { isLocalUrl, runSeed } from "@/scripts/seed-demo.mjs";
import { QA_TENANT_ID, SEED_E2E_FILE } from "@/scripts/e2e-local-setup.mjs";

const API = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const ACCESS = process.env.E2E_ACCESS_TOKEN ?? "";
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY ?? "";
const DB_URL = process.env.DB_URL ?? "";
const CUSTOMER = process.env.E2E_CUSTOMER_NAME ?? "E2E Cliente QA";

const enabled = Boolean(
  ACCESS && ANON && isLocalUrl(API) && process.env.E2E_QA_TENANT_ID === QA_TENANT_ID,
);

// En CI (paso "Verificar sesión E2E") la ausencia de la sesión es un error,
// no un skip silencioso.
if (process.env.E2E_REQUIRE_LOCAL_SESSION === "1" && !enabled) {
  throw new Error("[e2e-local] falta la sesión del tenant QA local (¿corrió scripts/e2e-local-setup.mjs?)");
}

type Row = Record<string, unknown>;
let qa: SupabaseClient;

describe.skipIf(!enabled)("e2e local · tenant QA y sesión (OPS-17)", () => {
  beforeAll(() => {
    qa = createClient(API, ANON, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${ACCESS}` } },
    });
  });

  it("global-setup inyecta la sesión del tenant QA", async () => {
    // Vitest define BASE_URL="/" (el base de Vite); el suite usa la URL de la app.
    const prevBase = process.env.BASE_URL;
    process.env.BASE_URL = "http://localhost:3005";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { default: globalSetup } = await import("../e2e/global-setup");
      await globalSetup();
      const lines = log.mock.calls.map((c) => c.join(" "));
      expect(lines.some((l) => l.includes("sesión inyectada"))).toBe(true);
    } finally {
      log.mockRestore();
      process.env.BASE_URL = prevBase;
    }
    const { AUTH_STATE_PATH } = await import("../e2e/support/env");
    const state = JSON.parse(fs.readFileSync(AUTH_STATE_PATH, "utf8")) as {
      cookies: { name: string }[];
    };
    const ref = process.env.E2E_SUPABASE_REF;
    expect(state.cookies.length).toBeGreaterThan(0);
    expect(state.cookies.every((c) => c.name.startsWith(`sb-${ref}-auth-token`))).toBe(true);
  });

  it("el token es del owner QA y Auth lo acepta", async () => {
    const { data, error } = await qa.auth.getUser(ACCESS);
    expect(error).toBeNull();
    expect(data.user?.email).toBe("qa-owner@e2e.ninjasoft.local");
    expect((data.user?.app_metadata as Row).current_tenant_id).toBe(QA_TENANT_ID);
  });

  it("features del README: cuenta_corriente y medidas_bultos", async () => {
    for (const key of ["cuenta_corriente", "medidas_bultos"]) {
      const { data, error } = await qa.rpc("tenant_has_feature_for" as never, {
        p_tenant: QA_TENANT_ID,
        p_key: key,
      } as never);
      expect(error).toBeNull();
      expect(data, key).toBe(true);
    }
  });

  it("una caja configurada", async () => {
    const { data, error } = await qa
      .from("cash_registers")
      .select("id, name")
      .eq("tenant_id", QA_TENANT_ID);
    expect(error).toBeNull();
    expect((data ?? []).length).toBeGreaterThanOrEqual(1);
  });

  it(`"${CUSTOMER}" con cuenta corriente y saldo`, async () => {
    const { data: cust, error } = await qa
      .from("customers")
      .select("id, credit_limit")
      .eq("tenant_id", QA_TENANT_ID)
      .eq("name", CUSTOMER);
    expect(error).toBeNull();
    expect(cust).toHaveLength(1);
    const c = (cust ?? [])[0] as Row;
    expect(Number(c.credit_limit)).toBeGreaterThan(0);
    const { data: movs, error: e2 } = await qa
      .from("customer_account_movements")
      .select("delta")
      .eq("customer_id", c.id as string);
    expect(e2).toBeNull();
    const balance = ((movs ?? []) as Row[]).reduce((a, m) => a + Number(m.delta), 0);
    expect(balance).toBeGreaterThan(0);
  });

  it("catálogo de Tiendita de regalo con productos", async () => {
    const { data: owned, error } = await qa
      .from("tenant_catalog_purchases")
      .select("catalog_id, source")
      .eq("tenant_id", QA_TENANT_ID);
    expect(error).toBeNull();
    expect((owned ?? []).length).toBeGreaterThanOrEqual(1);
    const catalogId = ((owned ?? [])[0] as Row).catalog_id as string;
    const { data: items, error: e2 } = await qa.rpc("catalog_search" as never, {
      p_catalog_id: catalogId,
      p_query: "",
      p_limit: 30,
      p_offset: 0,
    } as never);
    expect(e2).toBeNull();
    expect(((items ?? []) as Row[]).length).toBeGreaterThanOrEqual(1);
  });

  it.skipIf(!SERVICE || !isLocalUrl(DB_URL))("seed idempotente: la segunda corrida no duplica", async () => {
    const admin = createClient(API, SERVICE, { auth: { persistSession: false } });
    const tables = ["tenant_users", "stores", "cash_registers", "products", "customers", "sales", "cash_shifts", "tenant_catalog_purchases"];
    const counts = async () => {
      const out: Record<string, number> = {};
      for (const t of tables) {
        const { count, error } = await admin
          .from(t as never)
          .select("*", { count: "exact", head: true })
          .eq("tenant_id", QA_TENANT_ID);
        if (error) throw error;
        out[t] = count ?? 0;
      }
      const { count } = await admin
        .from("catalog_offers" as never)
        .select("*", { count: "exact", head: true })
        .eq("store_key", "E2EQA");
      out.catalog_offers = count ?? 0;
      return out;
    };
    const before = await counts();
    runSeed(
      { ...process.env, DATABASE_URL: "", DB_URL, SUPABASE_TEST_URL: API },
      { file: SEED_E2E_FILE, marker: "seed_e2e ", label: "seed-e2e" },
    );
    expect(await counts()).toEqual(before);
    expect(before.catalog_offers).toBe(6);
    expect(before.customers).toBe(1);
  }, 120_000);
});
