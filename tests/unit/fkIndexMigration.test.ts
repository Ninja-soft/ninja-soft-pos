// @vitest-environment node
// scripts/security/fk-index-migration.mjs (SEC-19): índices para FKs sin índice.
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

type Fk = { schema: string; table: string; fkey: string; attnums: number[] };
type Item = { table: string; cols: string[]; fkey: string; name: string };
type Plan = { create: { operacion: Item[]; finanzas: Item[] }; skipped: (Fk & { reason: string })[] };
type Model = unknown;
type Mod = {
  parseMigrations: (texts: string[]) => Model;
  resolveFk: (m: Model, fk: Fk) => { cols?: string[]; reason?: string };
  coveringIndex: (m: Model, table: string, cols: string[], opts?: { strictPartial?: boolean }) => string | null;
  indexName: (table: string, cols: string[]) => string;
  domainOf: (table: string) => "operacion" | "finanzas";
  plan: (fks: Fk[], m: Model) => Plan;
  migrationSql: (domain: string, items: Item[]) => string;
  OUT_FILES: Record<"operacion" | "finanzas", string>;
};

const ROOT = path.resolve(__dirname, "..", "..");
let mod: Mod;
beforeAll(async () => {
  mod = (await import(/* @vite-ignore */ pathToFileURL(path.join(ROOT, "scripts", "security", "fk-index-migration.mjs")).href)) as Mod;
});

const fk = (table: string, fkey: string, attnum = 2): Fk => ({ schema: "public", table, fkey, attnums: [attnum] });

const MIGS = [
  `create table if not exists public.orders (
     id uuid primary key default gen_random_uuid(),
     tenant_id uuid not null references tenants(id), -- comentario con references
     store_id uuid references stores(id),
     customer_id uuid references customers(id),
     note text,
     unique (tenant_id, note)
   );
   create index if not exists orders_store_idx on public.orders (store_id, created_at desc);
   create index orders_customer_partial_idx on orders (customer_id) where status = 'open';`,
  `alter table orders add column if not exists seller_id uuid references users(id),
     add column voided_by uuid references users(id);
   alter table orders add constraint orders_parent_link foreign key (parent_id) references orders(id);
   create index orders_voided_idx on orders (voided_by);
   drop index if exists public.orders_voided_idx;`,
];

describe("fk-index-migration · modelo de migraciones", () => {
  it("resuelve columnas por convención y por constraint explícito", () => {
    const m = mod.parseMigrations(MIGS);
    expect(mod.resolveFk(m, fk("orders", "orders_seller_id_fkey")).cols).toEqual(["seller_id"]);
    expect(mod.resolveFk(m, fk("orders", "orders_parent_link")).cols).toEqual(["parent_id"]);
    // Columna sin references, nombre fuera de convención o tabla equivocada → no se resuelve.
    expect(mod.resolveFk(m, fk("orders", "orders_note_fkey")).reason).toBeTruthy();
    expect(mod.resolveFk(m, fk("orders", "weird_name")).reason).toBeTruthy();
    expect(mod.resolveFk(m, fk("other", "orders_parent_link")).reason).toBeTruthy();
  });

  it("cobertura por prefijo inicial: índices, PK y unique; parciales como el advisor; drop index", () => {
    const m = mod.parseMigrations(MIGS);
    expect(mod.coveringIndex(m, "orders", ["store_id"])).toBe("orders_store_idx");
    expect(mod.coveringIndex(m, "orders", ["tenant_id"])).toBe("unique(tenant_id, note)");
    expect(mod.coveringIndex(m, "orders", ["id"])).toBe("pk(id)");
    // No es prefijo inicial.
    expect(mod.coveringIndex(m, "orders", ["note"])).toBeNull();
    // Parcial: cuenta como en el advisor; en modo estricto sólo con `<col> is not null`.
    expect(mod.coveringIndex(m, "orders", ["customer_id"])).toBe("orders_customer_partial_idx");
    expect(mod.coveringIndex(m, "orders", ["customer_id"], { strictPartial: true })).toBeNull();
    const nn = mod.parseMigrations([...MIGS, "create index x_idx on orders (customer_id) where customer_id is not null;"]);
    expect(mod.coveringIndex(nn, "orders", ["customer_id"], { strictPartial: true })).toBe("x_idx");
    // Borrado después.
    expect(mod.coveringIndex(m, "orders", ["voided_by"])).toBeNull();
  });

  it("el plan saltea las cubiertas y las no resueltas, con motivo", () => {
    const m = mod.parseMigrations(MIGS);
    const p = mod.plan(
      [fk("orders", "orders_store_id_fkey"), fk("orders", "orders_customer_id_fkey"), fk("orders", "orders_voided_by_fkey"), fk("orders", "nope")],
      m,
    );
    expect(p.create.operacion.map((i) => i.name)).toEqual(["orders_voided_by_fk_idx"]);
    expect(p.skipped.map((s) => s.fkey).sort()).toEqual(["nope", "orders_customer_id_fkey", "orders_store_id_fkey"]);
    expect(p.skipped.find((s) => s.fkey === "orders_store_id_fkey")?.reason).toMatch(/orders_store_idx/);
  });
});

