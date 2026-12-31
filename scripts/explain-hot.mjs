#!/usr/bin/env node
// =============================================================================
// scripts/explain-hot.mjs (OPS-44, F4)
//
// Planes de las RPC y consultas calientes con volumen sintético, contra el
// Supabase LOCAL (máquina o CI). Nunca contra prod: usa el mismo guardarraíl
// de scripts/seed-demo.mjs (aborta si la base no es 127.0.0.1 / localhost).
//
//   1. Aplica supabase/seed-load.sql (negocio de 3 sucursales, OPS-43) y
//      supabase/seed-perf.sql (200k catalog_items, 400k catalog_offers, 20k
//      products, 100k sales, 300k payments, 100k cash_movements).
//   2. Corre `explain (analyze, buffers)` de cada caso de CASES como
//      `authenticated` con los claims de un cajero (o del dueño), dentro de
//      una transacción que se descarta (rollback). Las RPC SECURITY DEFINER
//      con EXECUTE adentro sólo muestran un Function Scan: para esas se
//      explica además la consulta interna con los mismos valores.
//   3. Escribe un .txt por caso y un resumen (README.md + summary.json) en
//      --out (default tmp/perf/explain); en Actions, el resumen va a
//      $GITHUB_STEP_SUMMARY.
//
// Uso: pnpm db:start && node scripts/explain-hot.mjs [--out=tmp/perf/explain]
//        [--skip-seed] [--only=catalog_search_co,…]
// =============================================================================
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSeed, runSql, runSqlFull } from "./seed-demo.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SEED_LOAD_FILE = path.join(ROOT, "supabase", "seed-load.sql");
export const SEED_PERF_FILE = path.join(ROOT, "supabase", "seed-perf.sql");

export const TENANT = "10ad0000-0000-4000-8000-000000000001";
export const CATALOG = "10ad0000-0000-4000-8004-000000000001";
export const CASHIER = "10ad0000-0000-4000-8000-0000000000a1"; // sucursal 1
export const OWNER = "10ad0000-0000-4000-8000-0000000000a0";
export const STORE_1 = "10ad0000-0000-4000-8000-0000000000b1";
/** Turno de ayer de la caja 1 (cerrado, ~167 ventas): el Z. */
export const SHIFT_YESTERDAY = "10ad0000-0000-4000-8005-000000000011";
const STORES = "{PERF_A,PERF_B,PERF_C,PERF_D,PERF_E}";

/** Fecha UTC (YYYY-MM-DD) desplazada `days` días; la base local corre en UTC. */
export function isoDay(days = 0, now = new Date()) {
  return new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);
}
// Como el front: PostgREST manda los límites del rango como literales
// timestamptz (con `current_date - 30` el planner no estima el rango y elige
// planes que en la app no salen).
const DAY_0 = `${isoDay(0)}T00:00:00Z`;
const DAY_1 = `${isoDay(1)}T00:00:00Z`;
const DAY_M30 = `${isoDay(-30)}T00:00:00Z`;

