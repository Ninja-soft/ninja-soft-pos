# EXPLAIN de las RPC calientes y auditoría de catálogo en prod (OPS-44, 2026-12-30)

Pendientes de "Rendimiento de base (escalado)" en F4 ([`docs/02-roadmap.md`](../02-roadmap.md)):

- la búsqueda sin texto o con 1 o 2 caracteres en catálogos grandes;
- el `exists` de `payments_branch_scope` y la búsqueda de catálogo bajo RLS, con volumen;
- las FKs y los índices redundantes del resto del esquema (`--all-tables`).

El trabajo tiene dos partes: planes con volumen sintético en una base local y una auditoría de producción **de sólo lectura**. Este informe no tiene datos de clientes: en prod sólo se leyeron conteos, tamaños, estadísticas y planes.

## 1. Planes con volumen sintético (Supabase local en CI)

### Cómo se corrió

- Script [`scripts/explain-hot.mjs`](../../scripts/explain-hot.mjs). Tiene el guardarraíl de `seed-demo.mjs`: se niega a correr si la base no es 127.0.0.1 o localhost.
- Job `explain-hot` del workflow [`perf.yml`](../../.github/workflows/perf.yml), PR #778, run <https://github.com/Ninja-soft/ninja-soft-pos/actions/runs/52880314368> (Postgres 17 de `supabase/postgres:17.11.0.006`, CLI 2.122.0).
- Volumen: [`supabase/seed-perf.sql`](../../supabase/seed-perf.sql) sobre el negocio de carga de OPS-43, con 3 sucursales y 6 cajeros. Carga 200.000 `catalog_items` y 400.000 `catalog_offers` en 5 tiendas de un catálogo comprado, 20.000 `products`, 600 turnos, 100.000 `sales` (5 % anuladas), 300.000 `payments` y 100.000 `cash_movements`. El seed tarda 28 s en CI.
- Cada caso corre `explain (analyze, buffers)` dos veces (la primera calienta la caché) y queda la segunda. Corre como `authenticated`, con los claims de un cajero (sucursal 1) o del dueño (3 sucursales), en una transacción con `rollback`.
- Las RPC SECURITY DEFINER que arman su consulta con EXECUTE sólo muestran un `Function Scan`. Para esas, la consulta interna se explica aparte como el dueño de la función.
- Planes completos: [`docs/perf/explain-2026-12-30/`](explain-2026-12-30/) (un `.txt` por caso y `summary.json`).

> El hardware de CI no es el de producción y la base es de un solo negocio. Los tiempos sirven para comparar planes entre sí, no como SLA.

### Resultados

| Caso | Como | ms | Plan |
|---|---|---:|---|
| `catalog_search('')` · RPC | cajero | 13,0 | Camino rápido: índice `(item_id, store_key)` hacia atrás + `limit` |
| `catalog_search('co')` · RPC | cajero | **371,7** | Interna: seq scan de `catalog_items` (200k) + `catalog_offers` (400k), hash join, distinct de 128k filas, sort a disco (5 MB × 3 workers) |
| `catalog_search('coca')` · RPC | cajero | 134,6 | Trigram en `catalog_items`, igual 64k candidatos por el `%coca%` de los títulos sintéticos |
| `product_search('', 50)` | cajero | 6,6 | Índice `(tenant_id, name)` + `limit` |
| `product_search('co', 50)` | cajero | 7,9 | Ídem: "co" aparece pronto en el orden por nombre |
| `product_search('coca', 50)` | cajero | **177,3** | Recorre `products_tenant_name_idx` en orden y evalúa `product_search_text()` en 14.030 filas antes de juntar 50. No usa el GIN trigram |
| Pagos con tarjeta, 30 días | cajero | 42,1 | `payments_tenant_created_idx` + `sales_pkey`. El `exists` de `payments_branch_scope` es un **hashed SubPlan: seq scan de las ventas del negocio** (33k filas, 23 ms) |
| Pagos con tarjeta, 30 días | dueño | 60,1 | Ídem: el hashed SubPlan lee las 100k ventas |
| Ventas del día (página 1 + count) | cajero / dueño | 6,9 / 5,9 | `sales_tenant_created_idx` |
| Z: totales de ventas del turno | cajero | 7,5 | `sales_shift_idx` (167 filas) |
| Z: movimientos por medio | cajero | 8,7 | `cash_movements_shift_idx`. La RLS suma un seq scan de `cash_shifts` (600 filas) |

### Hallazgos

**H1. Búsqueda de catálogo con 1 o 2 caracteres (pendiente de la línea 205).** `ilike '%co%'` no tiene trigramas completos, así que el GIN no sirve y el plan es un seq scan de `catalog_items` y `catalog_offers` más un distinct y un sort de todo lo que matchea. En CI tarda 372 ms con 200k productos y 400k ofertas. En prod la tabla es 5 veces más grande (ver §2), el plan es el mismo (un parallel seq scan sobre 1,3 GB de heap) y la RPC tiene media de 790 ms y máximo de 1,49 s. Con 3 o más caracteres el GIN entra: `coca` tarda 135 ms acá, y en prod el plan estimado es un bitmap trigram + nested loop de costo ~2.200. Lo sin texto ya está bien (13 ms).

