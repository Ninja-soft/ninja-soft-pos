# Carga: 3 sucursales operando a la vez (OPS-43, 2026-12-30)

Evidencia del criterio de cierre de F4 ([`docs/02-roadmap.md`](../02-roadmap.md)): "Un cliente con 3 sucursales puede operar simultáneamente sin latencia perceptible". Presupuesto: `create_sale` p95 < 2 s ([`docs/14-observability.md`](../14-observability.md) §6.1).

> **El hardware de CI no representa a producción.** Corre en un runner compartido de GitHub (ubuntu-latest) con el Supabase local en Docker en la misma máquina: no hay latencia de red real cliente → Supabase, ni pooler, ni el tamaño de instancia de prod, ni datos de otros negocios. Los números sirven para comparar corridas entre sí y para detectar errores de concurrencia, no como SLA de producción.

## Cómo se corrió

- Workflow [`perf.yml`](../../.github/workflows/perf.yml), job `carga-3-sucursales`, corrida del PR #762: <https://github.com/Ninja-soft/ninja-soft-pos/actions/runs/52713405338> (2026-12-30 08:39 UTC, Node 22.24.0, Supabase CLI 2.122.0).
- Script [`scripts/load-3-sucursales.mjs`](../../scripts/load-3-sucursales.mjs) `--duration=60` (el disparo a mano usa 300 s), seed [`supabase/seed-load.sql`](../../supabase/seed-load.sql).
- 1 negocio, 3 sucursales × 2 cajas, 6 cajeros (uno por caja, con su sucursal de base), 30 productos con 100.000 u. por sucursal, stock por sucursal prendido y **sin** venta en negativo (create_sale hace los controles de saldo por sucursal).
- 6 workers concurrentes en lazo cerrado sin pausa (`--think-ms=0`): `product_search` → `create_sale` de 3 ítems distintos (1 a 3 u. cada uno, efectivo y débito alternados, con `p_cash_shift_id` y `p_client_request_id` como el POS) → cada 2 vueltas las ventas del turno → un `void_sale` cada 20 ventas. Al final, los 6 cierres de turno a la vez.
- Latencia medida en el cliente (supabase-js → PostgREST → Postgres), en ms.

Es una prueba de **estrés**: cada cajero hace ~13 ventas por segundo. Un mostrador real hace una venta cada 30 a 60 s, así que la corrida empuja unas 400 a 800 veces el ritmo real de 6 cajas.

## Resultados (CI, 60 s)

- Ventas OK: **4.850** (1.617 / 1.618 / 1.615 por sucursal), anuladas: **240**, ritmo: 4.845 ventas/min.
- Presupuesto `create_sale` p95 < 2000 ms: **cumple** (p95 85,2 ms).
- Errores: **0** en todas las operaciones. Deadlocks (40P01): 0 · serialization_failure (40001): 0 · unique_violation (23505): 0 · timeouts: 0.

| Operación | n | p50 ms | p95 ms | p99 ms | máx ms | errores |
|---|---:|---:|---:|---:|---:|---:|
| product_search | 4850 | 5,1 | 9,2 | 11,9 | 47,2 | 0 |
| create_sale | 4850 | 61,4 | 85,2 | 96,6 | 227 | 0 |
| shift_sales (ventas del turno) | 2424 | 5,1 | 8,9 | 11 | 21,8 | 0 |
| void_sale | 240 | 18,6 | 30,6 | 36,5 | 37,4 | 0 |
| open_cash_shift | 6 | 15,9 | 27,8 | 27,8 | 27,8 | 0 |
| close_cash_shift (6 a la vez) | 6 | 400,5 | 486 | 486 | 486 | 0 |

### Integridad: OK

- Stock por sucursal = inicial − vendido + anulado: 90 saldos producto × sucursal, sin diferencias.
- `products.stock` = inicial − vendido + anulado: 30 productos, sin diferencias.
- `product_stock_mismatches` (total = Σ sucursales): 0 filas.
- Sin ajustes de conciliación (`adjustment`) durante la corrida.
- Numeración de ventas del negocio 1..4850 sin huecos ni duplicados.
- Ventas OK del cliente = ventas en la base (por `client_request_id`): faltan 0, número distinto 0, desconocidas 0, fantasmas 0.
- Cierres Z del negocio 1..6 sin huecos ni duplicados.
- Los 6 turnos cerraron con el efectivo esperado (diferencia 0 contra lo calculado por el cliente y por el servidor).

## Lectura

- **create_sale se serializa por negocio**: toma `pg_advisory_xact_lock(hashtext('sale_number:' || tenant))` para numerar (`max(number) + 1`). Con 6 cajas al máximo el p50 de 61 ms es casi todo espera de ese lock (las otras RPC de la misma carga están en 5 a 30 ms). Con el ritmo real de un mostrador la espera es despreciable; el techo medido es ~80 ventas/s por negocio en este hardware. Es el primer cuello de botella si un negocio con muchas cajas creciera mucho.
- **Sin deadlocks** aunque `void_sale` no toma el lock del negocio y actualiza `products` en otro orden que `create_sale`: con anulaciones cada 20 ventas no apareció ninguno en 60 s. Conviene mirarlo en la corrida de 300 s.
- **Cierres Z**: `close_cash_shift` numera con `max(z_number) + 1` sin lock y `cash_z_closures` no tiene índice único `(tenant_id, z_number)`. Con 6 cierres simultáneos no hubo duplicados, pero es un riesgo latente (no es un bug reproducido por esta prueba). Si una corrida lo muestra, el chequeo "numeración de cierres Z" lo marca y el job falla.
- No se encontraron bugs de integridad.

## Bugs encontrados

Ninguno en esta corrida.

## Cómo repetirlo

```bash
pnpm db:start
node scripts/load-3-sucursales.mjs --duration=300   # aborta si la API o la base no son locales
# reporte en tmp/perf/load-3-sucursales.{json,md}
```

En CI: workflow **Perf** a mano (300 s por defecto) o cualquier PR que toque el script, el seed o el workflow (60 s).

## Pendiente

- Medir contra un entorno con red y tamaño de instancia de producción (staging, OPS-40) para dar el criterio por cerrado; en CI la evidencia es indicativa.