/** Literal SQL de texto (comillas simples duplicadas). */
export function lit(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** Claims del JWT de un miembro del negocio de carga. */
export function claimsFor(userId, tenantId = TENANT) {
  return JSON.stringify({
    sub: userId,
    role: "authenticated",
    aud: "authenticated",
    app_metadata: { current_tenant_id: tenantId },
  });
}

/** Patrón LIKE de una palabra, igual que search_like_patterns (sin acentos). */
export function likePattern(word) {
  return `%${word.toLowerCase().replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")}%`;
}

// Consulta interna de catalog_search (20270209120000_ops62_catalog_search_prefijo)
// con los valores ya resueltos (dedupe_by_ean = true, tiendas del catálogo).
// Con 1 o 2 caracteres el título se busca por prefijo (OPS-62, ADR-274).
function catalogSearchInner(q, limit = 30) {
  if (q === "") {
    return `with picked as (
  select distinct on (o.item_id, 0::bigint)
         o.id as offer_id, o.item_id, o.store_key, o.precio, o.precio_lista, o.disponible
    from catalog_offers o
   where o.store_key = any (${lit(STORES)}::text[])
     and o.vendedor_key = ''
     and o.disponible
   order by o.item_id desc, 0::bigint, o.updated_at desc, o.id desc
   limit ${limit} offset 0
)
select p.offer_id, i.titulo, p.precio
  from picked p
  join catalog_items i on i.id = p.item_id
 order by i.titulo, p.offer_id`;
  }
  const escaped = q.replace(/%/g, "\\%").replace(/_/g, "\\_");
  const title = catalogTitleCondition(q);
  const like = title.prefix ? `${escaped.toLowerCase()}%` : `%${escaped}%`;
  return `with cand as (
  select o.id as offer_id, o.item_id, o.store_key, o.precio, o.precio_lista,
         o.disponible, o.updated_at as o_upd, i.titulo
    from catalog_items i
    join catalog_offers o on o.item_id = i.id
   where (${title.column} ${title.op} ${lit(like)}
          or i.ean = any (array[${lit(q)}])
          or (i.ean is null and i.store_scope = any (${lit(STORES)}::text[]) and i.codigo_tienda = ${lit(q)}))
     and o.store_key = any (${lit(STORES)}::text[])
     and o.vendedor_key = ''
), picked as (
  select distinct on (c.item_id) c.*
    from cand c
   order by c.item_id, c.disponible desc, c.o_upd desc, c.offer_id desc
), top as (
  select pk.* from picked pk
   order by pk.disponible desc, pk.titulo, pk.offer_id
   limit ${limit} offset 0
)
select p.offer_id, i.titulo, p.precio
  from top p
  join catalog_items i on i.id = p.item_id
 order by p.disponible desc, p.titulo, p.offer_id`;
}

/** Condición de título de catalog_search: prefijo con 1 o 2 caracteres, si no trigram. */
export function catalogTitleCondition(q) {
  return [...q].length < 3
    ? { prefix: true, column: "lower(i.titulo)", op: "like" }
    : { prefix: false, column: "i.titulo", op: "ilike" };
}

// Consulta interna de product_search: el paso 2 de product_search_ids
// (20270209140000_ops65, SECURITY DEFINER, sin RLS), candidatos por el GIN
// trigram en un CTE materializado, con las palabras ya resueltas y sin marcas
// ni códigos alternativos. Sin texto, la consulta de siempre. Antes de OPS-65
// (ADR-276) corría como `authenticated` y el LIKE, que no es LEAKPROOF, no
// podía usar el GIN por delante de la RLS de products. El paso 1 (recorrido
// por nombre de hasta 500 filas) sólo se ve en el tiempo de la RPC.
export function productSearchInner(q, limit = 50) {
  const filter = q
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .map((w) => ` and (public.product_search_text(p.name, p.sku, p.barcode, p.plu, p.tags) like ${lit(likePattern(w))})`)
    .join("");
  const where = `from public.products p
 where p.tenant_id = ${lit(TENANT)}
   and p.deleted_at is null
   and p.usage <> 'purchase'`;
  if (!filter) return `select p.id ${where}
 order by p.name, p.id
 limit ${limit}`;
  return `with cand as materialized (
select p.id, p.name ${where}${filter}
)
select c.id from cand c
 order by c.name, c.id
 limit ${limit}`;
}

/** Búsquedas de product_search que se miden (OPS-65 suma frecuente, sin resultados y dos palabras). */
export const PRODUCT_SEARCH_QUERIES = ["", "co", "coca", "perf", "zzzz", "gaseosa coca"];
/** Las que salen por el paso 2 (trigram): de esas se explica la consulta interna. */
export const PRODUCT_SEARCH_INNER = ["", "coca", "zzzz", "gaseosa coca"];

// Pagos con tarjeta del período (modules/reports/cardReconciliation.ts):
// payments + sales!inner con la forma que arma PostgREST (inner join lateral
// sobre la venta). Bajo RLS: tenant + payments_branch_scope (exists sobre
// sales) + sales_branch_scope.
const PAYMENTS_LIST = `select p.id, p.method, p.amount, p.created_at, row_to_json(ps.*) as sales
  from payments p
 inner join lateral (
   select s.number, s.status, s.store_id
     from sales s
    where s.id = p.sale_id and s.status <> 'voided'
 ) ps on true
 where p.method = any (array['debit', 'credit'])
   and p.created_at >= ${lit(DAY_M30)}
   and p.created_at < ${lit(DAY_1)}
 order by p.created_at, p.id
 limit 1000 offset 0`;

// OPS-63 (ADR-277): payments_branch_scope previa (20261105100000), con el
// exists sobre sales. Se recrea como postgres dentro de la transacción del
// caso (el rollback la descarta) para medir antes y después en la misma base.
export const PAYMENTS_POLICY_PREV = `drop policy payments_branch_scope on public.payments;
create policy payments_branch_scope on public.payments
  as restrictive for select
  using (
    (select internal_scope())
    or exists (
      select 1 from sales s
       where s.id = payments.sale_id
         and s.store_id = any ((select user_allowed_store_ids())::uuid[])
    )
  );`;

// Ventas del día (modules/sales/api.ts listPaged): página 1 + count exact.
const SALES_TODAY = `select s.*, count(*) over () as total_count
  from sales s
 where s.created_at >= ${lit(DAY_0)}
   and s.created_at < ${lit(DAY_1)}
 order by s.created_at desc
 limit 50`;

// El Z: las agregaciones de close_cash_shift (20270208220000) sobre un turno.
const Z_SALES = `select count(*) filter (where status = 'completed'),
       coalesce(sum(total) filter (where status = 'completed'), 0),
       coalesce(sum(discount_total) filter (where status = 'completed'), 0),
       count(*) filter (where status = 'voided'),
       coalesce(sum(total) filter (where status = 'voided'), 0)
  from sales
 where cash_shift_id = ${lit(SHIFT_YESTERDAY)} and tenant_id = (select current_tenant_id())`;
const Z_MOVES = `select payment_method, sum(amount)
  from cash_movements
 where cash_shift_id = ${lit(SHIFT_YESTERDAY)} and tenant_id = (select current_tenant_id())
 group by payment_method`;

// OPS-64 (ADR-275): top_products (venta rápida) es SECURITY INVOKER y filtra
// sales con "now() - interval '60 days'" bajo la RLS de sales, sale_items y
// products. La RPC sólo muestra un Function Scan (lleva SET search_path, no se
// inlinea): la consulta interna se explica aparte como el mismo usuario. Tres
// variantes: la definición previa (20260531090000, current_tenant_id() sin
// subselect), la previa con el límite como literal timestamptz (para aislar
// el rango de fecha) y la de 20270209130000 ("(select current_tenant_id())").
export const DAY_M60_TS = new Date(Date.now() - 60 * 86_400_000).toISOString();
export function topProductsInner({ since = "now() - interval '60 days'", initPlan = true } = {}) {
  const tenant = initPlan ? "(select current_tenant_id())" : "current_tenant_id()";
  return `select p.*
  from products p
  join sale_items si on si.product_id = p.id
  join sales s on s.id = si.sale_id
 where p.tenant_id = ${tenant}
   and p.deleted_at is null
   and p.is_active
   and s.status = 'completed'
   and s.created_at > ${since}
 group by p.id
 order by sum(si.quantity) desc, p.name
 limit 12`;
}

// OPS-67: sync del catálogo Tiendita (lo que más tiempo de base consume en
// prod, §2 del informe). Las dos RPC escriben, así que corren como postgres
// dentro de la transacción del caso (el rollback descarta todo) sobre el
// catálogo perf de seed-perf.sql. Son plpgsql: el EXPLAIN de la llamada sólo
// da el tiempo total; los planes de cada sentencia de adentro salen de
// auto_explain (log_nested_statements) en una pasada aparte (`nested`).
export const SYNC_RUN = "10ad0000-0000-4000-8008-000000000001";
/** Productos por llamada a catalog_sync_upsert_catalog (MAX_BATCH_ITEMS de la Edge). */
export const SYNC_BATCH_ITEMS = 50;

/** Corrida de sync de prueba (completa o incremental), iniciada ahora. */
export function syncRunSetup(full) {
  return `insert into public.catalog_sync_runs (id, trigger, status, force_full, started_at, feed)
values (${lit(SYNC_RUN)}, 'manual', 'ok', ${full}, now(), jsonb_build_object('full', ${full}));`;
}

/**
 * Lote de SYNC_BATCH_ITEMS productos del feed en _perf_payload (temporal de la
 * transacción), con la forma que manda la Edge:
 *   unchanged: productos y ofertas existentes, iguales a lo guardado;
 *   changed:   los mismos con título y precio nuevos;
 *   new:       EAN que no existen, con 2 ofertas cada uno.
 * Sólo toma EAN que catalog_item_ean() deja igual, para que el upsert caiga
 * sobre la fila existente.
 */
export function syncPayloadSetup(kind) {
  if (kind === "new") {
    return `create temporary table _perf_payload on commit drop as
select jsonb_agg(jsonb_build_object(
         'ean', '7799' || lpad(k::text, 9, '0'), 'scope', '',
         'titulo', 'Perf nuevo OPS-67 #' || k, 'marca', 'Marca perf', 'categoria_path', 'Almacen > Perf nuevo',
         'ofertas', jsonb_build_array(
           jsonb_build_object('store_key', 'PERF_A', 'vendedor_key', '', 'precio', 100 + k, 'precio_lista', 120 + k, 'disponible', true),
           jsonb_build_object('store_key', 'PERF_B', 'vendedor_key', '', 'precio', 101 + k, 'precio_lista', 121 + k, 'disponible', true)))) as p
  from generate_series(1, ${SYNC_BATCH_ITEMS}) k;`;
  }
  const changed = kind === "changed";
  return `create temporary table _perf_payload on commit drop as
select jsonb_agg(jsonb_build_object(
         'ean', i.ean, 'scope', '',
         'titulo', i.titulo${changed ? " || ' v2'" : ""}, 'descripcion', i.descripcion, 'marca', i.marca,
         'categoria_path', i.categoria_path,
         'ofertas', (select jsonb_agg(jsonb_build_object(
                       'store_key', o.store_key, 'vendedor_key', o.vendedor_key, 'vendedor', o.vendedor,
                       'ean_origen', o.ean_origen, 'id_origen', o.id_origen,
                       'precio', o.precio${changed ? " + 1" : ""}, 'precio_lista', o.precio_lista,
                       'disponible', o.disponible, 'estado', o.estado, 'url', o.url,
                       'first_seen_at', o.first_seen_at, 'last_seen_at', o.last_seen_at))
                       from public.catalog_offers o where o.item_id = i.id))) as p
  from (select * from public.catalog_items
         where ean between '7790000100000' and '7790000101999'
           and public.catalog_item_ean(ean) = ean
         order by ean
         limit ${SYNC_BATCH_ITEMS}) i;`;
}

const SYNC_UPSERT = `select public.catalog_sync_upsert_catalog(${lit(SYNC_RUN)}::uuid, (select p from _perf_payload))`;

/** Un lote del cierre de PERF_A (~80k ofertas) desde el principio. */
export function syncCloseSql({ full, limit }) {
  return `select public.catalog_sync_close_store_batch(${lit(SYNC_RUN)}::uuid, 'PERF_A', ${full}, null, null, ${limit}, 0)`;
}

/**
 * Cierre realista de una completa: casi todas las ofertas de PERF_A vinieron
 * en la corrida (feed_seen_at = started_at, now() de la transacción) y sólo
 * las de los productos con item_id múltiplo de 100 (~2,5 % de las de PERF_A)
 * quedaron viejas y se marcan faltantes. Por item_id y no por id: con la carga
 * de seed-perf, los id de PERF_A nunca son múltiplos de 100.
 */
export const SYNC_CLOSE_MOSTLY_SEEN = `update public.catalog_offers set feed_seen_at = now()
 where store_key = 'PERF_A' and item_id % 100 <> 0;
analyze public.catalog_offers;`;

/**
 * Variante del cierre para comparar en la misma base: el UPDATE de faltantes
 * por `id = any(array(...))` (index scan del PK por cada id viejo) en vez del
 * join con _close_page, que no tiene estadísticas (es temporal) y deja al
 * planner suponer la mitad de la página como vieja. Se recrea como postgres
 * dentro de la transacción del caso (el rollback la descarta).
 */
export function syncCloseAnyArraySetup() {
  const src = fs.readFileSync(path.join(ROOT, "supabase", "migrations", "20261115200000_catalogo_sin_ean.sql"), "utf8");
  const start = src.indexOf("create or replace function public.catalog_sync_close_store_batch(");
  const end = src.indexOf("$function$;", start) + "$function$;".length;
  if (start < 0 || end < start) throw new Error("explain-hot: no encontré catalog_sync_close_store_batch");
  const fn = src.slice(start, end);
  const from = `      from _close_page c
     where c.stale and o.id = c.id;`;
  if (!fn.includes(from)) throw new Error("explain-hot: cambió el UPDATE de catalog_sync_close_store_batch");
  return fn.replace(from, `     where o.id = any (array(select c.id from _close_page c where c.stale));`);
}

/** auto_explain de las sentencias anidadas (plpgsql), como NOTICE al cliente. */
export const AUTO_EXPLAIN_NESTED = `set local auto_explain.log_min_duration = 0;
set local auto_explain.log_analyze = on;
set local auto_explain.log_buffers = on;
set local auto_explain.log_timing = on;
set local auto_explain.log_nested_statements = on;
set local auto_explain.log_level = 'notice';
set local client_min_messages = notice;`;

/**
 * Casos: id (nombre del archivo), título, quién corre (cajero/dueño) y SQL.
 * "definer": como postgres (dueño de las funciones SECURITY DEFINER, sin RLS),
 * para la consulta interna de catalog_search y de product_search_ids tal como
 * corre dentro de la RPC.
 * "setup": SQL opcional que corre como postgres antes de cambiar de rol, dentro
 * de la misma transacción (se descarta con el rollback).
 * "nested": además, una pasada con auto_explain para ver los planes de las
 * sentencias de una función plpgsql (OPS-67).
 * @type {{ id: string, title: string, as: "cashier" | "owner" | "definer", sql: string, setup?: string, nested?: boolean }[]}
 */
export const CASES = [
  ...["", "c", "co", "coca"].flatMap((q) => {
    const slug = q || "vacio";
    return [
      { id: `catalog_search_${slug}`, title: `catalog_search('${q}') · RPC`, as: "cashier", sql: `select * from catalog_search(${lit(CATALOG)}::uuid, ${lit(q)}, 30, 0)` },
      { id: `catalog_search_${slug}_inner`, title: `catalog_search('${q}') · consulta interna`, as: "definer", sql: catalogSearchInner(q) },
    ];
  }),
  ...PRODUCT_SEARCH_QUERIES.flatMap((q) => {
    const slug = q.replace(/\s+/g, "_") || "vacio";
    const rpc = { id: `product_search_${slug}`, title: `product_search('${q}', 50) · RPC`, as: "cashier", sql: `select * from product_search(${lit(q)}, 50, true)` };
    if (!PRODUCT_SEARCH_INNER.includes(q)) return [rpc];
    return [rpc, { id: `product_search_${slug}_inner`, title: `product_search('${q}', 50) · consulta interna`, as: "definer", sql: productSearchInner(q) }];
  }),
  { id: "payments_list_cashier", title: "Pagos con tarjeta 30 días · cajero (1 sucursal)", as: "cashier", sql: PAYMENTS_LIST },
  { id: "payments_list_owner", title: "Pagos con tarjeta 30 días · dueño (3 sucursales)", as: "owner", sql: PAYMENTS_LIST },
  { id: "payments_list_cashier_prev_policy", title: "Pagos con tarjeta 30 días · cajero · policy previa a OPS-63", as: "cashier", sql: PAYMENTS_LIST, setup: PAYMENTS_POLICY_PREV },
  { id: "payments_list_owner_prev_policy", title: "Pagos con tarjeta 30 días · dueño · policy previa a OPS-63", as: "owner", sql: PAYMENTS_LIST, setup: PAYMENTS_POLICY_PREV },
  { id: "sales_today_cashier", title: "Ventas del día · cajero", as: "cashier", sql: SALES_TODAY },
  { id: "sales_today_owner", title: "Ventas del día · dueño", as: "owner", sql: SALES_TODAY },
  { id: "z_sales", title: "Z · totales de ventas del turno", as: "cashier", sql: Z_SALES },
  { id: "z_cash_movements", title: "Z · movimientos por medio", as: "cashier", sql: Z_MOVES },
  ...[
    ["cashier", "cajero"],
    ["owner", "dueño"],
  ].flatMap(([as, who]) => [
    { id: `top_products_${as}`, title: `top_products(12) · RPC · ${who}`, as, sql: "select * from top_products(12)" },
    { id: `top_products_${as}_inner`, title: `top_products · consulta interna (OPS-64) · ${who}`, as, sql: topProductsInner() },
    { id: `top_products_${as}_inner_prev`, title: `top_products · consulta interna previa · ${who}`, as, sql: topProductsInner({ initPlan: false }) },
    { id: `top_products_${as}_inner_prev_literal`, title: `top_products · previa con literal timestamptz · ${who}`, as, sql: topProductsInner({ initPlan: false, since: `${lit(DAY_M60_TS)}::timestamptz` }) },
  ]),
  // OPS-67: sync del catálogo (escriben; rollback).
  ...[
    ["unchanged_full", "unchanged", true, "sin cambios · completa"],
    ["unchanged_incremental", "unchanged", false, "sin cambios · incremental"],
    ["changed", "changed", true, "título y precio nuevos · completa"],
    ["new", "new", true, "productos nuevos · completa"],
  ].map(([slug, kind, full, label]) => ({
    id: `sync_upsert_${slug}`,
    title: `catalog_sync_upsert_catalog(${SYNC_BATCH_ITEMS} productos, ${label})`,
    as: "definer",
    sql: SYNC_UPSERT,
    setup: `${syncRunSetup(full)}\n${syncPayloadSetup(kind)}`,
    nested: true,
  })),
  ...[
    [5000, true],
    [5000, false],
    [20000, true],
  ].map(([limit, full]) => ({
    id: `sync_close_${limit}_${full ? "full" : "incremental"}`,
    title: `catalog_sync_close_store_batch(PERF_A, ${limit}, ${full ? "completa: marca faltantes" : "incremental: sólo cuenta"})`,
    as: "definer",
    sql: syncCloseSql({ full, limit }),
    setup: syncRunSetup(true),
    nested: true,
  })),
  ...[
    ["", "join con _close_page (vigente)", ""],
    ["_any", "id = any(array(...))", syncCloseAnyArraySetup()],
  ].flatMap(([suffix, label, fn]) =>
    [5000, 20000].map((limit) => ({
      id: `sync_close_${limit}_full_few${suffix}`,
      title: `catalog_sync_close_store_batch(PERF_A, ${limit}, completa, ~2,5 % faltantes) · ${label}`,
      as: "definer",
      sql: syncCloseSql({ full: true, limit }),
      setup: [syncRunSetup(true), SYNC_CLOSE_MOSTLY_SEEN, fn].filter(Boolean).join("\n"),
      nested: true,
    })),
  ),
];

/** SQL que corre un caso: rol authenticated + claims (o definer), explain, rollback. */
export function explainSql(c, { nested = false } = {}) {
  const user = c.as === "owner" ? OWNER : CASHIER;
  const role =
    c.as === "definer"
      ? ""
      : `set local role authenticated;
select set_config('request.jwt.claims', ${lit(claimsFor(user))}, true) \\g /dev/null
`;
  const setup = c.setup ? `${c.setup}\n` : "";
  const auto = nested ? `${AUTO_EXPLAIN_NESTED}\n` : "";
  return `begin;
${setup}${auto}${role}explain (analyze, buffers, verbose off, costs on, timing on, summary on)
${c.sql};
rollback;
`;
}

/** Tiempo de ejecución del plan (ms) o null. */
export function executionMs(plan) {
  const m = plan.match(/Execution Time: ([\d.]+) ms/);
  return m ? Number(m[1]) : null;
}

/** Nodos de scan secuencial sobre tablas (no sobre CTEs ni funciones). */
export function seqScans(plan) {
  return [...plan.matchAll(/Seq Scan on (\w+)/g)].map((m) => m[1]);
}

/** NOTICE de auto_explain del stderr de psql, sin el prefijo "psql:<stdin>:N: NOTICE:". */
export function nestedPlans(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((l) => l.replace(/^psql:[^:]*:\d+: /, "").replace(/^NOTICE:  /, ""))
    .join("\n")
    .trim();
}

function parseArgs(argv) {
  const opts = { out: "tmp/perf/explain", skipSeed: false, only: null };
  for (const a of argv) {
    if (a.startsWith("--out=")) opts.out = a.slice(6);
    else if (a === "--skip-seed") opts.skipSeed = true;
    else if (a.startsWith("--only=")) opts.only = new Set(a.slice(7).split(","));
    else throw new Error(`explain-hot: argumento desconocido ${a}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const out = path.resolve(ROOT, opts.out);
  fs.mkdirSync(out, { recursive: true });

  if (!opts.skipSeed) {
    const load = runSeed(process.env, { file: SEED_LOAD_FILE, marker: "seed_load ", label: "seed-load" });
    console.log("[explain-hot] seed-load:", JSON.stringify(load));
    const t0 = Date.now();
    const perf = runSeed(process.env, { file: SEED_PERF_FILE, marker: "seed_perf ", label: "seed-perf" });
    console.log(`[explain-hot] seed-perf (${Math.round((Date.now() - t0) / 1000)} s):`, JSON.stringify(perf));
  }

  const rows = [];
  for (const c of CASES) {
    if (opts.only && !opts.only.has(c.id)) continue;
    // Una pasada para calentar caché y una medida: la segunda es la que queda.
    runSql(explainSql(c), process.env, "explain-hot");
    const plan = runSql(explainSql(c), process.env, "explain-hot").trim();
    // OPS-67: planes de las sentencias de adentro (auto_explain), aparte para
    // que su sobrecosto no entre en el tiempo medido.
    const inner = c.nested ? nestedPlans(runSqlFull(explainSql(c, { nested: true }), process.env, "explain-hot").stderr) : "";
    const setupTxt = c.setup ? `-- setup (postgres, misma transacción):\n${c.setup}\n\n` : "";
    const innerTxt = inner ? `\n\n-- Sentencias anidadas (auto_explain, pasada aparte):\n${inner}\n` : "";
    fs.writeFileSync(path.join(out, `${c.id}.txt`), `-- ${c.title} (como ${c.as})\n${setupTxt}${c.sql}\n\n${plan}\n${innerTxt}`);
    const row = { id: c.id, title: c.title, as: c.as, ms: executionMs(plan), seq_scans: [...new Set([...seqScans(plan), ...seqScans(inner)])] };
    rows.push(row);
    console.log(`[explain-hot] ${c.id}: ${row.ms} ms${row.seq_scans.length ? ` · seq scan: ${row.seq_scans.join(", ")}` : ""}`);
  }

  const md = [
    "| Caso | Como | Execution Time (ms) | Seq Scan |",
    "|---|---|---:|---|",
    ...rows.map((r) => `| ${r.title} | ${r.as} | ${r.ms ?? "—"} | ${r.seq_scans.join(", ") || "—"} |`),
  ].join("\n");
  fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify(rows, null, 2));
  fs.writeFileSync(path.join(out, "README.md"), `# EXPLAIN de las RPC calientes (OPS-44)\n\n${md}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## EXPLAIN RPC calientes (OPS-44)\n\n${md}\n`);
  console.log(md);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(2);
  }
}