**H2. `payments_branch_scope` con volumen (pendiente de la línea 209).** El planner resuelve el `exists (… from sales s where s.id = payments.sale_id and s.store_id = any(user_allowed_store_ids()))` como un *hashed SubPlan*. Por cada consulta lee todas las ventas visibles del negocio para armar el set de ids, sin importar el rango de fechas que se pida. Con 100k ventas son 23 a 30 ms de los 42 a 60 ms del listado. El costo crece lineal con el historial: con 1M de ventas serían unos 300 ms por consulta de pagos. La policy de `sales` se aplica de nuevo dentro del subquery: `store_id = any(...)` aparece dos veces en el filtro. Hoy no es un problema (prod tiene ~300 ventas), pero no escala.

**H3. Rangos de fecha que el planner no puede estimar.** En la primera corrida, el listado de pagos usaba `created_at >= current_date - 30`, una expresión que compara un `date` contra un `timestamptz`. Con eso el planner estimó 1 fila en vez de 10.355 y eligió un nested loop con seq scan de `sales` por cada pago: **58 s con el cajero y 346 s con el dueño**, con 175 M de filas descartadas por el join filter. Los planes quedaron en [`payments_list_*_current_date.txt`](explain-2026-12-30/). Con literales `timestamptz`, como manda PostgREST, el mismo listado tarda 42 a 60 ms. El front no arma rangos así (`grep current_date` en `modules/`, `lib/` y `app/` da vacío). El riesgo está en RPC o vistas **SECURITY INVOKER** que filtren `payments` o `sales` con expresiones de fecha bajo RLS. El caso de "ventas del día" con `current_date` también perdía el índice (seq scan, 26 ms).

**H4. `product_search` con un término frecuente pero tardío en el orden alfabético.** El planner prefiere recorrer el índice por nombre y filtrar `product_search_text()`, que llama a `f_unaccent` en cada fila. Estima 160 coincidencias y hay 2.000, todas agrupadas bajo "Gaseosa…". Con 20k artículos tarda 177 ms. Con catálogos de 100k o más artículos, la búsqueda puede pasar de 1 s cuando el término está lejos en el orden por nombre.

**H5. El resto está bien con este volumen.** Las ventas del día y el Z usan sus índices y tardan menos de 10 ms. Las policies no tienen llamadas por fila: las funciones de contexto van como InitPlan.

## 2. Producción: auditoría de catálogo (sólo lectura)

Las consultas se corrieron contra pg_catalog, `pg_stat_user_tables`, `pg_stat_user_indexes` y `pg_stat_statements` (reset del 2026-11-30): las cuatro de `CATALOG_QUERIES` de [`scripts/db-audit-perf.mjs`](../../scripts/db-audit-perf.mjs) más índices redundantes y no usados. Además, se corrió `EXPLAIN` **sin ANALYZE** (no ejecuta nada) de la consulta interna de `catalog_search` sobre el catálogo Tiendita, que es global y no tiene datos de negocios. No se corrió nada que escriba ni `explain analyze` sobre tablas de clientes.

### Tamaños

- Base: 4.076 MB. El catálogo Tiendita ocupa la mayor parte:
  - `catalog_items`: ~988k filas, 1.771 MB (1.290 MB de heap y 257 MB de índices);
  - `catalog_offers`: ~1,2 M filas, 500 MB;
  - `catalog_products`: 197 MB, congelada desde ADR-109 (~350k filas, 0 scans).
- Las tablas operativas son chicas: `sales` ~300 filas, `payments` ~350, `cash_movements` ~780, `stock_movements` ~620 y `audit_logs` ~4.800.

### `--catalog`

| Chequeo | Resultado |
|---|---|
| Policies sin initplan (`bare_policies`) | **0** |
| FKs sin índice (`fk_without_index`) | 423 en 205 tablas, **ninguna en una tabla de más de 10k filas** (las más grandes con FK sin índice: `tax_suffered_entries`, ~8k filas, y `settlement_lines.payment_id`, ~4,4k) |
| Tablas con más seq scans que index scans (`hot_seq_scans`) | Sólo tablas chicas de configuración: `catalog_stores` (13 filas), `ml_accounts`, `catalog_sync_config`, `subscriptions`, `tenant_feature_flags`, `ml_rate_buckets`, entre otras. Leer pocas páginas en secuencia es lo correcto ahí |
| Índices no únicos sin uso desde el reset | 1.293 de 2.189 (69 MB). Los grandes: `catalog_items_titulo_trgm_idx` (167 MB, 5 scans) y los 4 de `catalog_products` (79 MB, 0 scans) |
| Índices redundantes (prefijo de otro btree) | 17, todos de 16 kB o menos. Coincide con P7 del estático: `tenant_users_tenant_idx`, `tenant_feature_flags_tenant_idx`, `product_stock_store_idx`, `subscription_addons` y otros |

### `--all-tables` (estático sobre las migraciones)

`node scripts/db-audit-perf.mjs --all-tables`: 542 migraciones, 466 tablas, 2.188 índices y 655 policies. Da 560 hallazgos, **ninguno alto**:

- P3 (default o trigger con `current_tenant_id()`): 7 medios y 137 bajos;
- P5 (FK sin índice): 86 bajos;
- P6 (falta un índice de listas): 306 bajos;
- P7 (índice redundante): 24 bajos.

Los P3 medios (`sales`, `payments`, `sale_items`, `stock_movements`, `cash_movements`, `table_order_items` y el guard de caja) ya se esquivan en `create_sale` y `return_sale_v2`, que pasan `tenant_id` explícito (P8 da 0).

### Dónde se va el tiempo de la base (`pg_stat_statements`)

