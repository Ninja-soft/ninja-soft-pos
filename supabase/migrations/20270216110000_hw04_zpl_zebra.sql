-- =============================================================================
-- HW-04 · ZPL directo a Zebra por el puente (ADR-317)
-- -----------------------------------------------------------------------------
-- Nuevo tipo de impresora `zpl` (Zebra u otra térmica ZPL) para las etiquetas
-- de envío (ADR-103) y de Mercado Libre (ADR-104). La impresión sale por la
-- cola del equipo y el puente local (TCP 9100 / serie) ya existentes: no hay
-- tablas, RPC ni funciones nuevas. Es un FLAG-OPERATIVO (elección del dueño al
-- registrar la impresora), no una feature de plan: envíos ya está gateado por
-- `envios` y la impresora la gestiona quien ya podía (RLS de printers intacta).
--
-- Sólo se amplía el CHECK de printers.kind (definido inline en
-- 20261015130000_impresoras_marca_sucursal.sql → nombre por defecto
-- printers_kind_check). Idempotente.
-- =============================================================================

alter table printers drop constraint if exists printers_kind_check;
alter table printers
  add constraint printers_kind_check
  check (kind in ('thermal_58', 'thermal_80', 'a4', 'label', 'kitchen', 'zpl'));

comment on column printers.kind is
  'thermal_58 | thermal_80 | a4 | label | kitchen | zpl (HW-04: Zebra para etiquetas de envío y ML, sale por el puente local)';
