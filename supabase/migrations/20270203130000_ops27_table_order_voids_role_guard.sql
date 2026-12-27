-- =============================================================================
-- OPS-27 · ADR-219: `role_write_guard` en table_order_voids.
--
-- La matriz RPC × rol (tests/integration/rpc-matriz-roles.test.ts) mostró que
-- `mark_comanda_void_printed` deja a un usuario de solo lectura marcar como
-- impresas las anulaciones de comanda de mesa: la RPC sólo exige ser miembro
-- (`_dining_assert_member`) y table_order_voids, a diferencia de
-- delivery_order_voids (20261109600200), no tenía el trigger de rol. Regla de
-- ADR-071: viewer no escribe nunca en tablas operativas, ni por REST ni por RPC.
--
-- Mismo trigger y modo que delivery_order_voids. Las escrituras legítimas
-- (void_table_order_item, ack_comanda_void, mark_comanda_void_printed) las
-- hace personal operativo (cajero o más), que el modo `operate` deja pasar;
-- sin usuario (service_role, cron) el guard no aplica. Compatible hacia atrás.
-- Rollback: drop trigger if exists role_write_guard on public.table_order_voids;
-- =============================================================================

drop trigger if exists role_write_guard on public.table_order_voids;
create trigger role_write_guard before insert or update or delete on public.table_order_voids
  for each row execute function trg_role_write_guard('operate');
