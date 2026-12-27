// @vitest-environment node
// =============================================================================
// OPS-16 · Seed demo reproducible (supabase/seed-demo.sql, ADR-218).
//
// Corre el seed DOS veces contra el Supabase LOCAL (scripts/seed-demo.mjs: psql
// con DB_URL o docker exec) y verifica:
//   * los conteos esperados y que la segunda corrida no duplica nada;
//   * que los usuarios demo pueden iniciar sesión;
//   * el turno cerrado: 20 ventas, 1 anulada, 1 devolución, Z que cuadra con
//     los movimientos de caja (diferencia 0);
//   * la cuenta corriente del cliente 1;
//   * audit_chain_verify del negocio demo da ok.
// Mismas variables que tests/integration/rls.test.ts; sin ellas se salta.
// =============================================================================
import { describe, it, expect, beforeAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { runSeed } from "@/scripts/seed-demo.mjs";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(URL_ ?? "");
const enabled = Boolean(URL_ && ANON && SERVICE && isLocal);

const TENANT = "d0000000-0000-4000-8000-000000000001";
const REG_CENTRO = "d0000000-0000-4000-8000-0000000000c1";
const CUSTOMER_CC = "d0000000-0000-4000-8002-000000000001";
const PASSWORD = "Demo-ninja-1234!";

type Row = Record<string, unknown>;
type Counts = Record<string, number>;

let admin: SupabaseClient;
let first: Counts;
let second: Counts;
let summary: Record<string, number> | null;

const TABLES = [
  "tenant_users",
  "stores",
  "cash_registers",
  "categories",
  "products",
  "customers",
  "sales",
  "sale_items",
  "payments",
  "sale_returns",
  "cash_shifts",
  "cash_movements",
  "cash_z_closures",
  "stock_movements",
  "customer_account_movements",
  "subscription_addons",
] as const;

async function countOf(table: string) {
  const { count, error } = await admin
    .from(table as never)
    .select("*", { count: "exact", head: true })
    .eq("tenant_id", TENANT);
  if (error) throw new Error(`${table}: ${error.message}`);
  return count ?? 0;
}

async function counts(): Promise<Counts> {
  const out: Counts = {};
  for (const t of TABLES) out[t] = await countOf(t);
  return out;
}

async function rows(table: string, col: string, value: string) {
  const { data, error } = await admin
    .from(table as never)
    .select("*")
    .eq(col, value);
  if (error) throw new Error(`${table}: ${error.message}`);
  return (data ?? []) as unknown as Row[];
}

describe.skipIf(!enabled)("OPS-16 · seed demo", () => {
  beforeAll(async () => {
    admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    summary = runSeed();
    first = await counts();
    runSeed();
    second = await counts();
  }, 240_000);

  it("conteos esperados", () => {
    expect(first).toMatchObject({
      tenant_users: 4,
      stores: 2,
      cash_registers: 2,
      categories: 6,
      products: 30,
      customers: 10,
      sales: 20,
      sale_returns: 1,
      cash_shifts: 1,
      cash_z_closures: 1,
      subscription_addons: 2,
    });
    expect(summary).toMatchObject({
      stores: 2,
      registers: 2,
      products: 30,
      customers: 10,
      sales: 20,
    });
  });

  it("correrlo dos veces no duplica nada", () => {
    expect(second).toEqual(first);
  });

  it("los cuatro usuarios demo inician sesión con su rol", async () => {
    const roles = await rows("tenant_users", "tenant_id", TENANT);
    expect(roles.map((r) => r.role).sort()).toEqual([
      "cashier",
      "manager",
      "owner",
      "viewer",
    ]);
    for (const who of ["owner", "manager", "cashier", "viewer"]) {
      const c = createClient(URL_!, ANON!, { auth: { persistSession: false } });
      const { error } = await c.auth.signInWithPassword({
        email: `${who}@demo.ninjasoft.local`,
        password: PASSWORD,
      });
      expect(error, who).toBeNull();
      // Con su sesión ve los productos del negocio demo (RLS por tenant).
      const { count } = await c
        .from("products")
        .select("*", { count: "exact", head: true });
      expect(count, who).toBe(30);
    }
  });

  it("catálogo: 2 sucursales (una principal), productos con categoría y stock", async () => {
    const stores = await rows("stores", "tenant_id", TENANT);
    expect(stores.filter((s) => s.is_default)).toHaveLength(1);
    const products = await rows("products", "tenant_id", TENANT);
    expect(products.every((p) => p.category_id && Number(p.price) > 0)).toBe(
      true,
    );
    expect(products.every((p) => Number(p.stock) >= 0)).toBe(true);
    expect(products.reduce((a, p) => a + Number(p.stock), 0)).toBeGreaterThan(
      1000,
    );
  });

  it("turno cerrado: 20 ventas, 1 anulada, 1 devolución y el Z cuadra", async () => {
    const [shift] = await rows("cash_shifts", "cash_register_id", REG_CENTRO);
    expect(shift).toMatchObject({ status: "closed", tenant_id: TENANT });
    expect(Number(shift!.difference)).toBe(0);

    const sales = await rows("sales", "cash_shift_id", shift!.id as string);
    expect(sales).toHaveLength(20);
    const completed = sales.filter((s) => s.status === "completed");
    expect(completed).toHaveLength(19);
    expect(sales.filter((s) => s.status === "voided")).toHaveLength(1);

    const returns = await rows("sale_returns", "tenant_id", TENANT);
    expect(returns).toHaveLength(1);
    expect(Number(returns[0]!.total)).toBeGreaterThan(0);

    // Esperado de efectivo desde los movimientos del turno.
    const moves = await rows(
      "cash_movements",
      "cash_shift_id",
      shift!.id as string,
    );
    const net = moves.reduce((a, m) => {
      const amt = Number(m.amount);
      if (m.type === "sale" && m.payment_method === "cash") return a + amt;
      if (m.type === "sale_void" && m.payment_method === "cash") return a - amt;
      if (m.type === "income") return a + amt;
      if (m.type === "expense") return a - amt;
      return a;
    }, 0);
    const expected = Number(shift!.opening_amount) + net;
    expect(Number(shift!.opening_amount)).toBe(20000);
    expect(Number(shift!.expected_amount)).toBe(expected);

    const z = (
      await rows("cash_z_closures", "cash_shift_id", shift!.id as string)
    )[0]!;
    expect(z).toBeDefined();
    expect(Number(z.expected_amount)).toBe(expected);
    expect(Number(z.closing_amount)).toBe(expected);
    expect(Number(z.difference)).toBe(0);
    expect(Number(z.sales_count)).toBe(19);
    expect(Number(z.sales_total)).toBe(
      completed.reduce((a, s) => a + Number(s.total), 0),
    );
    expect(Number(z.voids_count)).toBe(1);
  });

  it("cuenta corriente: el cliente 1 debe la venta a cuenta", async () => {
    const movs = await rows(
      "customer_account_movements",
      "customer_id",
      CUSTOMER_CC,
    );
    expect(movs.length).toBeGreaterThanOrEqual(1);
    expect(movs.reduce((a, m) => a + Number(m.delta), 0)).toBeGreaterThan(0);
  });

  it("audit_chain_verify del negocio demo da ok", async () => {
    const { data, error } = await admin.rpc(
      "audit_chain_verify" as never,
      { p_tenant: TENANT } as never,
    );
    expect(error).toBeNull();
    const res = data as unknown as { ok: boolean; issues: unknown[] };
    expect(res.issues).toEqual([]);
    expect(res.ok).toBe(true);
  });
});
