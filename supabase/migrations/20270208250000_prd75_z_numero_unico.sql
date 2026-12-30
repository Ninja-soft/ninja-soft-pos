-- =============================================================================
-- 20270208250000_prd75_z_numero_unico  (PRD-75 · ADR-270)
--
-- El número del cierre Z del negocio (cash_z_closures.z_number) no tenía índice
-- único: dos cierres con el mismo número sólo los evitaba el lock.
--
-- Alcance real de la numeración (verificado en las migraciones vigentes):
--   * z_number          → por NEGOCIO (tenant_id).
--   * store_z_number    → por sucursal (tenant_id, store_id). Único desde F17.
--   * register_z_number → por caja (cash_register_id). Único desde F17.
-- Los tres los asigna el trigger BEFORE INSERT czc_numbering
-- (20261105100100_cierres_z_por_sucursal_y_caja, ADR-080), SECURITY DEFINER y
-- bajo pg_advisory_xact_lock('czc:' || tenant_id). Pisa el max + 1 que calcula
-- close_cash_shift (última definición: 20270208220000, OPS-27b), así que la
-- carrera que describe PRD-75 ya estaba cerrada por el trigger para cualquier
-- escritor de cash_z_closures (cierre normal, offline, Z a pedido). No se
-- recrea close_cash_shift: un segundo lock ahí sería redundante.
--
-- Lo que faltaba es la red de la base: este índice. Producción (2026-12-30):
-- 6 filas, 0 duplicados → se crea sin limpieza. Tabla chica: sin CONCURRENTLY.
-- =============================================================================

create unique index if not exists czc_tenant_z_number_key
  on public.cash_z_closures (tenant_id, z_number);

comment on index public.czc_tenant_z_number_key is
  'PRD-75 (ADR-270): un número de cierre Z por negocio. Lo asigna czc_numbering bajo lock por negocio.';
