// @vitest-environment node
// OPS-67 (ADR-281): índices btree redundantes borrados en
// 20270209160000_ops67_indices_redundantes. Cada uno tiene que existir en las
// migraciones anteriores y, después de borrarlo, sus columnas tienen que
// seguir cubiertas como prefijo inicial por el índice que lo reemplaza, con el
// mismo predicado (así la FK que cubría sigue cubierta: SEC-19).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

type Ix = { table: string; cols: string[]; partial: boolean; where: string | null; unique: boolean };
type Model = { indexes: Map<string, Ix>; keys: { table: string; cols: string[]; kind: string; name?: string | null }[] };
type Mod = { parseMigrations: (texts: string[]) => Model };

const ROOT = join(__dirname, "..", "..");
const DIR = join(ROOT, "supabase", "migrations");
const MIG = "20270209160000_ops67_indices_redundantes.sql";

/** [tabla, índice borrado, columnas, predicado, lo cubre (índice o "unique(...)")]. */
const DROPPED: [string, string, string[], string | null, string][] = [
  ["brands", "brands_tenant_idx", ["tenant_id"], "deleted_at is null", "brands_tenant_name_idx"],
  ["channel_product_links", "channel_product_links_account_idx", ["account_id"], "deleted_at is null", "channel_product_links_external_uq"],
  ["coupon_redemptions", "coupon_redemptions_coupon_idx", ["coupon_id"], null, "coupon_redemptions_customer_idx"],
  ["customer_account_movements", "cust_account_idx", ["tenant_id", "customer_id"], null, "cam_customer_created_idx"],
  ["delivery_orders", "delivery_orders_tenant_idx", ["tenant_id"], "deleted_at is null", "delivery_orders_status_idx"],
  ["dining_reservations", "dining_reservations_tenant_idx", ["tenant_id"], "deleted_at is null", "dining_reservations_status_idx"],
  ["dunning_events", "idx_dunning_events_tenant", ["tenant_id"], null, "unique(tenant_id, kind, period_key)"],
  ["nubceo_sync", "nubceo_sync_venta_idx", ["tenant_id", "venta_id"], null, "unique(tenant_id, venta_id)"],
  ["payment_plans", "payment_plans_provider_idx", ["tenant_id", "provider_key"], null, "payment_plans_scope_code_uk"],
  ["price_list_items", "idx_price_list_items_list", ["price_list_id"], null, "uq_price_list_items_combo"],
  ["product_kit_components", "pkc_kit_idx", ["kit_product_id"], null, "unique(kit_product_id, component_product_id)"],
  ["product_serials", "psl_tenant_idx", ["tenant_id"], null, "product_serials_lookup_idx"],
  ["product_stock", "product_stock_store_idx", ["store_id"], null, "product_stock_store_product_variant_key"],
  ["stock_reservation_items", "stock_reservation_items_reservation_idx", ["reservation_id"], null, "stock_reservation_items_line_key"],
  ["stock_transfer_items", "stock_transfer_items_transfer_idx", ["transfer_id"], null, "stock_transfer_items_line_key"],
  ["store_credit_movements", "store_credit_customer_idx", ["tenant_id", "customer_id"], null, "store_credit_movements_customer_created_idx"],
  ["subscription_addons", "idx_subscription_addons_tenant", ["tenant_id"], null, "unique(tenant_id, addon_key)"],
  ["subscriptions", "subscriptions_tenant_idx", ["tenant_id"], null, "unique(tenant_id)"],
  ["suppliers", "suppliers_tenant_idx", ["tenant_id"], "deleted_at is null", "suppliers_tenant_lower_name_idx"],
  ["tenant_catalog_purchases", "tenant_catalog_purchases_tenant_idx", ["tenant_id"], null, "unique(tenant_id, catalog_id)"],
  ["tenant_feature_flags", "tenant_feature_flags_tenant_idx", ["tenant_id"], null, "unique(tenant_id, feature_flag_id)"],
  ["tenant_payment_methods", "tenant_payment_methods_tenant_idx", ["tenant_id"], null, "unique(tenant_id, provider_key)"],
  ["tenant_users", "tenant_users_tenant_idx", ["tenant_id"], null, "unique(tenant_id, user_id)"],
  ["tenants", "tenants_slug_idx", ["slug"], null, "unique(slug)"],
  ["warehouse_move_items", "warehouse_move_items_move_idx", ["move_id"], null, "warehouse_move_items_line_key"],
];