| RPC | Llamadas | Total s | Media ms | Máx ms |
|---|---:|---:|---:|---:|
| `catalog_sync_upsert_catalog` | 14.508 | 2.174 | 149,8 | 7.594 |
| `ml_notification_ingest` | 119.281 | 903 | 7,6 | 4.651 |
| `catalog_sync_close_store_batch` | 517 | 509 | 983,6 | 5.701 |
| `ml_accounts_due` | 5.144 | 382 | 74,3 | 1.473 |
| `ml_rate_take` | 32.533 | 269 | 8,3 | 1.746 |
| `catalog_recount_step` | 726 | 175 | 240,9 | 4.906 |
| `ml_gestor_accounts_due` | 4.441 | 174 | 39,1 | 774 |
| `arca_due_tenants` | 1.301 | 153 | 117,5 | 1.207 |

Las RPC del POS casi no tienen uso real en prod: `catalog_search` 4 llamadas (media 790 ms, máximo 1.491 ms), `create_sale` 4 (media 600 ms, con caché fría), `void_sale` 2 (151 ms) y `close_cash_shift` 2 (104 ms). Con tan pocas muestras, el p95 de prod de `create_sale` no se puede medir todavía. La referencia sigue siendo OPS-43 en CI: p95 85 ms. El costo real de la base hoy es el **sync del catálogo Tiendita** y los **jobs de Mercado Libre**.

### Planes estimados en prod (`EXPLAIN` sin ANALYZE, catálogo global)

- `'co'`: Gather → Parallel Hash Join entre un parallel seq scan de `catalog_offers` y un parallel seq scan de `catalog_items` con filtro `titulo ~~* '%co%'`. Estima ~194k filas, costo ~267k.
- `'coca'`: Nested Loop → BitmapOr (`catalog_items_titulo_trgm_idx` + `ean_scope_key` + `tienda_codigo_key`) → index scan de `catalog_offers_item_idx`. Costo ~2.200.
- `''`: Limit → Incremental Sort → index scan backward de `catalog_offers_item_idx`. Costo ~9.

## 3. Recomendaciones y tarjetas de seguimiento

Ningún hallazgo pide un índice nuevo que sea seguro y chico. Los índices de los caminos calientes (ventas del día, Z, pagos por fecha, ventas por turno) ya existen y se usan. Por eso este PR **no agrega migraciones**. Lo que sigue va como tarjetas aparte; cualquier índice se aplica en prod con `scripts/prod-indexes-concurrently.sql`.

