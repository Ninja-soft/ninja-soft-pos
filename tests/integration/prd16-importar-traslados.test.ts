// @vitest-environment node
// =============================================================================
// PRD-16 · importar traslados de stock por XLSX con dry-run (ADR-313,
// migración 20270215110000_prd16_importar_traslados):
//   • Dry-run: con un archivo de 3 traslados predice 3 traslados y N líneas
//     y no escribe nada. Un SKU inexistente da error en esa fila.
//   • Aplicar: crea los traslados por transfer_save + transfer_submit (quedan
//     "programados", nunca recibidos; el stock no se mueve), deja un lote
//     (import_batches) y la auditoría `imported` con el batch_id.
//   • Dentro de la sucursal: movimiento entre depósitos en tránsito.
//   • Deshacer el lote cancela lo que nadie tocó; lo despachado se omite.
//   • Cajero no importa; otro negocio no resuelve sucursales ajenas.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra datos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && ANON && SERVICE);

const STAMP = `prd16-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type User = { id: string; client: SupabaseClient };
const ctx = {} as {
  admin: SupabaseClient;
  tenantA: string;
  tenantB: string;
  owner: User;
  cashier: User;
  ownerB: User;
  userIds: string[];
  centro: string;
  norte: string;
  sur: string;
  yerba: string;
  azucar: string;
  reserva: string;
  batchTransfers: string;
  batchMove: string;
};

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

type Row = { row: number; action: string; message: string | null; kind: string | null; group: number | null; doc: string | null };
type ImportRes = {
  applied: boolean;
  created: number;
  errors: number;
  transfers: number;
  moves: number;
  lines: number;
  batch_id: string | null;
  rows: Row[];
};
type RevertRes = { applied: boolean; reverted: number; skipped_changed: number; errors: number; status: string };

const YERBA = `YER-${STAMP}`;
const AZUCAR = `AZU-${STAMP}`;

async function makeUser(admin: SupabaseClient, email: string, tenantId: string, role: string): Promise<User> {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    app_metadata: { current_tenant_id: tenantId },
  });
  if (error) throw error;
  const id = data.user!.id;
  await admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const { error: tuErr } = await admin.from("tenant_users").insert({ tenant_id: tenantId, user_id: id, role, status: "active" });
  if (tuErr) throw tuErr;
  const client = createClient(URL_!, ANON!, { auth: { persistSession: false } });
  const { error: sErr } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (sErr) throw sErr;
  return { id, client };
}

async function importTransfers(rows: Record<string, unknown>[], apply: boolean, who: User = ctx.owner): Promise<ImportRes> {
  const r = await rpc(who.client, "import_stock_transfers", { p_rows: rows, p_apply: apply, p_file_name: "traslados.xlsx" });
  if (r.error) throw new Error(`import_stock_transfers: ${r.error.message}`);
  return r.data as ImportRes;
}

async function storeQty(storeId: string, productId: string): Promise<number> {
  const { data } = await ctx.admin
    .from("product_stock" as never)
    .select("qty")
    .eq("store_id", storeId)
    .eq("product_id", productId);
  return Number(((data ?? []) as unknown as { qty: number }[])[0]?.qty ?? 0);
}

async function transfersOfA(): Promise<{ id: string; status: string; origin_store_id: string; dest_store_id: string; notes: string | null }[]> {
  const { data } = await ctx.admin
    .from("stock_transfers" as never)
    .select("id, status, origin_store_id, dest_store_id, notes")
    .eq("tenant_id", ctx.tenantA);
  return (data ?? []) as never;
}

const line = (over: Record<string, unknown>) => ({
  origin: `Centro ${STAMP}`,
  dest: `Norte ${STAMP}`,
  sku: YERBA,
  barcode: null,
  qty: 2,
  reference: "PED-1",
  notes: null,
  ...over,
});

// 3 traslados, 4 líneas válidas + 1 SKU inexistente.
const FILE = () => [
  line({ _row: 2 }),
  line({ _row: 3, sku: AZUCAR, qty: 1.5 }),
  line({ _row: 4, reference: "PED-2", qty: 3 }),
  line({ _row: 5, origin: `Norte ${STAMP}`, dest: `Sur ${STAMP}`, reference: "PED-1", qty: 1 }),
  line({ _row: 6, sku: `NOEXISTE-${STAMP}`, reference: "PED-2" }),
];

describe.skipIf(!enabled)("PRD-16 · importar traslados de stock por XLSX", () => {
  beforeAll(async () => {
    const admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.admin = admin;
    ctx.userIds = [];
    const { data: tenants, error } = await admin
      .from("tenants")
      .insert([
        { name: `Tras16 A ${STAMP}`, slug: `tras16a-${STAMP}`, status: "active" },
        { name: `Tras16 B ${STAMP}`, slug: `tras16b-${STAMP}`, status: "active" },
      ])
      .select("id, slug");
    if (error || !tenants) throw error ?? new Error("tenants");
    ctx.tenantA = tenants.find((t) => t.slug === `tras16a-${STAMP}`)!.id;
    ctx.tenantB = tenants.find((t) => t.slug === `tras16b-${STAMP}`)!.id;

    const addons = ["importacion_excel", "multi_sucursal", "stock_sucursales", "traslados", "depositos"];
    const { error: addErr } = await admin.from("subscription_addons").insert([
      ...addons.map((k) => ({ tenant_id: ctx.tenantA, addon_key: k, status: "active", source: "granted" })),
      { tenant_id: ctx.tenantB, addon_key: "importacion_excel", status: "active", source: "granted" },
    ]);
    if (addErr) throw addErr;

    const { data: stores, error: sErr } = await admin
      .from("stores")
      .insert([
        { tenant_id: ctx.tenantA, name: `Centro ${STAMP}`, is_default: true },
        { tenant_id: ctx.tenantA, name: `Norte ${STAMP}`, is_default: false },
        { tenant_id: ctx.tenantA, name: `Sur ${STAMP}`, is_default: false },
      ] as never)
      .select("id, name");
    if (sErr || !stores) throw sErr ?? new Error("stores");
    const byName = (n: string) => (stores as { id: string; name: string }[]).find((s) => s.name === `${n} ${STAMP}`)!.id;
    ctx.centro = byName("Centro");
    ctx.norte = byName("Norte");
    ctx.sur = byName("Sur");

    ctx.owner = await makeUser(admin, `owner-${STAMP}@test.local`, ctx.tenantA, "owner");
    ctx.cashier = await makeUser(admin, `caj-${STAMP}@test.local`, ctx.tenantA, "cashier");
    ctx.ownerB = await makeUser(admin, `owner-b-${STAMP}@test.local`, ctx.tenantB, "owner");
    ctx.userIds.push(ctx.owner.id, ctx.cashier.id, ctx.ownerB.id);

    const { data: prods, error: pErr } = await admin
      .from("products")
      .insert([
        { tenant_id: ctx.tenantA, name: `Yerba ${STAMP}`, sku: YERBA, price: 100, cost: 50, unit: "un" },
        { tenant_id: ctx.tenantA, name: `Azúcar ${STAMP}`, sku: AZUCAR, price: 50, cost: 20, unit: "kg" },
      ] as never)
      .select("id, sku");
    if (pErr || !prods) throw pErr ?? new Error("products");
    ctx.yerba = (prods as { id: string; sku: string }[]).find((p) => p.sku === YERBA)!.id;
    ctx.azucar = (prods as { id: string; sku: string }[]).find((p) => p.sku === AZUCAR)!.id;

    // Stock en el Centro: 10 de yerba (para despachar y para el depósito).
    const adj = await rpc(ctx.owner.client, "adjust_store_stock", {
      p_store_id: ctx.centro,
      p_product_id: ctx.yerba,
      p_variant_id: null,
      p_qty: 10,
      p_mode: "delta",
      p_reason: "purchase",
      p_notes: null,
    });
    if (adj.error) throw new Error(adj.error.message);

    const wh = await rpc(ctx.owner.client, "warehouse_save", {
      p_id: null,
      p_store_id: ctx.centro,
      p_name: "Reserva",
      p_kind: "reserva",
      p_code: `RES-${STAMP}`,
    });
    if (wh.error) throw new Error(wh.error.message);
    ctx.reserva = wh.data as string;
  }, 150_000);

  afterAll(async () => {
    const { admin } = ctx;
    if (!admin) return;
    for (const t of [ctx.tenantA, ctx.tenantB].filter(Boolean)) {
      for (const table of [
        "import_batch_rows",
        "import_batches",
        "stock_transfers",
        "warehouse_moves",
        "warehouse_stock",
        "warehouses",
        "product_stock",
        "stock_movements",
        "products",
        "stores",
        "audit_logs",
        "subscription_addons",
        "tenant_users",
      ]) {
        await admin.from(table as never).delete().eq("tenant_id", t);
      }
      // audit_logs es inmutable (ADR-083): si el negocio no se borra, queda
      // con su sello único.
      await admin.from("tenants").delete().eq("id", t);
    }
    for (const id of ctx.userIds) {
      await admin.from("users").delete().eq("id", id);
      await admin.auth.admin.deleteUser(id);
    }
  }, 120_000);

  it("dry-run: 3 traslados y 4 líneas; el SKU inexistente da error en su fila; nada se escribe", async () => {
    const res = await importTransfers(FILE(), false);
    expect(res.applied).toBe(false);
    expect(res.batch_id).toBeNull();
    expect(res.transfers).toBe(3);
    expect(res.moves).toBe(0);
    expect(res.lines).toBe(4);
    expect(res.created).toBe(4);
    expect(res.errors).toBe(1);
    const bad = res.rows.find((r) => r.row === 6)!;
    expect(bad.action).toBe("error");
    expect(bad.message).toMatch(/import_product_not_found/);
    // Filas 2 y 3 van al mismo traslado.
    const g = (n: number) => res.rows.find((r) => r.row === n)!.group;
    expect(g(2)).toBe(g(3));
    expect(new Set([g(2), g(4), g(5)]).size).toBe(3);

    expect(await transfersOfA()).toHaveLength(0);
    const { count } = await ctx.admin
      .from("import_batches" as never)
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantA);
    expect(count).toBe(0);
  });

  it("aplicar: crea los 3 traslados programados (no recibidos), sin mover stock, con lote y auditoría", async () => {
    const before = await storeQty(ctx.centro, ctx.yerba);
    const res = await importTransfers(FILE(), true);
    expect(res.applied).toBe(true);
    expect(res).toMatchObject({ transfers: 3, lines: 4, created: 4, errors: 1 });
    expect(res.batch_id).toBeTruthy();
    ctx.batchTransfers = res.batch_id!;

    const list = await transfersOfA();
    expect(list).toHaveLength(3);
    for (const t of list) {
      expect(t.status).toBe("scheduled");
      expect(t.notes).toMatch(/Importado de Excel \(traslados\.xlsx\) · Ref\. PED-/);
    }
    const centroNorte = list.filter((t) => t.origin_store_id === ctx.centro && t.dest_store_id === ctx.norte);
    expect(centroNorte).toHaveLength(2);
    const { data: items } = await ctx.admin
      .from("stock_transfer_items" as never)
      .select("transfer_id, product_id, qty_requested")
      .in("transfer_id", list.map((t) => t.id));
    expect((items ?? []).length).toBe(4);

    // Nada se despacha ni se recibe: el stock del origen no cambia.
    expect(await storeQty(ctx.centro, ctx.yerba)).toBe(before);
    expect(await storeQty(ctx.norte, ctx.yerba)).toBe(0);

    const { data: batch } = await ctx.admin
      .from("import_batches" as never)
      .select("entity, status, created_count, error_count, tracked_count, file_name")
      .eq("id", ctx.batchTransfers)
      .single();
    expect(batch).toMatchObject({
      entity: "stock_transfers", status: "applied", created_count: 4, error_count: 1, tracked_count: 3, file_name: "traslados.xlsx",
    });

    const { data: audit } = await ctx.admin
      .from("audit_logs")
      .select("action, entity_type, after_data")
      .eq("tenant_id", ctx.tenantA)
      .eq("action", "imported")
      .eq("entity_type", "stock_transfers");
    expect((audit ?? []).length).toBe(1);
    expect((audit![0]!.after_data as { batch_id: string }).batch_id).toBe(ctx.batchTransfers);
    const { count: submitted } = await ctx.admin
      .from("audit_logs")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantA)
      .eq("action", "transfer_submitted");
    expect(submitted).toBe(3);
  });

  it("dentro de la sucursal: sucursal (salón) → depósito arma un movimiento en tránsito", async () => {
    const rows = [
      line({ _row: 2, dest: `RES-${STAMP}`, reference: null, qty: 4 }),
      line({ _row: 3, dest: `Centro ${STAMP} / Reserva`, reference: null, qty: 1 }),
    ];
    const dry = await importTransfers(rows, false);
    expect(dry).toMatchObject({ moves: 1, transfers: 0, lines: 2, errors: 0 });

    const res = await importTransfers(rows, true);
    expect(res).toMatchObject({ moves: 1, lines: 2, errors: 0 });
    ctx.batchMove = res.batch_id!;
    const { data: moves } = await ctx.admin
      .from("warehouse_moves" as never)
      .select("id, status, dest_warehouse_id, total_units")
      .eq("tenant_id", ctx.tenantA);
    expect(moves).toHaveLength(1);
    expect((moves as unknown as { status: string; dest_warehouse_id: string; total_units: number }[])[0]).toMatchObject({
      status: "in_transit",
      dest_warehouse_id: ctx.reserva,
    });
  });

  it("errores por fila: mismo lugar, depósito de otra sucursal y origen inexistente", async () => {
    const res = await importTransfers(
      [
        line({ _row: 2, dest: `Centro ${STAMP}` }),
        line({ _row: 3, origin: `RES-${STAMP}`, dest: `Norte ${STAMP}` }),
        line({ _row: 4, origin: `Nada ${STAMP}` }),
      ],
      false,
    );
    expect(res.rows.map((r) => [r.row, r.action, r.message?.split(" ")[0]])).toEqual([
      [2, "error", "same_store"],
      [3, "error", "different_store"],
      [4, "error", "import_transfer_origin_not_found"],
    ]);
  });

  it("el cajero no importa y otro negocio no resuelve las sucursales de A", async () => {
    const c = await rpc(ctx.cashier.client, "import_stock_transfers", { p_rows: FILE(), p_apply: false });
    expect(c.error?.message).toMatch(/forbidden/);

    const b = await importTransfers(FILE(), false, ctx.ownerB);
    expect(b.errors).toBe(5);
    expect(b.rows.every((r) => /import_transfer_origin_not_found/.test(r.message ?? ""))).toBe(true);
  });

  it("deshacer: cancela los traslados que nadie tocó y omite el despachado", async () => {
    const list = await transfersOfA();
    // El de PED-2 (sólo yerba, que hay en el Centro).
    const toDispatch = list.find((t) => t.origin_store_id === ctx.centro && /PED-2/.test(t.notes ?? ""))!;
    const d = await rpc(ctx.owner.client, "transfer_dispatch", { p_id: toDispatch.id, p_items: null, p_notes: null });
    expect(d.error).toBeNull();

    const dry = await rpc(ctx.owner.client, "import_revert", { p_batch_id: ctx.batchTransfers, p_apply: false });
    expect(dry.error).toBeNull();
    expect(dry.data as RevertRes).toMatchObject({ applied: false, reverted: 2, skipped_changed: 1, errors: 0 });
    expect((await transfersOfA()).filter((t) => t.status === "cancelled")).toHaveLength(0);

    const rev = await rpc(ctx.owner.client, "import_revert", { p_batch_id: ctx.batchTransfers, p_apply: true });
    expect(rev.error).toBeNull();
    expect(rev.data as RevertRes).toMatchObject({ applied: true, reverted: 2, skipped_changed: 1, status: "partially_reverted" });
    const after = await transfersOfA();
    expect(after.filter((t) => t.status === "cancelled")).toHaveLength(2);
    expect(after.find((t) => t.id === toDispatch.id)!.status).toBe("in_transit");
  });

  it("deshacer el movimiento entre depósitos lo cancela y la mercadería vuelve al salón", async () => {
    const rev = await rpc(ctx.owner.client, "import_revert", { p_batch_id: ctx.batchMove, p_apply: true });
    expect(rev.error).toBeNull();
    expect(rev.data as RevertRes).toMatchObject({ reverted: 1, status: "reverted" });
    const { data: moves } = await ctx.admin
      .from("warehouse_moves" as never)
      .select("status")
      .eq("tenant_id", ctx.tenantA);
    expect((moves as unknown as { status: string }[])[0]!.status).toBe("cancelled");
  });
});