describe("fk-index-migration · nombres y determinismo", () => {
  it("nombre <tabla>_<cols>_fk_idx y recorte a 63 con hash determinista", () => {
    expect(mod.indexName("sales", ["store_id"])).toBe("sales_store_id_fk_idx");
    const t = "platform_billing_settings_with_a_really_long_table_name";
    const a = mod.indexName(t, ["default_interest_policy_id"]);
    const b = mod.indexName(t, ["default_interest_policy_id_2"]);
    expect(a.length).toBeLessThanOrEqual(63);
    expect(b.length).toBeLessThanOrEqual(63);
    expect(a).toMatch(/^platform_billing_settings_.*_[0-9a-f]{6}_fk_idx$/);
    expect(a).not.toBe(b);
    expect(mod.indexName(t, ["default_interest_policy_id"])).toBe(a);
  });

  it("mismo input → mismo SQL, sin importar el orden de entrada", () => {
    const m = mod.parseMigrations(MIGS);
    const fks = [fk("orders", "orders_voided_by_fkey"), fk("orders", "orders_seller_id_fkey")];
    const a = mod.migrationSql("operacion", mod.plan(fks, m).create.operacion);
    const b = mod.migrationSql("operacion", mod.plan([...fks].reverse(), mod.parseMigrations(MIGS)).create.operacion);
    expect(a).toBe(b);
  });

  it("dominio por prefijo de tabla", () => {
    for (const t of ["acc_entries", "treasury_movements", "cheques", "settlement_lines", "platform_charges", "payment_terminals", "tax_regimes", "nubceo_sync", "mp_webhook_events", "arca_settings"])
      expect(mod.domainOf(t), t).toBe("finanzas");
    for (const t of ["sales", "product_stock", "stock_transfers", "delivery_orders", "dining_tables", "appointments", "staff_expenses", "purchase_returns"])
      expect(mod.domainOf(t), t).toBe("operacion");
  });
});

describe("SEC-19 · migraciones commiteadas", () => {
  const files = () => Object.values(mod.OUT_FILES).map((f) => [f, fs.readFileSync(path.join(ROOT, "supabase", "migrations", f), "utf8")] as const);

  it("sólo contienen comentarios y create index if not exists … on public.…", () => {
    const stmt = /^create index if not exists ([a-z_][a-z0-9_]*) on public\.[a-z_][a-z0-9_]* \([a-z_][a-z0-9_]*(, [a-z_][a-z0-9_]*)*\);$/;
    for (const [f, sql] of files()) {
      const lines = sql.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("--"));
      expect(lines.length, f).toBeGreaterThan(0);
      expect(lines.filter((l) => !stmt.test(l)), f).toEqual([]);
      expect(lines.join("\n"), f).not.toMatch(/concurrently|drop |alter /i);
    }
  });

  it("nombres de índice únicos y ≤ 63 caracteres; tablas en su dominio", () => {
    const names = new Set<string>();
    for (const [f, sql] of files()) {
      const domain = f.includes("finanzas") ? "finanzas" : "operacion";
      for (const m of sql.matchAll(/^create index if not exists (\S+) on public\.(\S+) /gm)) {
        const [, name = "", table = ""] = m;
        expect(name.length, name).toBeLessThanOrEqual(63);
        expect(names.has(name), name).toBe(false);
        names.add(name);
        expect(mod.domainOf(table), `${f}: ${table}`).toBe(domain);
      }
    }
    expect(names.size).toBeGreaterThan(200);
  });
});