1. **PERF · `catalog_search` con 1 o 2 caracteres (P1, H1).** Opciones, de menor a mayor cambio:
   - (a) con menos de 3 caracteres, buscar sólo por prefijo (`lower(titulo) like 'co%'`) con un btree `text_pattern_ops` sobre `lower(titulo)` en `catalog_items`, o devolver la lista sin texto;
   - (b) exigir 3 caracteres en la UI y en la RPC.

   Cambia el comportamiento, así que la decisión es de producto. Medir con `explain-hot.mjs --only=catalog_search_co`.

   **Hecho en OPS-62 (ADR-274, PR #781):** opción (a), prefijo con btree `text_pattern_ops`. Ver §5.
2. **PERF · `payments_branch_scope` sin recorrer todas las ventas (P2, H2).** Denormalizar `payments.store_id`: se llena por trigger desde la venta, se backfillea y queda con un índice `(tenant_id, store_id, created_at)`. La policy pasa a `store_id = any((select user_allowed_store_ids()))`, como `sales_branch_scope`. Va con migración, backfill y test RLS por sucursal. Hacerlo antes de que un negocio pase de ~500k ventas.

   **Hecho en OPS-63 (ADR-277, PR #784):** índice `(store_id, created_at desc)` en lugar de `(tenant_id, store_id, created_at)`, porque cubre la FK. Ver §8.
3. **PERF · auditar RPC SECURITY INVOKER con rangos de fecha bajo RLS (P2, H3).** Buscar en las funciones vigentes las que filtran `payments` o `sales` con `current_date`, `now() - interval` o casts de `date` sin parametrizar, y pasarlas a parámetros `timestamptz` o calcular el rango antes en una variable. Sumar un caso a `explain-hot.mjs` por cada una que aparezca. **Hecho en OPS-64 (§7).**
4. **PERF · `product_search` con catálogos grandes (P3, H4).** Probar que el GIN trigram de `product_search_text` gane cuando el término tiene 3 o más caracteres: subir el `COST` de `product_search_text`/`f_unaccent` o hacer un CTE `materialized` con los ids del GIN y `limit` encima. Medir con 100k artículos.

   **Hecho en OPS-65 (ADR-276, PR #782):** ninguna de las dos alcanzaba (la causa era la RLS); ids por una función SECURITY DEFINER en dos pasos. Ver §6.
5. **CHORE · `catalog_products` (P3).** La tabla está congelada desde ADR-109, ocupa 197 MB y tuvo 0 lecturas desde el reset. Con el OK de Lucas, borrarla o archivarla en una migración. Va aparte porque la migración del catálogo maestro la referencia.
6. **CHORE · 17 índices redundantes (P3).** Dropearlos en una migración y verificar antes que ninguno respalde un `on conflict` ni una FK. Ganancia chica: son menos de 300 kB en total. Prioridad baja.

   **Hecho en OPS-67 (ADR-281, PR #789):** recalculados son 25, todos borrados. Ver §9.
7. **PERF · sync del catálogo Tiendita (P2).** Es el mayor consumidor de la base: `catalog_sync_upsert_catalog` suma 2.174 s y tiene picos de 7,6 s, y `catalog_sync_close_store_batch` tiene media de ~1 s. Corresponde un EXPLAIN propio de esas RPC (escriben, así que va con un volumen local, nunca en prod).

   **Hecho en OPS-67 (ADR-281, PR #789):** casos `sync_*` en `explain-hot.mjs`; un arreglo chico en el cierre y tres tarjetas. Ver §9.
8. **Observación de seguridad (sin cambio acá).** `sales_branch_scope`, `cash_shifts_branch_scope`, `cash_movements_branch_scope` y `czc_branch_scope` todavía usan `is_internal()` en vez de `internal_scope()`. Son policies RESTRICTIVE: la aislación por negocio la sigue dando la policy permisiva de `tenant_id`, así que no hay fuga entre negocios. Pero el staff salta el recorte por sucursal sin el header del panel interno. Hay que confirmar si está cubierto por `rls_internal_scope_leaks` o es deuda.

## 4. Cómo repetirlo

```bash
pnpm db:start
eval "$(supabase status -o env | sed 's/^/export /')"
node scripts/explain-hot.mjs --out=tmp/perf/explain          # seed + todos los casos
node scripts/explain-hot.mjs --skip-seed --only=payments_list_owner
```

En CI corre en cada PR que toque `scripts/explain-hot.mjs`, `supabase/seed-perf.sql`, `supabase/seed-load.sql` o `perf.yml`, y también a mano con `workflow_dispatch`. Los planes quedan en el artefacto `explain-hot`.

## 5. Seguimiento OPS-62: `catalog_search` corto por prefijo (ADR-274)

Migración `20270209120000_ops62_catalog_search_prefijo.sql`: btree `catalog_items_titulo_lower_prefix_idx` sobre `lower(titulo) text_pattern_ops`; con 1 o 2 caracteres la RPC busca `lower(titulo) like 'co%'` (prefijo, ya no substring); con 3 o más sigue el trigram. Además, el orden y la página se resuelven sobre los candidatos y la ficha de `catalog_items` se lee sólo para las 30 filas de la página (antes, un seq scan de `catalog_items` entero para el join final).

Corrida: job `explain-hot`, PR #781, run <https://github.com/Ninja-soft/ninja-soft-pos/actions/runs/52887027375>, mismo volumen que §1. Planes en [`docs/perf/explain-2026-12-30-ops62/`](explain-2026-12-30-ops62/).

| Caso | OPS-44 (ms) | OPS-62 (ms) | Plan nuevo |
|---|---:|---:|---|
| `catalog_search('co')` · RPC | 371,7 | **146,3** | — |
| `catalog_search('co')` · consulta interna | 512,3 | **90,8** | Bitmap Index Scan en `catalog_items_titulo_lower_prefix_idx` (`~>=~ 'co' and ~<~ 'cp'`, 10k ítems en 1,3 ms) + BitmapOr con EAN y código de tienda → parallel hash join con `catalog_offers` → distinct → top-N heapsort de 30 → index scan por `catalog_items_pkey` (30 loops) |
| `catalog_search('c')` · RPC | — | 211,9 | Ídem, 30k ítems (15 % del catálogo) |
| `catalog_search('coca')` · RPC | 134,6 | 154,2 | Trigram como antes (ruido de CI; la consulta interna bajó de 100,5 a 93,7 ms sin el seq scan final de `catalog_items`) |
| `catalog_search('')` · RPC | 13,0 | 17,5 | Sin cambios |

En la primera corrida del PR (sólo el prefijo, sin cortar la página antes del join final; run 52886445894) `co` daba 167,6 ms por RPC y 122,4 la interna, con el seq scan de las 200k filas de `catalog_items` para el join final.

**Lo que queda.** El único seq scan del plan corto es el de `catalog_offers` (400k en CI): con ~10k ítems candidatos el planner prefiere un hash join a 10k lecturas por `catalog_offers_item_idx`. En prod `co` tiene ~60k ítems por prefijo (contra ~403k por substring, de ~1,01 M) y `c` ~169k (17 %), así que la búsqueda corta deja de leer el heap de 1,3 GB de `catalog_items`, pero puede seguir leyendo `catalog_offers` (500 MB) y ordenando decenas de miles de candidatos: se espera bastante menos que los 790 ms de media, no tiempos de un dígito. Cortar antes (sin ordenar todos los candidatos) requiere cambiar el orden de las búsquedas cortas (por ejemplo, por título sin poner primero los disponibles), que es otra decisión de producto. Re-medir en prod con `pg_stat_statements` después del deploy.

**Build del índice en prod.** Heap 1.290 MB, ~1 M filas, `titulo` 48 B de media, `maintenance_work_mem` 64 MB, `max_parallel_maintenance_workers` 1 (lectura de estadísticas, sin datos): **~20 a 60 s** con lock SHARE sobre `catalog_items` (el sync de Tiendita espera), índice de ~60–80 MB. Para evitar el bloqueo, crear antes el índice con la línea OPS-62 de [`scripts/prod-indexes-concurrently.sql`](../../scripts/prod-indexes-concurrently.sql).

## 6. Seguimiento OPS-65: `product_search` con el GIN trigram (ADR-276)

**Causa real.** El GIN `products_search_text_trgm_idx` (PLT-49) nunca entraba para la app. `product_search` es SECURITY INVOKER y `products` tiene RLS. El operador de `like` (`textlike`) no es LEAKPROOF, así que el planner no lo puede usar como condición de índice por delante de la policy: sólo puede filtrarlo fila por fila. El test de PLT-49 que mide el GIN lo hace sobre una tabla temporal como `postgres`, sin RLS, y por eso no lo veía. Experimento en CI (run <https://github.com/Ninja-soft/ninja-soft-pos/actions/runs/52892131972>, consulta interna como `authenticated`):

| Variante (`'coca'`, 50) | ms | Plan |
|---|---:|---|
| Consulta de PLT-49 | 148,1 | Recorre `products_tenant_name_idx`, 14.030 filas descartadas |
| CTE `materialized` | 205,4 | Seq scan de `products` (20k evaluaciones de `product_search_text`) |
| `COST 1000` en `product_search_text` | 150,3 | Igual que PLT-49 |
| `COST 10000` | 148,6 | Igual que PLT-49 |

Sin RLS (como dueño de la tabla) el GIN entra y además las estadísticas de la expresión estiman bien: 2.023 filas para `coca` (son 2.000). Aun así, con `limit 50` el planner prefería el recorrido por nombre, porque supone que las coincidencias están repartidas en el orden alfabético y están todas juntas bajo "Gaseosa…". `LEAKPROOF` exige superusuario, que en Supabase no hay.

**Cambio.** Migración `20270209140000_ops65_product_search_trgm.sql`:

- `product_search_ids(p_q, p_limit, p_for_sale)`, SECURITY DEFINER, devuelve sólo los ids de la página del negocio de `current_tenant_id()`. Arma el filtro igual que antes (palabras, marcas, códigos alternativos, `usage`). Con palabras y con límite trabaja en dos pasos:
  1. recorre en orden `(name, id)` las primeras `greatest(500, 2 × límite)` filas del negocio y corta apenas junta la página. Si la junta (término frecuente) o no hay más filas, terminó;
  2. si no, los candidatos salen del GIN en un CTE materializado y la página se corta ahí.
- `product_search` (misma firma, sigue SECURITY INVOKER) lee esas filas por id **con la RLS del que llama** y las ordena igual. Si la RLS escondiera alguna, repite sin límite y corta sobre las visibles.

**Después** (job `explain-hot`, run <https://github.com/Ninja-soft/ninja-soft-pos/actions/runs/52894672828>, mismo volumen que §1; planes en [`docs/perf/explain-2026-12-31-ops65/`](explain-2026-12-31-ops65/)):

| Caso (50, `p_for_sale`) | Antes (ms) | OPS-65 (ms) | Cómo sale |
|---|---:|---:|---|
| `product_search('coca')` · RPC | 177,3 | **32,0** | Paso 1 (500 filas sin coincidencias) + paso 2: bitmap en `products_search_text_trgm_idx` (2.000 candidatos) y top-N heapsort. Interna 22,4 ms |
| `product_search('gaseosa coca')` · RPC | 223,6¹ | **48,9** | Ídem con las dos palabras. Interna 36,7 ms |
| `product_search('zzzz')` · RPC (sin resultados) | 208,3¹ | **13,5** | Paso 2: el GIN no encuentra nada (0,7 ms) |
| `product_search('perf')` · RPC (todos coinciden por SKU) | 3,2¹ | 8,1 | Paso 1: junta 50 en las primeras 50 filas |
| `product_search('co')` · RPC | 7,9 | 7,4 | Paso 1 |
| `product_search('')` · RPC | 6,6 | 6,3 | Sin palabras: la consulta de siempre |

¹ Consulta interna de antes como `authenticated` (run 52892131972). La RPC de antes era esa consulta más ~1 ms.

**Trade-off.** El peor caso de antes era O(filas del negocio): un término poco frecuente o tardío en el orden recorría todo el catálogo. Ahora el peor caso es O(500 + coincidencias): por ejemplo, un término que aparece en miles de artículos ubicados más allá de las primeras 500 filas. Los términos frecuentes y tempranos cuestan unos pocos ms más que antes por el `select` por id con RLS (`perf`: de 3 a 8 ms).

**Sin cambiar.** El índice trigram de PLT-49 queda igual, sin columna de negocio (`btree_gin`). En prod `products` es chica y el filtro por `tenant_id` se aplica sobre los candidatos del GIN. Si un negocio llega a cientos de miles de artículos con muchos negocios grandes al lado, conviene revisar un GIN `(tenant_id, product_search_text(...))` con `btree_gin`.

## 7. Seguimiento OPS-64: rangos de fecha en funciones INVOKER bajo RLS (H3, ADR-275)

**Auditoría.** Se tomó la **última definición** de cada función de `supabase/migrations` (2.155 nombres) y se buscaron las que corren la RLS como el que llama (sin `security definer`, incluidas las de trigger) y filtran `sales`, `payments`, `cash_movements`, `cash_shifts` o `sale_items` contra una expresión de fecha: `current_date`, `now()` o `current_timestamp` con aritmética, `date_trunc(...)`, `at time zone` o casts a `date`. Las vistas `security_invoker` del esquema no tocan esas tablas con fechas.

| Función | Seguridad | Filtro de fecha | Resultado |
|---|---|---|---|
| `top_products(p_limit)` (`20260531090000`) | INVOKER, `sql` | `s.created_at > now() - interval '60 days'` | **Medida y corregida** (abajo) |
| `close_cash_shift` (`20270208220000`) | INVOKER, `plpgsql` | ninguno: `now()` sólo en el `update … closed_at` y el insert del Z; las sumas van por `cash_shift_id` | Sin cambio |
| `trg_cash_movements_guard`, `trg_role_write_guard` | INVOKER, trigger | ninguno sobre esas tablas (`sale_returns.created_at = now()` por id) | Sin cambio |

Las SECURITY DEFINER que filtran esas tablas por fecha (92 con el patrón amplio, 38 con el estricto: reportes, IA, `create_sale`, `serial_lookup`, …) corren como `postgres`, que en Supabase tiene BYPASSRLS: no les aplica la combinación de H3 (policies de sucursal + rango sin estimar). Quedan fuera de esta tarjeta.

El caso de H3 (listado de pagos con `created_at >= current_date - 30`, 58 s / 346 s) era una consulta armada a mano en la primera corrida de OPS-44; ninguna función ni el front la arma así.

**Medición de `top_products`.** `seed-perf.sql` suma 200.000 `sale_items` (2 por venta, uno de 200 artículos frecuentes y otro repartido en los 20k) y `explain-hot.mjs` suma cuatro casos por rol: la RPC, la consulta interna nueva, la previa y la previa con el límite como literal `timestamptz`. PR #783, runs <https://github.com/Ninja-soft/ninja-soft-pos/actions/runs/52892191495> (antes) y <https://github.com/Ninja-soft/ninja-soft-pos/actions/runs/52893349131> (después). Planes en [`docs/perf/explain-2026-12-31-ops64/`](explain-2026-12-31-ops64/).

| Caso | Cajero (ms) | Dueño (ms) |
|---|---:|---:|
| `top_products(12)` · RPC, definición previa (run 52892191495) | 701,6 | 773,2 |
| Consulta interna previa (`now() - interval`) | 789,0 | 917,4 |
| Consulta interna previa con literal `timestamptz` | 782,9 | 873,7 |
| Consulta interna OPS-64 | 155,0 | 257,3 |
| **`top_products(12)` · RPC, OPS-64** | **140,3** | **222,6** |

**Lo que se encontró.** El rango de fecha **no** era el problema: `now() - interval '60 days'` es `timestamptz` contra `timestamptz`, el planner lo evalúa para estimar (57.684 filas estimadas contra 19.372 reales del cajero, el desvío es la policy de sucursal) y con un literal el plan y el tiempo son los mismos. Lo caro era `p.tenant_id = current_tenant_id()` **sin subselect** en el cuerpo de la función: quedaba como filtro del index scan de `products` y se evaluaba por fila (20.030 llamadas, cada una con el `exists` de membresía en `tenant_users`): 596 ms y 40.831 buffers de los 726 ms. Con `(select current_tenant_id())` pasa a InitPlan (una vez por consulta) y el index scan baja a 12 ms y 770 buffers. Lo que queda es legítimo con este volumen: el seq scan de `sales` (el rango toma 60 de los 100 días) y de `sale_items`, hash join y merge join con `products`.

**Guard.** `tests/unit/ops64RangosFecha.test.ts` repite la auditoría sobre las migraciones y falla si aparece otra función INVOKER que filtre esas tablas con un rango de fecha: antes de sumarla, medirla con un caso de `explain-hot.mjs` como cajero y como dueño.

## 8. Seguimiento OPS-63: `payments_branch_scope` sobre `payments.store_id` (H2, ADR-277)

**Cambio.** Migración `20270209150000_ops63_payments_store_id.sql`:

- `payments.store_id` (FK nullable a `stores`) con backfill desde `sales`. La completa el trigger `payments_store_id_sync` (BEFORE INSERT / UPDATE OF `sale_id`, `tenant_id`, `store_id`, SECURITY DEFINER), siempre desde la venta del mismo negocio. No se puede fijar a mano. Si cambia la sucursal o el negocio de una venta, `sales_store_id_propagate` la lleva a sus cobros.
- `payments_branch_scope` pasa a `(select internal_scope()) or store_id = any ((select user_allowed_store_ids())::uuid[])`, igual que `sales_branch_scope`. La semántica es la misma: `sale_id` y `sales.store_id` son NOT NULL. Dentro del `exists`, la RLS de `sales` sumaba `tenant_id = current_tenant_id()`, y eso lo cubre la condición de negocio del trigger.
- Índice `payments_store_created_idx (store_id, created_at desc)`. Cubre la FK (SEC-19) y los listados de una sucursal.

**Medición.** Job `explain-hot`, PR #784, run <https://github.com/Ninja-soft/ninja-soft-pos/actions/runs/52902917632>, mismo volumen que §1. Los casos `payments_list_*_prev_policy` recrean la policy previa como `postgres` dentro de la transacción del caso, que se descarta con el rollback. Así se mide antes y después en la misma base y la misma corrida. Planes en [`docs/perf/explain-2026-12-31-ops63/`](explain-2026-12-31-ops63/).

| Caso | Policy previa (ms) | OPS-63 (ms) | Plan |
|---|---:|---:|---|
| Pagos con tarjeta 30 días · cajero (1 sucursal) | 43,6 | **15,1** | Sin el hashed SubPlan. `payments_tenant_created_idx` con filtro `store_id = any(InitPlan)` + Memoize sobre `sales_pkey` |
| Pagos con tarjeta 30 días · dueño (3 sucursales) | 73,3 | **11,1** | Ídem. Antes, el SubPlan hacía un seq scan de las 100k ventas (36 ms) |

Ya no hay seq scan de `sales` y el costo deja de depender del historial de ventas: sólo lee los cobros del rango. En este listado (todo el negocio, por fecha) el planner sigue usando `payments_tenant_created_idx`, y el índice nuevo no entra. Sirve para la FK y para consultas acotadas a una sucursal en negocios donde una sucursal es una fracción chica de los cobros.

**Prod.** Hay ~350 cobros: el backfill y el índice son instantáneos y no hace falta `CONCURRENTLY`.

## 9. Seguimiento OPS-67: índices redundantes y EXPLAIN del sync del catálogo (ADR-281)

### Índices redundantes

**Cómo se recalculó.** Consulta de sólo lectura sobre `pg_index` en prod. Un índice A se cuenta como redundante si cumple todo esto:

- es btree, no es único ni PK y no respalda un constraint;
- no tiene expresiones ni columnas INCLUDE;
- otro índice B válido de la misma tabla empieza con las mismas columnas, con la misma opclass, collation y orden, y tiene el mismo predicado.

Salen **25**, no 17. OPS-44 no contaba los que cubre un índice único ni los parciales. Todos ocupan 16 kB o menos (≈ 350 kB en total). Todos vienen de migraciones, así que se borran por nombre. Ningún B de la lista es a su vez redundante.

**Cambio.** La migración `20270209160000_ops67_indices_redundantes.sql` hace `drop index if exists` de los 25 con `lock_timeout = 5s`. Son tablas chicas, pero `tenants`, `tenant_users` y `subscriptions` se leen en cada request. Las FKs que cubría A las sigue cubriendo B, que empieza con las mismas columnas. En el job `rls`, SEC-19 (`sec19-fk-indexes.test.ts`) y `perf_fk_without_index` siguen en 0. Como ninguno es único, ningún `on conflict` los infiere.

`tests/unit/ops67IndicesRedundantes.test.ts` tiene la lista y controla tres cosas: que cada índice existía en las migraciones anteriores con esas columnas y ese predicado, que no es único, y que después del drop sigue el índice o el unique que lo cubre. `perf-f4-indices.test.ts` ahora pide `tenant_users_tenant_id_user_id_key` en lugar de `tenant_users_tenant_idx`.

| Tabla | Borrado | Lo cubre |
|---|---|---|
| `brands` | `brands_tenant_idx` (parcial) | `brands_tenant_name_idx` (único, mismo predicado) |
| `channel_product_links` | `channel_product_links_account_idx` (parcial) | `channel_product_links_external_uq` |
| `coupon_redemptions` | `coupon_redemptions_coupon_idx` | `coupon_redemptions_customer_idx` |
| `customer_account_movements` | `cust_account_idx` | `cam_customer_created_idx` |
| `delivery_orders` | `delivery_orders_tenant_idx` (parcial) | `delivery_orders_status_idx` |
| `dining_reservations` | `dining_reservations_tenant_idx` (parcial) | `dining_reservations_status_idx` |
| `dunning_events` | `idx_dunning_events_tenant` | unique `(tenant_id, kind, period_key)` |
| `nubceo_sync` | `nubceo_sync_venta_idx` | unique `(tenant_id, venta_id)`: duplicado |
| `payment_plans` | `payment_plans_provider_idx` | `payment_plans_scope_code_uk` |
| `price_list_items` | `idx_price_list_items_list` | `uq_price_list_items_combo` |
| `product_kit_components` | `pkc_kit_idx` | unique `(kit_product_id, component_product_id)` |
| `product_serials` | `psl_tenant_idx` | `product_serials_lookup_idx` |
| `product_stock` | `product_stock_store_idx` | `product_stock_store_product_variant_key` |
| `stock_reservation_items` | `stock_reservation_items_reservation_idx` | `stock_reservation_items_line_key` |
| `stock_transfer_items` | `stock_transfer_items_transfer_idx` | `stock_transfer_items_line_key` |
| `store_credit_movements` | `store_credit_customer_idx` | `store_credit_movements_customer_created_idx` |
| `subscription_addons` | `idx_subscription_addons_tenant` | unique `(tenant_id, addon_key)` |
| `subscriptions` | `subscriptions_tenant_idx` | unique `(tenant_id)`: duplicado |
| `suppliers` | `suppliers_tenant_idx` (parcial) | `suppliers_tenant_lower_name_idx` |
| `tenant_catalog_purchases` | `tenant_catalog_purchases_tenant_idx` | unique `(tenant_id, catalog_id)` |
| `tenant_feature_flags` | `tenant_feature_flags_tenant_idx` | unique `(tenant_id, feature_flag_id)` |
| `tenant_payment_methods` | `tenant_payment_methods_tenant_idx` | unique `(tenant_id, provider_key)` |
| `tenant_users` | `tenant_users_tenant_idx` | unique `(tenant_id, user_id)` |
| `tenants` | `tenants_slug_idx` | unique `(slug)`: duplicado |
| `warehouse_move_items` | `warehouse_move_items_move_idx` | `warehouse_move_items_line_key` |

### EXPLAIN del sync del catálogo

**Cómo se corrió.** `explain-hot.mjs` suma los casos `sync_*`. Corren como `postgres` sobre el catálogo perf de `seed-perf.sql` (400k ofertas, ~80k de la tienda `PERF_A`). Cada caso:

1. abre una transacción;
2. inserta una corrida de prueba en `catalog_sync_runs` y arma el lote;
3. llama a la RPC;
4. hace `rollback`, así que no queda nada escrito.

Las dos RPC son plpgsql y el `EXPLAIN` de la llamada sólo da el tiempo total. Por eso cada caso corre una pasada más con `auto_explain` (`log_nested_statements`, `log_level = notice`), que da el plan de cada sentencia de adentro. Esa pasada va aparte, para que su sobrecosto no entre en el tiempo medido. Job `explain-hot` del PR #789, run <https://github.com/Ninja-soft/ninja-soft-pos/actions/runs/52923943205>. Los planes están en [`docs/perf/explain-2026-12-31-ops67/`](explain-2026-12-31-ops67/).

| Caso | ms | Lo que pesa |
|---|---:|---|
| `upsert` 50 productos (100 ofertas) sin cambios · completa | 8,9 | `insert into _sync_items` 3,2 ms (`jsonb_to_recordset` + `catalog_item_ean` 2 veces por fila). Upsert de ofertas 1 ms: escribe las 100 sólo por `feed_seen_at` |
| ídem · incremental | 8,2 | No escribe nada: las 100 ofertas descartadas por el `where` de OPS-57 |
| ídem con título y precio nuevos | 11,8 | 50 productos y 100 ofertas reescritos. El título nuevo actualiza también el GIN trigram y el índice de prefijo |
| 50 productos nuevos | 12,8 | 50 + 100 inserts |
| `close_store_batch` 5.000 · completa, todas viejas | 38,3 | UPDATE de las 5.000 (29 ms) |
| ídem 20.000 · completa, todas viejas | 149,0 | UPDATE de las 20.000 (121 ms, 238k buffers) |
| ídem 5.000 · incremental (sólo cuenta) | 8,8 | Lectura de la página: `catalog_offers_item_idx` + incremental sort, 1 heap fetch por oferta |
| ídem 20.000 · completa, ~2,5 % viejas · **previa** | 145,6 | **Hash join con seq scan de las 400k ofertas** (118 ms, hash a disco) para marcar 500 |
| ídem 20.000 · completa, ~2,5 % viejas · **OPS-67** | **32,7** | Index scan del PK por cada id viejo (8,7 ms) |
| ídem 5.000 · completa, ~2,5 % viejas · previa / OPS-67 | 11,0 / 10,0 | Con 5.000 la previa ya elegía nested loop |

**S1. El upsert está bien planificado.** Todo va por los únicos: `catalog_items_ean_scope_key` y `catalog_offers_store_item_seller_key`. Los únicos seq scans son de las tablas temporales del lote, que tienen 50 a 100 filas. Un lote de 50 productos tarda 8 a 13 ms con la caché caliente. En prod la media es de 150 ms porque el costo es de I/O, no de plan. Desde el reset de `pg_stat_statements` (2026-11-30, mayormente antes de OPS-57), cada llamada leyó del disco ~85 bloques, ensució ~98 y generó ~394 kB de WAL (5,7 GB en 14.508 llamadas). Los 1,3 GB de `catalog_items` no entran en la caché.

**S2. El cierre marcaba faltantes con un plan que dependía de una estimación ciega. Arreglado.** El UPDATE se hacía con un join a `_close_page`. Como es una tabla temporal, no tiene estadísticas, y el planner estima la página por su tamaño (13.568 filas) y supone que la mitad está vieja (6.784). En una completa normal casi todas las ofertas vinieron en el feed. Con una página de 20.000 y 500 viejas, el planner elige un hash join que lee toda `catalog_offers`. En prod la tabla tiene 1,2 M filas y 500 MB, 3 veces más que acá.

La migración `20270209170000_ops67_catalog_close_any.sql` cambia sólo esa sentencia a `where o.id = any (array(select c.id from _close_page c where c.stale))`. El plan pasa a ser un index scan del PK por cada id viejo: el lote baja de 145,6 a 32,7 ms. Mismo contrato y mismos grants. Hoy la Edge pide lotes de `min(20.000, 10 × batch_rows)`, o sea 5.000 con la config por defecto. En ese tamaño la previa ya elegía nested loop, así que el arreglo es **preventivo**: el plan ya no depende del tamaño del lote ni de la tabla.

Los buffers de prod (~3.400 por llamada) no muestran seq scans de 64k páginas. La media de 984 ms del cierre se explica por las ~430 lecturas de disco por llamada: la página se lee en orden de `item_id` y las ofertas están repartidas por todo el heap (correlación de `item_id` 0,55).

**S3. Lo que queda: tarjetas, sin cambio en este PR.**

1. **PERF · lectura del cierre en orden físico (P3).** Cada completa recorre las 1,2 M ofertas con 1 heap fetch al azar por fila, porque necesita `feed_seen_at`, `disponible` y `estado`. Un keyset por `(store_key, id)` con un índice nuevo leería el heap casi en orden: la correlación de `id` es 0,57. Un índice cubriente no sirve, porque cada completa reescribe `feed_seen_at` y limpia el visibility map. Medirlo en una base con caché fría. En CI todo está en memoria y no se ve.
2. **PERF · la marca `feed_seen_at` reescribe cada oferta en cada completa (P3).** Es el diseño de OPS-57 y deja 1,2 M versiones de fila por completa. El 76 % son HOT (fillfactor 90), así que no tocan índices, pero sí generan WAL y ensucian páginas. La alternativa es anotar lo visto fuera de la oferta, en una tabla angosta por corrida, y que el cierre compare contra eso. Es un cambio de diseño del sync: sólo si el presupuesto de I/O vuelve a ser un problema.
3. **PERF · picos de 7,6 s del upsert (P3, hipótesis).** `catalog_items_titulo_trgm_idx` (167 MB) tiene `fastupdate` por defecto, con `gin_pending_list_limit` de 4 MB. Cuando la lista pendiente se llena, la vacía el backend que inserta, dentro de la llamada. Eso encaja con picos aislados en las corridas con muchos títulos nuevos o cambiados. Para confirmarlo hace falta `pgstattuple` (`pgstatginindex`), que no está instalado. Si se confirma, probar `fastupdate = off` y medir el costo por fila.