const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
const read = (f: string) => readFileSync(join(DIR, f), "utf8");
const norm = (w: string | null) => (w == null ? null : w.replace(/[()\s"]/g, "").toLowerCase());
const prefix = (cols: string[], of: string[]) => cols.length <= of.length && cols.every((c, i) => of[i] === c);

let mod: Mod;
let before: Model;
let after: Model;
beforeAll(async () => {
  mod = (await import(/* @vite-ignore */ pathToFileURL(join(ROOT, "scripts", "security", "fk-index-migration.mjs")).href)) as Mod;
  const idx = files.indexOf(MIG);
  before = mod.parseMigrations(files.slice(0, idx).map(read));
  after = mod.parseMigrations(files.map(read));
});

describe("OPS-67 · índices redundantes", () => {
  it("la migración borra exactamente la lista, por nombre y con if exists", () => {
    const code = read(MIG).replace(/--.*$/gm, "");
    const drops = [...code.matchAll(/drop index if exists public\.(\w+);/g)].map((m) => m[1]);
    expect(drops.sort()).toEqual(DROPPED.map((d) => d[1]).sort());
    expect(code).not.toMatch(/\bcreate\b|\balter table\b|\bconcurrently\b/i);
    expect(code).toMatch(/set lock_timeout/);
  });

  it.each(DROPPED)("%s.%s: existía, no es único y sigue cubierto", (table, name, cols, where, cover) => {
    const ix = before.indexes.get(name);
    expect(ix, `${name} en las migraciones`).toBeDefined();
    expect(ix!.table).toBe(table);
    expect(ix!.cols).toEqual(cols);
    expect(ix!.unique).toBe(false);
    expect(norm(ix!.where)).toBe(norm(where));

    expect(after.indexes.has(name)).toBe(false);

    if (cover.startsWith("unique(")) {
      const kcols = cover.slice(7, -1).split(", ");
      const key = after.keys.find((k) => k.table === table && k.kind !== "pk" && k.cols.join(",") === kcols.join(","));
      expect(key, `${cover} en ${table}`).toBeDefined();
      expect(prefix(cols, kcols)).toBe(true);
    } else {
      // Índice con nombre o constraint unique con nombre (sin predicado).
      const c = after.indexes.get(cover) ?? after.keys.find((k) => k.name === cover);
      expect(c, `${cover} en las migraciones`).toBeDefined();
      expect(c!.table).toBe(table);
      expect(prefix(cols, c!.cols)).toBe(true);
      expect(norm("where" in c! ? c.where : null)).toBe(norm(where));
    }
  });
});

describe("OPS-67 · explain-hot del sync del catálogo", () => {
  it("mide upsert y cierre como postgres, en rollback y con los planes anidados", async () => {
    const eh = await import("@/scripts/explain-hot.mjs");
    const sync = eh.CASES.filter((c: { id: string }) => c.id.startsWith("sync_"));
    expect(sync.map((c: { id: string }) => c.id)).toEqual([
      "sync_upsert_unchanged_full",
      "sync_upsert_unchanged_incremental",
      "sync_upsert_changed",
      "sync_upsert_new",
      "sync_close_5000_full",
      "sync_close_5000_incremental",
      "sync_close_20000_full",
      "sync_close_5000_full_few",
      "sync_close_20000_full_few",
      "sync_close_5000_full_few_prev",
      "sync_close_20000_full_few_prev",
    ]);
    for (const c of sync) {
      expect(c.as).toBe("definer");
      expect(c.nested).toBe(true);
      const sql = eh.explainSql(c, { nested: true });
      expect(sql.startsWith("begin;")).toBe(true);
      expect(sql.trimEnd().endsWith("rollback;")).toBe(true);
      expect(sql).toContain("auto_explain.log_nested_statements = on");
      expect(eh.explainSql(c)).not.toContain("auto_explain");
    }
    expect(eh.nestedPlans("psql:<stdin>:12: NOTICE:  duration: 1.2 ms  plan:\n  Seq Scan on x")).toBe("duration: 1.2 ms  plan:\n  Seq Scan on x");
  });
});

describe("OPS-67 · cierre del sync con id = any(array)", () => {
  const CLOSE = "20270209170000_ops67_catalog_close_any.sql";
  const fnOf = (src: string) => {
    const start = src.indexOf("create or replace function public.catalog_sync_close_store_batch(");
    expect(start).toBeGreaterThanOrEqual(0);
    return src.slice(start, src.indexOf("$function$;", start)).replace(/\r\n/g, "\n").replace(/--.*$/gm, "");
  };

  it("es la última definición y sólo cambia el UPDATE de faltantes", () => {
    const defs = files.filter((f) => read(f).includes("function public.catalog_sync_close_store_batch("));
    expect(defs[defs.length - 1]).toBe(CLOSE);
    const prev = fnOf(read("20261115200000_catalogo_sin_ean.sql"));
    const next = fnOf(read(CLOSE));
    expect(next).toContain("where o.id = any (array(select c.id from _close_page c where c.stale));");
    expect(next).not.toMatch(/from _close_page c\s+where c\.stale and o\.id = c\.id/);
    const strip = (s: string) =>
      s
        .replace(/\s*from _close_page c\s+where c\.stale and o\.id = c\.id;/, "<MARK>")
        .replace(/\s*where o\.id = any \(array\(select c\.id from _close_page c where c\.stale\)\);/, "<MARK>")
        .replace(/\s+/g, " ");
    expect(strip(next)).toBe(strip(prev));
  });

  it("reafirma los grants: sólo service_role", () => {
    const sql = read(CLOSE);
    expect(sql).toMatch(/revoke all on function public\.catalog_sync_close_store_batch\([^)]*\)\s+from public, anon, authenticated;/);
    expect(sql).toMatch(/grant execute on function public\.catalog_sync_close_store_batch\([^)]*\)\s+to service_role;/);
  });
});
