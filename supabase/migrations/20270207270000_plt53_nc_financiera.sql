-- =============================================================================
-- PLT-53 · H168 · Nota de crédito financiera (ADR-254)
-- =============================================================================
-- Una NC por importe libre o por un % de la factura, con o sin factura
-- asociada, que NO mueve stock: acredita en la cuenta corriente del cliente,
-- encola el comprobante fiscal (ARCA WSFE) y deja su asiento contable.
--
--   A) fiscal_documents: origin admite 'financial_credit'; sale_id deja de ser
--      obligatorio (sólo para esa origin: NC sin factura asociada) y suma
--      financial_credit_id. La clave de idempotencia fiscal suma la nota (dos
--      NC financieras de la misma factura no chocan). La RLS de lectura suma
--      la NC sin venta, visible como su nota.
--   B) financial_credit_notes: la nota (negocio, cliente, venta opcional,
--      importe, %, motivo, desglose prorrateado, comprobante y movimiento de
--      cuenta). RLS por negocio (y por la venta, como fiscal_documents); se
--      escribe sólo por RPC. customer_account_movements.financial_credit_id
--      enlaza el crédito.
--   C) Capacidad nueva sales.credit_note (re-siembra del catálogo, ADR-138):
--      Dueño y Encargado; el Cajero no la tiene por defecto.
--   D) Acción de PIN nueva 'credit_note' (apagada por defecto, umbral en $).
--   E) _fcn_tax_lines (desglose: IVA y tributos de la factura prorrateados
--      por resto mayor, o la alícuota general sin factura),
--      arca_enqueue_financial_credit y la RPC financial_credit_note_create.
--   F) Redefinidas desde su definición viva, con los cambios marcados
--      "PLT-53" (tests/unit/plt53Migration.test.ts compara las copias):
--        · arca_snapshot (20270205100000_fis008): total, fecha y desglose de
--          la nota; credited_total cuenta también las NC financieras (la NC
--          de anulación acredita lo que queda).
--        · acc_sync_cc_movement (20270117100000_h160): el ajuste crédito de
--          una NC financiera va a Devoluciones de ventas + IVA débito fiscal
--          + percepciones, contra Deudores.
--        · libro_iva_data (20261103100000): la NC sin venta entra al libro.
--        · security_default_policy (20270110100000_h159): + 'credit_note'.
--
-- Gating en el servidor: plan cuenta_corriente (el crédito siempre va a la
-- cuenta), capacidad sales.credit_note en la sucursal, PIN opcional, cliente y
-- venta del negocio activo y de una sucursal del usuario. El comprobante
-- fiscal, como el de una devolución, sólo con facturacion_afip y si la venta
-- tiene factura; sin factura, con ARCA activo. Nunca "OR is_internal()".
--
-- Compatible hacia atrás (expand): columnas nuevas nullable, el código de main
-- no escribe ni lee financial_credit; sale_id sigue informado en todo lo que
-- no sea 'financial_credit' (check nuevo). El índice único de idempotencia se
-- reemplaza por uno con la misma clave + la nota (los INSERT existentes usan
-- "on conflict do nothing" sin destino). No borra datos.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) fiscal_documents
-- -----------------------------------------------------------------------------
alter table fiscal_documents drop constraint if exists fiscal_documents_origin_check;
alter table fiscal_documents add constraint fiscal_documents_origin_check
  check (origin in ('sale', 'return', 'void', 'financial_credit'));
alter table fiscal_documents alter column sale_id drop not null;
alter table fiscal_documents drop constraint if exists fiscal_documents_sale_required;
alter table fiscal_documents add constraint fiscal_documents_sale_required
  check (sale_id is not null or origin = 'financial_credit');

-- -----------------------------------------------------------------------------
-- B) financial_credit_notes
-- -----------------------------------------------------------------------------
create table if not exists financial_credit_notes (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants(id) on delete cascade,
  customer_id         uuid not null references customers(id),
  sale_id             uuid references sales(id),
  store_id            uuid references stores(id) on delete set null,
  amount              numeric(14,2) not null check (amount > 0),
  pct                 numeric(7,4) check (pct is null or (pct > 0 and pct <= 100)),
  reason              text not null check (char_length(btrim(reason)) between 3 and 500),
  -- Desglose prorrateado, en el formato de sale_tax_lines (kind, tax,
  -- rate_code, rate, base, amount, arca_id, jurisdiction, name): lo usan el
  -- comprobante (arca_snapshot), el Libro IVA y el asiento.
  tax_lines           jsonb not null default '[]'::jsonb check (jsonb_typeof(tax_lines) = 'array'),
  cbte_letter         text check (cbte_letter is null or cbte_letter in ('A', 'B', 'C', 'M', 'E')),
  assoc_document_id   uuid references fiscal_documents(id) on delete set null,
  fiscal_document_id  uuid references fiscal_documents(id) on delete set null,
  account_movement_id uuid references customer_account_movements(id) on delete set null,
  idempotency_key     text check (idempotency_key is null or char_length(idempotency_key) between 1 and 100),
  supervisor_id       uuid,
  created_by          uuid references public.users(id),
  created_at          timestamptz not null default now(),
  check (pct is null or sale_id is not null)
);
comment on table financial_credit_notes is
  'NC financiera (PLT-53, ADR-254): importe o % de la factura, sin mover stock. Acredita en la cuenta corriente y encola el comprobante. Sólo por financial_credit_note_create.';
create unique index if not exists financial_credit_notes_idem_uq
  on financial_credit_notes (tenant_id, idempotency_key) where idempotency_key is not null;
create index if not exists financial_credit_notes_tenant_idx on financial_credit_notes (tenant_id, created_at desc);
create index if not exists financial_credit_notes_customer_idx on financial_credit_notes (customer_id);
create index if not exists financial_credit_notes_sale_idx on financial_credit_notes (sale_id) where sale_id is not null;
create index if not exists financial_credit_notes_store_idx on financial_credit_notes (store_id) where store_id is not null;
create index if not exists financial_credit_notes_created_by_idx on financial_credit_notes (created_by) where created_by is not null;
create index if not exists financial_credit_notes_assoc_idx on financial_credit_notes (assoc_document_id) where assoc_document_id is not null;
create index if not exists financial_credit_notes_fiscal_idx on financial_credit_notes (fiscal_document_id) where fiscal_document_id is not null;
create index if not exists financial_credit_notes_movement_idx on financial_credit_notes (account_movement_id) where account_movement_id is not null;

alter table financial_credit_notes enable row level security;
drop policy if exists financial_credit_notes_select on financial_credit_notes;
create policy financial_credit_notes_select on financial_credit_notes for select
  using ((tenant_id = (select current_tenant_id())
          and (sale_id is null or exists (select 1 from sales s where s.id = financial_credit_notes.sale_id)))
         or (select internal_scope()));
revoke all on financial_credit_notes from anon, authenticated;
grant select on financial_credit_notes to authenticated;

alter table fiscal_documents add column if not exists financial_credit_id uuid references financial_credit_notes(id);
alter table fiscal_documents drop constraint if exists fiscal_documents_financial_credit_check;
alter table fiscal_documents add constraint fiscal_documents_financial_credit_check
  check ((origin = 'financial_credit') = (financial_credit_id is not null));
create index if not exists fiscal_documents_financial_credit_idx
  on fiscal_documents (financial_credit_id) where financial_credit_id is not null;

-- Idempotencia fiscal: la clave de siempre (venta, tipo, punto de venta,
-- origen, devolución) + la nota. Mismo comportamiento para lo existente.
create unique index if not exists fiscal_documents_idem_v2_uq
  on fiscal_documents (tenant_id, coalesce(sale_id, '00000000-0000-0000-0000-000000000000'::uuid),
                       coalesce(cbte_tipo, 0), coalesce(pto_vta, 0), origin,
                       coalesce(return_id, '00000000-0000-0000-0000-000000000000'::uuid),
                       coalesce(financial_credit_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where status <> 'cancelado';
drop index if exists fiscal_documents_idem_uq;

-- La NC sin venta se ve como su nota (por negocio); el resto, como antes:
-- donde se ve la venta.
drop policy if exists fiscal_documents_select on fiscal_documents;
create policy fiscal_documents_select on fiscal_documents for select
  using ((tenant_id = (select current_tenant_id())
          and (exists (select 1 from sales s where s.id = fiscal_documents.sale_id)
               or (fiscal_documents.sale_id is null
                   and exists (select 1 from financial_credit_notes n where n.id = fiscal_documents.financial_credit_id))))
         or (select internal_scope()));

alter table customer_account_movements add column if not exists financial_credit_id uuid references financial_credit_notes(id);
create index if not exists cam_financial_credit_idx
  on customer_account_movements (financial_credit_id) where financial_credit_id is not null;

-- -----------------------------------------------------------------------------
-- C) Catálogo de capacidades: sales.credit_note (Dueño y Encargado). El resto
--    es idéntico al seed vivo (20270103100000_logistica_l5_expedicion).
-- -----------------------------------------------------------------------------
-- Seed generado desde lib/permissions/capabilities.ts (no editar a mano).
-- @@SEED-INICIO@@
insert into permission_capabilities (key, module, label, description, level, risk, depends_on, requires_all, min_base, enforced, grant_feature, sort) values
  ('sales.view', 'ventas', 'Ver ventas', 'Ver el listado y el detalle de las ventas de sus sucursales.', 'view', 'low', '{}'::text[], '{}'::text[], 'viewer', 'ui', null, 10),
  ('sales.create', 'ventas', 'Vender y cobrar', 'Cobrar ventas en el POS dentro de su turno de caja.', 'operate', 'medium', array['sales.view', 'products.view']::text[], array['products.view', 'sales.view']::text[], 'cashier', 'server', null, 20),
  ('sales.void', 'ventas', 'Anular ventas del día', 'Anular una venta de hoy: vuelve el stock y sale la plata de la caja.', 'operate', 'high', array['sales.view']::text[], array['sales.view']::text[], 'cashier', 'server', null, 30),
  ('sales.void.past_days', 'ventas', 'Anular ventas de días anteriores', 'Anular ventas de otros días (hora de Argentina). Toca cierres ya hechos.', 'admin', 'critical', array['sales.void']::text[], array['sales.view', 'sales.void']::text[], 'cashier', 'server', null, 40),
  ('sales.return', 'ventas', 'Devoluciones y cambios', 'Registrar devoluciones, cambios y reintegros de una venta.', 'operate', 'high', array['sales.view']::text[], array['sales.view']::text[], 'cashier', 'server', null, 50),
  ('sales.credit_note', 'ventas', 'Notas de crédito por importe', 'Emitir una nota de crédito financiera (importe o % de la factura) que acredita en la cuenta corriente del cliente, sin mover stock.', 'admin', 'high', array['sales.view']::text[], array['sales.view']::text[], 'cashier', 'server', null, 60),
  ('cash.view', 'caja', 'Ver cajas y turnos', 'Ver las cajas, los turnos y los cierres de sus sucursales.', 'view', 'low', '{}'::text[], '{}'::text[], 'viewer', 'ui', null, 70),
  ('cash.open', 'caja', 'Abrir turno de caja', 'Abrir su propio turno en una caja de su sucursal.', 'operate', 'medium', array['cash.view']::text[], array['cash.view']::text[], 'cashier', 'server', null, 80),
  ('cash.close', 'caja', 'Cerrar turno de caja', 'Cerrar su turno con el arqueo y el cierre Z.', 'operate', 'medium', array['cash.open']::text[], array['cash.open', 'cash.view']::text[], 'cashier', 'server', null, 90),
  ('cash.movements', 'caja', 'Ingresos y retiros de caja', 'Cargar ingresos y retiros de plata en su turno.', 'operate', 'high', array['cash.open']::text[], array['cash.open', 'cash.view']::text[], 'cashier', 'server', null, 100),
  ('products.view', 'productos', 'Ver productos y precios', 'Ver el catálogo, las variantes y los precios.', 'view', 'low', '{}'::text[], '{}'::text[], 'viewer', 'ui', null, 110),
  ('products.edit', 'productos', 'Crear y editar productos', 'Alta, edición y baja de productos, variantes, categorías y marcas.', 'admin', 'medium', array['products.view']::text[], array['products.view']::text[], 'cashier', 'server', null, 120),
  ('products.price', 'productos', 'Cambiar precios y costos', 'Cambiar el precio de venta y el costo de un producto.', 'admin', 'high', array['products.edit']::text[], array['products.edit', 'products.view']::text[], 'cashier', 'server', null, 130),
  ('prices.manage', 'productos', 'Listas de precios y cambios masivos', 'Listas de precios, escalas, condiciones de pago y aumentos masivos.', 'admin', 'high', array['products.price']::text[], array['products.edit', 'products.price', 'products.view']::text[], 'cashier', 'server', null, 140),
  ('stock.view', 'stock', 'Ver stock e inventario', 'Stock por sucursal y depósito, movimientos e historial de ajustes.', 'view', 'low', '{}'::text[], '{}'::text[], 'viewer', 'server', null, 150),
  ('stock.valuation', 'stock', 'Ver costos y valuación del stock', 'Costo de cada producto, valor del stock y valor de cada ajuste.', 'admin', 'medium', array['stock.view']::text[], array['stock.view']::text[], 'viewer', 'server', 'ajustes_stock', 160),
  ('stock.export', 'stock', 'Exportar planillas de stock', 'Descargar el stock en Excel y la planilla para contar.', 'operate', 'low', array['stock.view']::text[], array['stock.view']::text[], 'viewer', 'ui', 'ajustes_stock', 170),
  ('stock.adjust', 'stock', 'Ajustar stock a mano', 'Sumar, restar o fijar stock con motivo, mermas y producción. Desde el umbral, queda pendiente de aprobación.', 'admin', 'high', array['stock.view']::text[], array['stock.view']::text[], 'cashier', 'server', 'ajustes_stock', 180),
  ('stock.count', 'stock', 'Contar stock', 'Conteos cíclicos y ajustes con motivo Conteo (inventario físico), aunque no pueda hacer otros ajustes.', 'operate', 'medium', array['stock.view']::text[], array['stock.view']::text[], 'cashier', 'server', 'ajustes_stock', 190),
  ('stock.import', 'stock', 'Importar ajustes y conteos desde Excel', 'Carga rápida desde la planilla. Además pide la importación desde Excel en el plan.', 'admin', 'high', array['stock.view']::text[], array['stock.view']::text[], 'manager', 'server', 'ajustes_stock', 200),
  ('stock.adjust.approve', 'stock', 'Aprobar ajustes de stock', 'Aprobar o rechazar los ajustes pendientes que cargó otra persona (auditor de inventario).', 'admin', 'critical', array['stock.view']::text[], array['stock.view']::text[], 'cashier', 'server', 'aprobacion_ajustes', 210),
  ('stock.settings', 'stock', 'Configurar la aprobación de ajustes', 'Prender la aprobación, el umbral, la foto obligatoria y quién aprueba.', 'admin', 'high', array['stock.view']::text[], array['stock.view']::text[], 'cashier', 'server', 'aprobacion_ajustes', 220),
  ('customers.view', 'clientes', 'Ver clientes', 'Ver la lista y la ficha de los clientes.', 'view', 'low', '{}'::text[], '{}'::text[], 'viewer', 'ui', null, 230),
  ('customers.create', 'clientes', 'Dar de alta clientes', 'Crear clientes nuevos desde Clientes o desde el POS.', 'operate', 'low', array['customers.view']::text[], array['customers.view']::text[], 'cashier', 'server', null, 240),
  ('customers.edit', 'clientes', 'Editar clientes', 'Cambiar datos de contacto y fiscales de un cliente.', 'operate', 'low', array['customers.view']::text[], array['customers.view']::text[], 'cashier', 'server', null, 250),
  ('customers.delete', 'clientes', 'Dar de baja clientes', 'Dar de baja un cliente (queda en la historia).', 'admin', 'medium', array['customers.edit']::text[], array['customers.edit', 'customers.view']::text[], 'cashier', 'server', null, 260),
  ('purchases.manage', 'compras', 'Compras y proveedores', 'Cargar compras, proveedores, recepciones y costos de compra.', 'admin', 'high', array['products.view']::text[], array['products.view']::text[], 'manager', 'server', null, 270),
  ('treasury.manage', 'finanzas', 'Tesorería', 'Cuentas, cheques, pagos y cobranzas de tesorería.', 'admin', 'high', '{}'::text[], '{}'::text[], 'manager', 'server', null, 280),
  ('taxes.manage', 'finanzas', 'Impuestos', 'Regímenes, alícuotas, percepciones y retenciones del negocio.', 'admin', 'high', '{}'::text[], '{}'::text[], 'manager', 'server', null, 290),
  ('accounting.manage', 'finanzas', 'Contabilidad', 'Plan de cuentas, asientos y períodos contables.', 'admin', 'high', '{}'::text[], '{}'::text[], 'manager', 'server', null, 300),
  ('reports.view', 'reportes', 'Ver reportes', 'Ver los reportes de ventas, caja y stock de sus sucursales.', 'view', 'low', '{}'::text[], '{}'::text[], 'viewer', 'ui', null, 310),
  ('reports.costs', 'reportes', 'Ver costos y márgenes', 'Ver márgenes, costo de lo vendido y alertas de margen.', 'admin', 'medium', array['reports.view']::text[], array['reports.view']::text[], 'viewer', 'server', null, 320),
  ('audit.view', 'reportes', 'Ver la auditoría', 'Ver quién hizo qué en el negocio (no sólo lo propio).', 'admin', 'medium', '{}'::text[], '{}'::text[], 'viewer', 'server', null, 330),
  ('config.edit', 'configuracion', 'Editar la configuración del POS', 'Topes de descuento, venta sin stock, tickets y reglas del POS.', 'admin', 'critical', '{}'::text[], '{}'::text[], 'manager', 'server', null, 340),
  ('config.security', 'configuracion', 'Seguridad y PIN de supervisor', 'Quién autoriza con PIN y qué acciones lo piden.', 'admin', 'critical', '{}'::text[], '{}'::text[], 'owner', 'server', null, 350),
  ('billing.manage', 'configuracion', 'Plan y suscripción', 'Cambiar el plan, pagar y ceder la titularidad.', 'admin', 'critical', '{}'::text[], '{}'::text[], 'owner', 'server', null, 360),
  ('team.view', 'equipo', 'Ver el equipo', 'Ver quién trabaja en el negocio y en qué sucursal.', 'view', 'low', '{}'::text[], '{}'::text[], 'viewer', 'ui', null, 370),
  ('team.manage', 'equipo', 'Invitar y gestionar personal', 'Invitar, editar, suspender y asignar roles (nunca más permisos que los propios).', 'admin', 'critical', array['team.view']::text[], array['team.view']::text[], 'manager', 'server', null, 380),
  ('team.roles', 'equipo', 'Crear y editar roles', 'Crear roles, cambiar sus permisos y dar permisos puntuales.', 'admin', 'critical', array['team.manage']::text[], array['team.manage', 'team.view']::text[], 'owner', 'server', null, 390),
  ('integrations.manage', 'integraciones', 'Conectar logísticas y medios de pago', 'Credenciales de logísticas y comisiones de los medios de pago.', 'admin', 'high', '{}'::text[], '{}'::text[], 'manager', 'server', null, 400),
  ('logistics.view', 'logistica', 'Ver Logística', 'Ver expedición, hojas de ruta, flota y el detalle de cada entrega.', 'view', 'low', '{}'::text[], '{}'::text[], 'viewer', 'server', null, 410),
  ('logistics.prepare', 'logistica', 'Armar y despachar entregas', 'Pasar entregas a armando y listo, despacharlas y emitir sus remitos.', 'operate', 'medium', array['logistics.view']::text[], array['logistics.view']::text[], 'cashier', 'server', null, 420),
  ('logistics.route.manage', 'logistica', 'Armar hojas de ruta', 'Crear hojas de ruta, sumar entregas, ordenar paradas, asignar camión y repartidor, y cancelar.', 'operate', 'medium', array['logistics.view']::text[], array['logistics.view']::text[], 'cashier', 'server', null, 430),
  ('logistics.deliver', 'logistica', 'Repartir con la app', 'Usar la app de reparto en sus hojas: salir, llegar, entregar con firma y foto o marcar que no se pudo.', 'operate', 'medium', '{}'::text[], '{}'::text[], 'cashier', 'server', null, 440),
  ('logistics.track', 'logistica', 'Ver el seguimiento', 'Ver en el mapa dónde está cada camión y lo entregado (llega con el mapa en vivo).', 'view', 'low', array['logistics.view']::text[], array['logistics.view']::text[], 'viewer', 'server', null, 450),
  ('logistics.fleet.manage', 'logistica', 'Flota, repartidores y orígenes', 'Alta y edición de vehículos con fotos, perfiles de repartidores y orígenes de reparto.', 'admin', 'medium', array['logistics.view']::text[], array['logistics.view']::text[], 'manager', 'server', null, 460),
  ('logistics.remito.void', 'logistica', 'Anular remitos', 'Anular un remito emitido con motivo.', 'admin', 'high', array['logistics.view']::text[], array['logistics.view']::text[], 'manager', 'ui', null, 470),
  ('logistics.cot.manage', 'logistica', 'COT: credenciales y reintentos', 'Cargar la clave de transporte de ARBA o AGIP y reintentar pedidos de COT (llega con el COT automático).', 'admin', 'critical', '{}'::text[], '{}'::text[], 'owner', 'ui', null, 480),
  ('logistics.settings', 'logistica', 'Configurar Logística', 'Remitos, copias y modelos, qué se exige en cada entrega y motivos de no entrega.', 'admin', 'high', array['logistics.view']::text[], array['logistics.view']::text[], 'manager', 'server', null, 490)
on conflict (key) do update set module = excluded.module, label = excluded.label, description = excluded.description,
  level = excluded.level, risk = excluded.risk, depends_on = excluded.depends_on, requires_all = excluded.requires_all,
  min_base = excluded.min_base, enforced = excluded.enforced, grant_feature = excluded.grant_feature, sort = excluded.sort,
  updated_at = now();

insert into permission_roles (id, tenant_id, key, name, description, color, icon, base_role, sort) values
  ('00000000-0000-4000-8000-0000000000a1', null, 'owner', 'Dueño', 'Todo el negocio, siempre. No se edita.', 'flame', 'crown', 'owner', 10),
  ('00000000-0000-4000-8000-0000000000a2', null, 'manager', 'Encargado', 'Opera todo el negocio salvo la configuración del POS, la seguridad y el plan.', 'gold', 'shield', 'manager', 20),
  ('00000000-0000-4000-8000-0000000000a3', null, 'cashier', 'Cajero', 'Vende y cobra en su turno, anula ventas del día y hace devoluciones.', 'blue', 'store', 'cashier', 30),
  ('00000000-0000-4000-8000-0000000000a4', null, 'viewer', 'Solo lectura', 'Mira ventas, caja, stock y reportes. No cambia nada.', 'slate', 'eye', 'viewer', 40),
  ('00000000-0000-4000-8000-0000000000a5', null, 'seller', 'Vendedor', 'Atiende y arma pedidos para que cobre la caja. No abre caja, no cobra ni anula.', 'green', 'tag', 'cashier', 50),
  ('00000000-0000-4000-8000-0000000000a6', null, 'auditor', 'Auditor', 'Mira todo, incluso costos y auditoría, sin tocar nada.', 'violet', 'search', 'viewer', 60),
  ('00000000-0000-4000-8000-0000000000a7', null, 'driver', 'Repartidor', 'Sólo la app de reparto: sus hojas de ruta, entregas con firma, foto y ubicación. No vende ni ve caja.', 'teal', 'truck', 'cashier', 70)
on conflict (id) do update set key = excluded.key, name = excluded.name, description = excluded.description,
  color = excluded.color, icon = excluded.icon, base_role = excluded.base_role, sort = excluded.sort, updated_at = now();

delete from permission_role_capabilities where tenant_id is null;
insert into permission_role_capabilities (role_id, capability, tenant_id) values
  ('00000000-0000-4000-8000-0000000000a1', 'sales.view', null),
  ('00000000-0000-4000-8000-0000000000a1', 'sales.create', null),
  ('00000000-0000-4000-8000-0000000000a1', 'sales.void', null),
  ('00000000-0000-4000-8000-0000000000a1', 'sales.void.past_days', null),
  ('00000000-0000-4000-8000-0000000000a1', 'sales.return', null),
  ('00000000-0000-4000-8000-0000000000a1', 'sales.credit_note', null),
  ('00000000-0000-4000-8000-0000000000a1', 'cash.view', null),
  ('00000000-0000-4000-8000-0000000000a1', 'cash.open', null),
  ('00000000-0000-4000-8000-0000000000a1', 'cash.close', null),
  ('00000000-0000-4000-8000-0000000000a1', 'cash.movements', null),
  ('00000000-0000-4000-8000-0000000000a1', 'products.view', null),
  ('00000000-0000-4000-8000-0000000000a1', 'products.edit', null),
  ('00000000-0000-4000-8000-0000000000a1', 'products.price', null),
  ('00000000-0000-4000-8000-0000000000a1', 'prices.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'stock.view', null),
  ('00000000-0000-4000-8000-0000000000a1', 'stock.valuation', null),
  ('00000000-0000-4000-8000-0000000000a1', 'stock.export', null),
  ('00000000-0000-4000-8000-0000000000a1', 'stock.adjust', null),
  ('00000000-0000-4000-8000-0000000000a1', 'stock.count', null),
  ('00000000-0000-4000-8000-0000000000a1', 'stock.import', null),
  ('00000000-0000-4000-8000-0000000000a1', 'stock.adjust.approve', null),
  ('00000000-0000-4000-8000-0000000000a1', 'stock.settings', null),
  ('00000000-0000-4000-8000-0000000000a1', 'customers.view', null),
  ('00000000-0000-4000-8000-0000000000a1', 'customers.create', null),
  ('00000000-0000-4000-8000-0000000000a1', 'customers.edit', null),
  ('00000000-0000-4000-8000-0000000000a1', 'customers.delete', null),
  ('00000000-0000-4000-8000-0000000000a1', 'purchases.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'treasury.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'taxes.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'accounting.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'reports.view', null),
  ('00000000-0000-4000-8000-0000000000a1', 'reports.costs', null),
  ('00000000-0000-4000-8000-0000000000a1', 'audit.view', null),
  ('00000000-0000-4000-8000-0000000000a1', 'config.edit', null),
  ('00000000-0000-4000-8000-0000000000a1', 'config.security', null),
  ('00000000-0000-4000-8000-0000000000a1', 'billing.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'team.view', null),
  ('00000000-0000-4000-8000-0000000000a1', 'team.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'team.roles', null),
  ('00000000-0000-4000-8000-0000000000a1', 'integrations.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'logistics.view', null),
  ('00000000-0000-4000-8000-0000000000a1', 'logistics.prepare', null),
  ('00000000-0000-4000-8000-0000000000a1', 'logistics.route.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'logistics.deliver', null),
  ('00000000-0000-4000-8000-0000000000a1', 'logistics.track', null),
  ('00000000-0000-4000-8000-0000000000a1', 'logistics.fleet.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'logistics.remito.void', null),
  ('00000000-0000-4000-8000-0000000000a1', 'logistics.cot.manage', null),
  ('00000000-0000-4000-8000-0000000000a1', 'logistics.settings', null),
  ('00000000-0000-4000-8000-0000000000a2', 'sales.view', null),
  ('00000000-0000-4000-8000-0000000000a2', 'sales.create', null),
  ('00000000-0000-4000-8000-0000000000a2', 'sales.void', null),
  ('00000000-0000-4000-8000-0000000000a2', 'sales.void.past_days', null),
  ('00000000-0000-4000-8000-0000000000a2', 'sales.return', null),
  ('00000000-0000-4000-8000-0000000000a2', 'sales.credit_note', null),
  ('00000000-0000-4000-8000-0000000000a2', 'cash.view', null),
  ('00000000-0000-4000-8000-0000000000a2', 'cash.open', null),
  ('00000000-0000-4000-8000-0000000000a2', 'cash.close', null),
  ('00000000-0000-4000-8000-0000000000a2', 'cash.movements', null),
  ('00000000-0000-4000-8000-0000000000a2', 'products.view', null),
  ('00000000-0000-4000-8000-0000000000a2', 'products.edit', null),
  ('00000000-0000-4000-8000-0000000000a2', 'products.price', null),
  ('00000000-0000-4000-8000-0000000000a2', 'prices.manage', null),
  ('00000000-0000-4000-8000-0000000000a2', 'stock.view', null),
  ('00000000-0000-4000-8000-0000000000a2', 'stock.valuation', null),
  ('00000000-0000-4000-8000-0000000000a2', 'stock.export', null),
  ('00000000-0000-4000-8000-0000000000a2', 'stock.adjust', null),
  ('00000000-0000-4000-8000-0000000000a2', 'stock.count', null),
  ('00000000-0000-4000-8000-0000000000a2', 'stock.import', null),
  ('00000000-0000-4000-8000-0000000000a2', 'customers.view', null),
  ('00000000-0000-4000-8000-0000000000a2', 'customers.create', null),
  ('00000000-0000-4000-8000-0000000000a2', 'customers.edit', null),
  ('00000000-0000-4000-8000-0000000000a2', 'customers.delete', null),
  ('00000000-0000-4000-8000-0000000000a2', 'purchases.manage', null),
  ('00000000-0000-4000-8000-0000000000a2', 'treasury.manage', null),
  ('00000000-0000-4000-8000-0000000000a2', 'taxes.manage', null),
  ('00000000-0000-4000-8000-0000000000a2', 'accounting.manage', null),
  ('00000000-0000-4000-8000-0000000000a2', 'reports.view', null),
  ('00000000-0000-4000-8000-0000000000a2', 'reports.costs', null),
  ('00000000-0000-4000-8000-0000000000a2', 'audit.view', null),
  ('00000000-0000-4000-8000-0000000000a2', 'team.view', null),
  ('00000000-0000-4000-8000-0000000000a2', 'team.manage', null),
  ('00000000-0000-4000-8000-0000000000a2', 'integrations.manage', null),
  ('00000000-0000-4000-8000-0000000000a2', 'logistics.view', null),
  ('00000000-0000-4000-8000-0000000000a2', 'logistics.prepare', null),
  ('00000000-0000-4000-8000-0000000000a2', 'logistics.route.manage', null),
  ('00000000-0000-4000-8000-0000000000a2', 'logistics.deliver', null),
  ('00000000-0000-4000-8000-0000000000a2', 'logistics.track', null),
  ('00000000-0000-4000-8000-0000000000a2', 'logistics.fleet.manage', null),
  ('00000000-0000-4000-8000-0000000000a2', 'logistics.remito.void', null),
  ('00000000-0000-4000-8000-0000000000a3', 'sales.view', null),
  ('00000000-0000-4000-8000-0000000000a3', 'sales.create', null),
  ('00000000-0000-4000-8000-0000000000a3', 'sales.void', null),
  ('00000000-0000-4000-8000-0000000000a3', 'sales.return', null),
  ('00000000-0000-4000-8000-0000000000a3', 'cash.view', null),
  ('00000000-0000-4000-8000-0000000000a3', 'cash.open', null),
  ('00000000-0000-4000-8000-0000000000a3', 'cash.close', null),
  ('00000000-0000-4000-8000-0000000000a3', 'cash.movements', null),
  ('00000000-0000-4000-8000-0000000000a3', 'products.view', null),
  ('00000000-0000-4000-8000-0000000000a3', 'stock.view', null),
  ('00000000-0000-4000-8000-0000000000a3', 'customers.view', null),
  ('00000000-0000-4000-8000-0000000000a3', 'customers.create', null),
  ('00000000-0000-4000-8000-0000000000a3', 'customers.edit', null),
  ('00000000-0000-4000-8000-0000000000a3', 'reports.view', null),
  ('00000000-0000-4000-8000-0000000000a3', 'team.view', null),
  ('00000000-0000-4000-8000-0000000000a3', 'logistics.view', null),
  ('00000000-0000-4000-8000-0000000000a3', 'logistics.prepare', null),
  ('00000000-0000-4000-8000-0000000000a4', 'sales.view', null),
  ('00000000-0000-4000-8000-0000000000a4', 'cash.view', null),
  ('00000000-0000-4000-8000-0000000000a4', 'products.view', null),
  ('00000000-0000-4000-8000-0000000000a4', 'stock.view', null),
  ('00000000-0000-4000-8000-0000000000a4', 'stock.valuation', null),
  ('00000000-0000-4000-8000-0000000000a4', 'stock.export', null),
  ('00000000-0000-4000-8000-0000000000a4', 'customers.view', null),
  ('00000000-0000-4000-8000-0000000000a4', 'reports.view', null),
  ('00000000-0000-4000-8000-0000000000a4', 'team.view', null),
  ('00000000-0000-4000-8000-0000000000a4', 'logistics.view', null),
  ('00000000-0000-4000-8000-0000000000a5', 'sales.view', null),
  ('00000000-0000-4000-8000-0000000000a5', 'products.view', null),
  ('00000000-0000-4000-8000-0000000000a5', 'stock.view', null),
  ('00000000-0000-4000-8000-0000000000a5', 'customers.view', null),
  ('00000000-0000-4000-8000-0000000000a5', 'customers.create', null),
  ('00000000-0000-4000-8000-0000000000a5', 'customers.edit', null),
  ('00000000-0000-4000-8000-0000000000a5', 'team.view', null),
  ('00000000-0000-4000-8000-0000000000a5', 'logistics.view', null),
  ('00000000-0000-4000-8000-0000000000a6', 'sales.view', null),
  ('00000000-0000-4000-8000-0000000000a6', 'cash.view', null),
  ('00000000-0000-4000-8000-0000000000a6', 'products.view', null),
  ('00000000-0000-4000-8000-0000000000a6', 'stock.view', null),
  ('00000000-0000-4000-8000-0000000000a6', 'customers.view', null),
  ('00000000-0000-4000-8000-0000000000a6', 'reports.view', null),
  ('00000000-0000-4000-8000-0000000000a6', 'team.view', null),
  ('00000000-0000-4000-8000-0000000000a6', 'logistics.view', null),
  ('00000000-0000-4000-8000-0000000000a6', 'logistics.track', null),
  ('00000000-0000-4000-8000-0000000000a6', 'stock.valuation', null),
  ('00000000-0000-4000-8000-0000000000a6', 'stock.export', null),
  ('00000000-0000-4000-8000-0000000000a6', 'reports.costs', null),
  ('00000000-0000-4000-8000-0000000000a6', 'audit.view', null),
  ('00000000-0000-4000-8000-0000000000a7', 'logistics.deliver', null);
-- @@SEED-FIN@@

-- -----------------------------------------------------------------------------
-- D) PIN de supervisor: acción 'credit_note' (apagada por defecto). Definición
--    viva de 20270110100000_h159_caja_pro + la clave nueva. security_effective
--    completa las acciones nuevas en la configuración guardada.
-- -----------------------------------------------------------------------------
create or replace function security_default_policy()
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'discount_over',     jsonb_build_object('enabled', false, 'threshold', 20),
    'cambio_precio',     jsonb_build_object('enabled', true,  'threshold', 0),
    'sale_void',         jsonb_build_object('enabled', false, 'threshold', 0),
    'sale_return',       jsonb_build_object('enabled', false, 'threshold', 0),
    'cash_out',          jsonb_build_object('enabled', false, 'threshold', 0),
    'cash_in',           jsonb_build_object('enabled', false, 'threshold', 0),
    'shift_force_close', jsonb_build_object('enabled', true,  'threshold', 0),
    'abrir_cajon',       jsonb_build_object('enabled', true,  'threshold', 0),
    'reintegro_mp',      jsonb_build_object('enabled', true,  'threshold', 0),
    'cart_remove',       jsonb_build_object('enabled', false, 'threshold', 0), -- PLT-53 era: 'cart_remove',       jsonb_build_object('enabled', false, 'threshold', 0));
    'credit_note',       jsonb_build_object('enabled', false, 'threshold', 0)); -- PLT-53
$$;

-- -----------------------------------------------------------------------------
-- E) Desglose, encolado fiscal y RPC
-- -----------------------------------------------------------------------------
-- Desglose de la NC (espejo de prorateTaxLines / generalRateLines en
-- lib/sales/financialCreditNote.ts). Con factura con desglose: cada base de
-- IVA, cada importe (IVA, internos, percepciones) y lo que el desglose no
-- explica se reparten por resto mayor en centavos; el resto va a la base de
-- la primera línea de IVA, así bases + importes = importe de la NC exacto.
-- Sin factura o sin desglose: la alícuota general del negocio
-- (tax_settings.default_rate_code); letra C, sin IVA discriminado.
create or replace function _fcn_tax_lines(p_tenant uuid, p_sale uuid, p_amount numeric, p_letter text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_target bigint := round(coalesce(p_amount, 0) * 100);
  v_total  bigint;
  v_lines  jsonb := '[]'::jsonb;
  v_n      int;
  v_w      bigint[] := '{}';
  v_sline  int[] := '{}';
  v_spart  text[] := '{}';
  v_expl   bigint := 0;
  v_sum    numeric;
  v_alloc  bigint[];
  v_base   bigint[];
  v_amt    bigint[];
  v_first  int;
  v_rest   bigint;
  v_out    jsonb := '[]'::jsonb;
  v_rate   tax_iva_rates%rowtype;
  v_b      bigint;
  e        jsonb;
  i        int;
  k        int;
begin
  if v_target <= 0 then
    return '[]'::jsonb;
  end if;
  if p_sale is not null then
    select round(s.total * 100) into v_total from sales s where s.id = p_sale and s.tenant_id = p_tenant;
    select coalesce(jsonb_agg(jsonb_build_object('kind', l.kind, 'tax', l.tax, 'rate_code', l.rate_code, 'rate', l.rate,
                                                 'base', l.base, 'amount', l.amount, 'arca_id', l.arca_id,
                                                 'jurisdiction', l.jurisdiction, 'name', l.name) order by l.created_at, l.id), '[]'::jsonb)
      into v_lines
      from sale_tax_lines l
     where l.sale_id = p_sale and l.tenant_id = p_tenant;
  end if;
  v_n := jsonb_array_length(v_lines);

  if coalesce(v_total, 0) > 0 and v_n > 0 then
    for i in 0 .. v_n - 1 loop
      e := v_lines -> i;
      if e ->> 'kind' = 'iva' then
        v_w := v_w || round((e ->> 'base')::numeric * 100)::bigint;
        v_sline := v_sline || i;
        v_spart := v_spart || 'base'::text;
        v_expl := v_expl + round((e ->> 'base')::numeric * 100)::bigint;
        v_first := coalesce(v_first, i);
      end if;
      v_w := v_w || round((e ->> 'amount')::numeric * 100)::bigint;
      v_sline := v_sline || i;
      v_spart := v_spart || 'amount'::text;
      v_expl := v_expl + round((e ->> 'amount')::numeric * 100)::bigint;
    end loop;
    v_w := v_w || greatest(v_total - v_expl, 0);
    select sum(greatest(w, 0)) into v_sum from unnest(v_w) as u(w);
    if coalesce(v_sum, 0) <= 0 then
      return '[]'::jsonb;
    end if;
    with c as (
      select u.k, greatest(u.w, 0)::numeric as w from unnest(v_w) with ordinality as u(w, k)
    ), f as (
      select c.k, floor(v_target * c.w / v_sum) as fl, v_target * c.w / v_sum - floor(v_target * c.w / v_sum) as fr from c
    ), r as (
      select f.k, f.fl, row_number() over (order by f.fr desc, f.k) as rn, v_target - sum(f.fl) over () as lft from f
    )
    select array_agg((r.fl + case when r.rn <= r.lft then 1 else 0 end)::bigint order by r.k) into v_alloc from r;

    v_base := array_fill(0::bigint, array[v_n]);
    v_amt := array_fill(0::bigint, array[v_n]);
    for k in 1 .. coalesce(array_length(v_sline, 1), 0) loop
      if v_spart[k] = 'base' then
        v_base[v_sline[k] + 1] := v_alloc[k];
      else
        v_amt[v_sline[k] + 1] := v_alloc[k];
      end if;
    end loop;
    v_rest := v_alloc[array_length(v_alloc, 1)];
    if v_rest > 0 and v_first is not null then
      v_base[v_first + 1] := v_base[v_first + 1] + v_rest;
    end if;
    for i in 0 .. v_n - 1 loop
      e := v_lines -> i;
      v_out := v_out || jsonb_build_array(e || jsonb_build_object(
        'base', case when e ->> 'kind' = 'iva' then round(v_base[i + 1]::numeric / 100, 2)
                     else round(round(round((e ->> 'base')::numeric * 100) * v_target / v_total)::numeric / 100, 2) end,
        'amount', round(v_amt[i + 1]::numeric / 100, 2)));
    end loop;
    return v_out;
  end if;

  if p_letter = 'C' then
    return '[]'::jsonb;
  end if;
  select * into v_rate from tax_iva_rates
   where code = coalesce(_tax_settings_eff(p_tenant) ->> 'default_rate_code', '21');
  if not found then
    select * into v_rate from tax_iva_rates where code = '21';
  end if;
  v_b := case when v_rate.kind = 'gravado' and v_rate.rate > 0
              then round(v_target / (1 + v_rate.rate / 100)) else v_target end;
  return jsonb_build_array(jsonb_build_object(
    'kind', 'iva', 'tax', 'iva', 'rate_code', v_rate.code, 'rate', v_rate.rate,
    'base', round(v_b::numeric / 100, 2), 'amount', round((v_target - v_b)::numeric / 100, 2),
    'arca_id', v_rate.arca_id, 'jurisdiction', null, 'name', null));
end;
$$;
revoke all on function _fcn_tax_lines(uuid, uuid, numeric, text) from public, anon, authenticated;
grant execute on function _fcn_tax_lines(uuid, uuid, numeric, text) to service_role;

-- Comprobante fiscal de la nota. Con factura: como una devolución, sólo si la
-- venta tiene factura (aprobada o en camino), con su letra, punto de venta,
-- ambiente y receptor; espera en la cola hasta que la factura esté aprobada
-- (arca_claim) y sale con CbtesAsoc. Sin factura: con ARCA activo, letra de
-- la matriz (cbte_letter_infer, guardada en la nota), receptor desde la ficha
-- del cliente y punto de venta de la caja abierta del usuario o de la
-- sucursal; sale con PeriodoAsoc (worker.ts).
create or replace function arca_enqueue_financial_credit(p_note uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_n     financial_credit_notes%rowtype;
  v_set   arca_settings%rowtype;
  v_orig  fiscal_documents%rowtype;
  v_sale  sales%rowtype;
  v_cust  customers%rowtype;
  v_rec   jsonb;
  v_pv    integer;
  v_shift uuid;
  v_block text;
  v_doc_n text;
  v_new   uuid;
begin
  select * into v_n from financial_credit_notes where id = p_note;
  if not found then
    return null;
  end if;
  if not tenant_has_feature_for(v_n.tenant_id, 'facturacion_afip') then
    return null;
  end if;

  if v_n.sale_id is not null then
    select * into v_orig from fiscal_documents
     where tenant_id = v_n.tenant_id and sale_id = v_n.sale_id and origin = 'sale'
       and status not in ('cancelado', 'rechazado')
     order by created_at desc limit 1;
    if not found then
      return null;
    end if;
    select * into v_sale from sales where id = v_n.sale_id;
    v_rec := coalesce(v_orig.receptor_override, v_sale.fiscal_snapshot -> 'receptor', '{}'::jsonb);
    insert into fiscal_documents (tenant_id, sale_id, origin, assoc_document_id, financial_credit_id, environment,
                                  store_id, cbte_letter, cbte_tipo, pto_vta, imp_total, receptor_override, status,
                                  last_error_code, last_error_msg, created_by)
    values (v_n.tenant_id, v_n.sale_id, 'financial_credit', v_orig.id, v_n.id, v_orig.environment, v_orig.store_id,
            v_orig.cbte_letter, arca_cbte_tipo(v_orig.cbte_letter, 'nc'), v_orig.pto_vta, v_n.amount, v_rec,
            case when v_orig.cbte_letter is null or v_orig.pto_vta is null then 'requiere_accion' else 'pendiente' end,
            case when v_orig.cbte_letter is null or v_orig.pto_vta is null then 'factura_sin_datos' end,
            case when v_orig.cbte_letter is null or v_orig.pto_vta is null
                 then 'La factura original todavía no tiene tipo o punto de venta.' end,
            auth.uid())
    on conflict do nothing
    returning id into v_new;
    return v_new;
  end if;

  select * into v_set from arca_settings where tenant_id = v_n.tenant_id;
  if not found or not v_set.enabled then
    return null;
  end if;
  select * into v_cust from customers where id = v_n.customer_id and tenant_id = v_n.tenant_id;
  v_doc_n := nullif(regexp_replace(coalesce(v_cust.document_number, ''), '\D', '', 'g'), '');
  v_rec := jsonb_build_object(
    'customer_id', v_cust.id, 'name', v_cust.name,
    'iva_condition', coalesce(v_cust.iva_condition, 'consumidor_final'),
    'arca_condition_id', fiscal_condition_arca_id(v_cust.iva_condition),
    'doc_type', case when v_doc_n is null then null else v_cust.document_type end,
    'arca_doc_type', case when v_doc_n is null then 99 else doc_type_arca_id(v_cust.document_type) end,
    'doc_number', coalesce(v_doc_n, '0'), 'address', v_cust.address);
  select sh.id into v_shift
    from cash_shifts sh join cash_registers r on r.id = sh.cash_register_id
   where sh.tenant_id = v_n.tenant_id and sh.status = 'open' and sh.opened_by = v_n.created_by
     and r.store_id = v_n.store_id
   order by sh.opened_at desc limit 1;
  v_pv := arca_pos_for(v_n.store_id, v_shift);
  v_block := _arca_blocker(v_n.cbte_letter, v_pv, v_rec, 'financial_credit');
  insert into fiscal_documents (tenant_id, sale_id, origin, financial_credit_id, environment, store_id, cbte_letter,
                                cbte_tipo, pto_vta, imp_total, receptor_override, status, last_error_code,
                                last_error_msg, created_by)
  values (v_n.tenant_id, null, 'financial_credit', v_n.id, v_set.environment, v_n.store_id, v_n.cbte_letter,
          arca_cbte_tipo(v_n.cbte_letter, 'nc'), v_pv, v_n.amount, v_rec,
          case when v_block is null then 'pendiente' else 'requiere_accion' end,
          v_block, _arca_blocker_msg(v_block), auth.uid())
  on conflict do nothing
  returning id into v_new;
  return v_new;
end;
$$;
revoke all on function arca_enqueue_financial_credit(uuid) from public, anon, authenticated;
grant execute on function arca_enqueue_financial_credit(uuid) to service_role;

-- Resumen de una nota (respuesta de la RPC, también en el reintento idempotente).
create or replace function _fcn_result(p_note uuid, p_duplicate boolean)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'ok', true, 'duplicate', p_duplicate, 'id', n.id, 'customer_id', n.customer_id, 'sale_id', n.sale_id,
    'amount', n.amount, 'pct', n.pct, 'letter', n.cbte_letter, 'tax_lines', n.tax_lines,
    'movement_id', n.account_movement_id, 'fiscal_document_id', n.fiscal_document_id,
    'fiscal_status', (select d.status from fiscal_documents d where d.id = n.fiscal_document_id),
    'balance', account_balance(n.customer_id))
  from financial_credit_notes n where n.id = p_note;
$$;
revoke all on function _fcn_result(uuid, boolean) from public, anon, authenticated;
grant execute on function _fcn_result(uuid, boolean) to service_role;

-- NC financiera (PLT-53). Importe (p_amount) o % de la factura (p_pct), uno
-- solo. Con factura (p_sale): venta completada del cliente, en una sucursal
-- del usuario; tope = total de la venta - devoluciones - NC financieras
-- previas. Sin factura: sólo clientes con cuenta corriente (movimientos o
-- límite de crédito). Siempre: un ajuste crédito en la cuenta corriente,
-- imputado primero a los cargos abiertos de esa factura y el resto como
-- siempre (account_reconcile); el comprobante fiscal
-- (arca_enqueue_financial_credit); el asiento lo hace el trigger de la cuenta
-- (acc_sync_cc_movement); auditada. No mueve stock. Idempotente por
-- p_idempotency_key (mismo cliente y venta → la misma nota).
create or replace function financial_credit_note_create(
  p_customer        uuid,
  p_sale            uuid default null,
  p_amount          numeric default null,
  p_pct             numeric default null,
  p_reason          text default null,
  p_idempotency_key text default null,
  p_store           uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_key    text := nullif(btrim(coalesce(p_idempotency_key, '')), '');
  v_cust   customers%rowtype;
  v_sale   sales%rowtype;
  v_prev   financial_credit_notes%rowtype;
  v_inv    fiscal_documents%rowtype;
  v_tax    jsonb;
  v_store  uuid;
  v_left   numeric;
  v_amount numeric;
  v_letter text;
  v_lines  jsonb;
  v_note   uuid;
  v_mov    uuid;
  v_doc    uuid;
  v_sup    uuid;
  v_rest   numeric;
  v_take   numeric;
  d        record;
begin
  if v_tenant is null or auth.uid() is null then
    raise exception 'no_tenant';
  end if;
  -- Solo lectura nunca acredita (antes de mirar datos).
  if coalesce(member_role_in(v_tenant), 'viewer') = 'viewer' then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not tenant_has_feature_for(v_tenant, 'cuenta_corriente') then
    raise exception 'feature_not_in_plan: cuenta_corriente';
  end if;
  perform assert_staff_operational();
  perform assert_account_active(v_tenant);
  if v_key is not null and char_length(v_key) > 100 then
    raise exception 'invalid_idempotency_key';
  end if;

  -- Orden de bloqueo: venta y después cliente, como void_sale y
  -- return_sale_v2 (evita el deadlock). La venta bloqueada serializa la nota
  -- con otras notas, devoluciones y la anulación de esa venta.
  if p_sale is not null then
    perform 1 from sales where id = p_sale and tenant_id = v_tenant for update;
  end if;
  select * into v_cust from customers
   where id = p_customer and tenant_id = v_tenant and deleted_at is null
   for update;
  if not found then
    raise exception 'customer_not_found';
  end if;

  if p_sale is not null then
    select * into v_sale from sales where id = p_sale and tenant_id = v_tenant and status = 'completed' for update;
    if not found or not coalesce(user_can_access_store(v_sale.store_id), false) then
      raise exception 'sale_not_found';
    end if;
    if v_sale.customer_id is distinct from p_customer then
      raise exception 'customer_mismatch';
    end if;
    v_store := v_sale.store_id;
  else
    if p_store is not null then
      if not exists (select 1 from stores s where s.id = p_store and s.tenant_id = v_tenant and s.deleted_at is null)
         or not coalesce(user_can_access_store(p_store), false) then
        raise exception 'store_not_found';
      end if;
      v_store := p_store;
    else
      select r.store_id into v_store
        from cash_shifts sh join cash_registers r on r.id = sh.cash_register_id
       where sh.tenant_id = v_tenant and sh.status = 'open' and sh.opened_by = auth.uid()
       order by sh.opened_at desc limit 1;
      if v_store is null then
        select s.id into v_store from stores s
         where s.tenant_id = v_tenant and s.deleted_at is null and coalesce(user_can_access_store(s.id), false)
         order by s.is_default desc, s.created_at
         limit 1;
      end if;
    end if;
  end if;

  -- Capacidad en la sucursal de la operación (rol pisado por la asignación).
  if not (case when v_store is null then has_capability('sales.credit_note')
               else has_capability_at('sales.credit_note', v_store) end) then
    raise exception 'forbidden_capability' using errcode = '42501', detail = 'capability:sales.credit_note';
  end if;

  -- Reintento (doble click, red): la misma nota, sin escribir nada.
  if v_key is not null then
    select * into v_prev from financial_credit_notes where tenant_id = v_tenant and idempotency_key = v_key;
    if found then
      if v_prev.customer_id <> p_customer or v_prev.sale_id is distinct from p_sale then
        raise exception 'idempotency_conflict';
      end if;
      return _fcn_result(v_prev.id, true);
    end if;
  end if;

  if v_reason is null or char_length(v_reason) < 3 then
    raise exception 'reason_required';
  end if;
  v_reason := left(v_reason, 500);
  if (p_amount is null) = (p_pct is null) then
    raise exception 'amount_or_pct';
  end if;
  if p_sale is null then
    if p_pct is not null then
      raise exception 'pct_requires_sale';
    end if;
    if coalesce(v_cust.credit_limit, 0) <= 0
       and not exists (select 1 from customer_account_movements m
                        where m.tenant_id = v_tenant and m.customer_id = p_customer) then
      raise exception 'customer_without_account';
    end if;
  end if;

  if p_pct is not null then
    if not (p_pct > 0 and p_pct <= 100) then
      raise exception 'invalid_pct';
    end if;
    v_amount := round(v_sale.total * round(p_pct, 4) / 100, 2);
  else
    v_amount := round(p_amount, 2);
  end if;
  if v_amount is null or v_amount <= 0 then
    raise exception 'invalid_amount';
  end if;
  if p_sale is not null then
    v_left := round(v_sale.total
                    - coalesce((select sum(r.total) from sale_returns r where r.sale_id = p_sale and r.tenant_id = v_tenant), 0)
                    - coalesce((select sum(n.amount) from financial_credit_notes n where n.sale_id = p_sale and n.tenant_id = v_tenant), 0), 2);
    if v_amount > v_left then
      raise exception 'amount_exceeds_balance' using detail = 'left:' || greatest(v_left, 0)::text;
    end if;
  end if;

  -- PIN de supervisor opcional (acción 'credit_note', umbral en $).
  v_sup := require_supervisor('credit_note', v_amount, coalesce(p_sale, p_customer));

  -- Letra: la de la factura asociada, o la de la matriz.
  v_tax := _tax_settings_eff(v_tenant);
  if p_sale is not null then
    select * into v_inv from fiscal_documents
     where tenant_id = v_tenant and sale_id = p_sale and origin = 'sale' and status not in ('cancelado', 'rechazado')
     order by created_at desc limit 1;
    v_letter := coalesce(v_inv.cbte_letter, v_sale.cbte_letter);
  else
    v_letter := cbte_letter_infer(v_tax ->> 'iva_condition', v_cust.iva_condition,
                                  coalesce((v_tax ->> 'issues_cbte_m')::boolean, false));
  end if;
  v_lines := _fcn_tax_lines(v_tenant, p_sale, v_amount, v_letter);

  insert into financial_credit_notes (tenant_id, customer_id, sale_id, store_id, amount, pct, reason, tax_lines,
                                      cbte_letter, assoc_document_id, idempotency_key, supervisor_id, created_by)
  values (v_tenant, p_customer, p_sale, v_store, v_amount, round(p_pct, 4), v_reason, v_lines, v_letter, v_inv.id, v_key,
          v_sup, auth.uid())
  on conflict (tenant_id, idempotency_key) where idempotency_key is not null do nothing
  returning id into v_note;
  if v_note is null then
    select * into v_prev from financial_credit_notes where tenant_id = v_tenant and idempotency_key = v_key;
    if v_prev.customer_id <> p_customer or v_prev.sale_id is distinct from p_sale then
      raise exception 'idempotency_conflict';
    end if;
    return _fcn_result(v_prev.id, true);
  end if;

  -- Crédito en la cuenta corriente, imputado primero a la factura.
  insert into customer_account_movements (tenant_id, customer_id, kind, delta, sale_id, reason, note, created_by,
                                          financial_credit_id)
  values (v_tenant, p_customer, 'adjust_credit', -v_amount, p_sale, 'Nota de crédito', v_reason, auth.uid(), v_note)
  returning id into v_mov;
  v_rest := v_amount;
  if p_sale is not null then
    for d in
      select od.id, od.open_amount from account_open_debits(v_tenant, p_customer) od
       where od.sale_id = p_sale
       order by od.due_date nulls last, od.created_at, od.id
    loop
      exit when v_rest <= 0;
      v_take := least(v_rest, d.open_amount);
      if v_take > 0 then
        insert into customer_account_allocations (tenant_id, payment_id, charge_id, amount, created_by)
        values (v_tenant, v_mov, d.id, v_take, auth.uid());
        v_rest := v_rest - v_take;
      end if;
    end loop;
  end if;
  perform account_reconcile(p_customer);

  v_doc := arca_enqueue_financial_credit(v_note);
  update financial_credit_notes set account_movement_id = v_mov, fiscal_document_id = v_doc where id = v_note;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, reason, after_data, store_id)
  values (v_tenant, auth.uid(), 'financial_credit_notes', v_note, 'financial_credit_note_created', v_reason,
          jsonb_build_object('customer_id', p_customer, 'sale_id', p_sale, 'amount', v_amount, 'pct', p_pct,
                             'letter', v_letter, 'movement_id', v_mov, 'fiscal_document_id', v_doc,
                             'supervisor_id', v_sup, 'stock', false),
          v_store);
  return _fcn_result(v_note, false);
end;
$$;
revoke all on function financial_credit_note_create(uuid, uuid, numeric, numeric, text, text, uuid) from public, anon;
grant execute on function financial_credit_note_create(uuid, uuid, numeric, numeric, text, text, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- F) Redefinidas desde su definición viva (cambios marcados PLT-53)
-- -----------------------------------------------------------------------------
-- arca_snapshot: definición de 20270205100000_fis008_snapshot_nro_taken.
create or replace function arca_snapshot(p_doc uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_doc   fiscal_documents%rowtype;
  v_sale  sales%rowtype;
  v_tax   jsonb;
  v_assoc fiscal_documents%rowtype;
  v_note  financial_credit_notes%rowtype; -- PLT-53
begin
  select * into v_doc from fiscal_documents where id = p_doc;
  if not found then
    return null;
  end if;
  select * into v_sale from sales where id = v_doc.sale_id;
  -- PLT-53 >>>
  -- NC financiera: el importe de la nota es el total, su desglose prorrateado
  -- son las líneas y la fecha es la de la nota (no la de la factura).
  if v_doc.financial_credit_id is not null then
    select * into v_note from financial_credit_notes where id = v_doc.financial_credit_id;
  end if;
  -- <<< PLT-53
  v_tax := _tax_settings_eff(v_doc.tenant_id);
  if v_doc.assoc_document_id is not null then
    select * into v_assoc from fiscal_documents where id = v_doc.assoc_document_id;
  end if;
  return jsonb_build_object(
    'document', to_jsonb(v_doc) - 'request_xml' - 'response_xml' - 'events',
    'sale', jsonb_build_object(
      'id', v_sale.id, 'number', v_sale.number, 'created_at', coalesce(v_note.created_at, v_sale.created_at), 'status', v_sale.status, -- PLT-53 era: 'id', v_sale.id, 'number', v_sale.number, 'created_at', v_sale.created_at, 'status', v_sale.status,
      'total', coalesce(v_note.amount, v_sale.total), 'net_taxed', v_sale.net_taxed, 'net_exempt', v_sale.net_exempt, -- PLT-53 era: 'total', v_sale.total, 'net_taxed', v_sale.net_taxed, 'net_exempt', v_sale.net_exempt,
      'net_untaxed', v_sale.net_untaxed, 'iva_total', v_sale.iva_total,
      'internal_tax_total', v_sale.internal_tax_total, 'perception_total', v_sale.perception_total,
      'cbte_letter', v_sale.cbte_letter,
      -- ADR-116: período del servicio y vencimiento del pago.
      'service_from', v_sale.service_from, 'service_to', v_sale.service_to, 'payment_due', v_sale.payment_due,
      -- FIS-001: momento real de la venta offline (created_at es el de la sincronización).
      'offline_sold_at', v_sale.offline_sold_at,
      'receptor', coalesce(v_doc.receptor_override, v_sale.fiscal_snapshot -> 'receptor', '{}'::jsonb)),
    'tax_lines', case when v_note.id is not null then v_note.tax_lines else coalesce(( -- PLT-53 era: 'tax_lines', coalesce((
      select jsonb_agg(jsonb_build_object('kind', l.kind, 'tax', l.tax, 'rate_code', l.rate_code, 'rate', l.rate,
                                          'base', l.base, 'amount', l.amount, 'arca_id', l.arca_id,
                                          'jurisdiction', l.jurisdiction, 'name', l.name) order by l.created_at, l.id)
        from sale_tax_lines l where l.sale_id = v_sale.id), '[]'::jsonb) end, -- PLT-53 era: from sale_tax_lines l where l.sale_id = v_sale.id), '[]'::jsonb),
    'has_services', exists (select 1 from sale_items i join products p on p.id = i.product_id
                             where i.sale_id = v_sale.id and p.is_service),
    'has_goods', exists (select 1 from sale_items i left join products p on p.id = i.product_id
                          where i.sale_id = v_sale.id and coalesce(p.is_service, false) = false),
    'return_total', (select r.total from sale_returns r where r.id = v_doc.return_id),
    'credited_total', coalesce((
      select sum(o.imp_total) from fiscal_documents o
       where o.sale_id = v_doc.sale_id and o.origin in ('return', 'financial_credit') and o.id <> v_doc.id -- PLT-53 era: where o.sale_id = v_doc.sale_id and o.origin = 'return' and o.id <> v_doc.id
         and o.status not in ('cancelado', 'rechazado')), 0),
    'assoc', case when v_doc.assoc_document_id is null then null else jsonb_build_object(
      'cbte_tipo', v_assoc.cbte_tipo, 'pto_vta', v_assoc.pto_vta, 'cbte_nro', v_assoc.cbte_nro,
      'cbte_fch', v_assoc.cbte_fch, 'imp_total', v_assoc.imp_total) end,
    'emitter', jsonb_build_object('cuit', v_tax ->> 'cuit', 'iva_condition', v_tax ->> 'iva_condition'),
    -- FIS-001: también los de la serie con número asignado que esperan resultado.
    'last_fch', (select max(o.cbte_fch) from fiscal_documents o
                  where o.tenant_id = v_doc.tenant_id and o.environment = v_doc.environment
                    and o.pto_vta = v_doc.pto_vta and o.cbte_tipo = v_doc.cbte_tipo
                    and (o.status = 'aprobado'
                         or (o.id <> v_doc.id and o.cbte_nro is not null
                             and o.status in ('pendiente', 'enviando', 'requiere_accion')))),
    -- FIS-008: el número que guarda este comprobante (intento incierto) ya
    -- quedó aprobado en otro de la serie: no es suyo, el worker pide uno nuevo
    -- en vez de adoptar el CAE ajeno (chocaba con fiscal_documents_number_uq).
    'nro_taken', v_doc.cbte_nro is not null and exists (
      select 1 from fiscal_documents o
       where o.tenant_id = v_doc.tenant_id and o.environment = v_doc.environment
         and o.pto_vta = v_doc.pto_vta and o.cbte_tipo = v_doc.cbte_tipo
         and o.cbte_nro = v_doc.cbte_nro and o.status = 'aprobado' and o.id <> v_doc.id),
    'settings', (select jsonb_build_object('max_attempts', s.max_attempts, 'auth_mode', s.auth_mode,
                                            'caea_enabled', s.caea_enabled, 'caea_pto_vta', s.caea_pto_vta,
                                            'caea_timeout_seconds', s.caea_timeout_seconds)
                   from arca_settings s where s.tenant_id = v_doc.tenant_id));
end;
$$;
revoke all on function arca_snapshot(uuid) from public, anon, authenticated;
grant execute on function arca_snapshot(uuid) to service_role;

-- acc_sync_cc_movement: definición de 20270117100000_h160_cobros.
create or replace function acc_sync_cc_movement(p_tenant uuid, p_id uuid, p_refresh boolean default false)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  m customer_account_movements%rowtype;
  cfg acc_settings%rowtype;
  v_store uuid;
  v_cust text;
  v_deu uuid;
  v_lines jsonb;
  v_amt numeric;
  v_desc text;
  n financial_credit_notes%rowtype; -- PLT-53
  t record; -- PLT-53
  v_taxes numeric := 0; -- PLT-53
begin
  select * into m from customer_account_movements where id = p_id and tenant_id = p_tenant;
  if not found then
    return;
  end if;
  select * into cfg from acc_settings where tenant_id = p_tenant;
  if acc_ar_date(m.created_at) < cfg.start_date then
    return;
  end if;
  if m.kind = 'charge' and m.sale_id is not null then
    return;
  end if;
  if m.kind not in ('payment', 'interest', 'interest_waiver', 'adjust_debit', 'adjust_credit', 'charge') then
    return;
  end if;

  if p_refresh then
    perform acc_unpost(p_tenant, 'cc_movement', m.id, 'main', 'Importe actualizado');
  end if;

  v_store := acc_shift_store(m.cash_shift_id);
  select name into v_cust from customers where id = m.customer_id;
  v_deu := acc_account_for(p_tenant, 'cobro', 'account', v_store);
  v_amt := abs(coalesce(m.delta, 0));

  if acc_entry_of(p_tenant, 'cc_movement', m.id, 'main') is null and v_amt > 0 then
    case m.kind
      when 'payment' then
        v_desc := 'Cobro de cuenta corriente' || coalesce(' recibo #' || m.receipt_no, '');
        v_lines := jsonb_build_array(
          acc_line(acc_cc_payment_account(p_tenant, m, v_store), v_amt, 'Cobro ' || coalesce(m.method, '')),
          acc_line(v_deu, -v_amt, 'Deudores'));
      when 'interest' then
        v_desc := 'Interés de cuenta corriente';
        v_lines := jsonb_build_array(acc_line(v_deu, v_amt), acc_line(acc_account_for(p_tenant, 'intereses_cc', '*', v_store), -v_amt));
      when 'interest_waiver' then
        v_desc := 'Condonación de interés';
        v_lines := jsonb_build_array(acc_line(acc_account_for(p_tenant, 'intereses_cc', '*', v_store), v_amt), acc_line(v_deu, -v_amt));
      when 'adjust_credit' then
        -- PLT-53 >>>
        -- NC financiera: el crédito es una venta que se achica (devoluciones y
        -- bonificaciones), con su IVA y sus percepciones según el desglose de
        -- la nota; contra Deudores por el total.
        if m.financial_credit_id is not null then
          select * into n from financial_credit_notes where id = m.financial_credit_id and tenant_id = p_tenant;
        end if;
        if n.id is not null then
          v_store := coalesce(n.store_id, v_store);
          v_deu := acc_account_for(p_tenant, 'cobro', 'account', v_store);
          v_desc := 'Nota de crédito por importe';
          v_lines := '[]'::jsonb;
          if cfg.vat_mode <> 'none' and jsonb_array_length(n.tax_lines) > 0 then
            perform _acc_sales_tax_setup(p_tenant);
            for t in
              select e ->> 'kind' as kind, e ->> 'tax' as tax, (e ->> 'rate')::numeric as rate,
                     round(sum((e ->> 'amount')::numeric), 2) as amt
                from jsonb_array_elements(n.tax_lines) e
               group by 1, 2, 3
               order by 1, 3 desc loop
              continue when t.amt = 0;
              if t.kind = 'iva' then
                v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'iva_df', acc_rate_text(t.rate), v_store),
                                               t.amt, 'IVA ' || acc_rate_text(t.rate) || ' %');
              elsif t.kind = 'internos' then
                v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'internos_venta', '*', v_store), t.amt, 'Impuestos internos');
              else
                v_lines := v_lines || acc_line(acc_account_for(p_tenant, 'percepcion_venta', t.tax, v_store),
                                               t.amt, 'Percepción ' || upper(t.tax));
              end if;
              v_taxes := v_taxes + t.amt;
            end loop;
          end if;
          v_lines := v_lines
            || acc_line(acc_account_for(p_tenant, 'devoluciones_ventas', '*', v_store), v_amt - v_taxes, 'Nota de crédito')
            || acc_line(v_deu, -v_amt, 'Deudores');
        -- <<< PLT-53
        elsif m.method = 'rounding' then -- PLT-53 era: if m.method = 'rounding' then
          v_desc := 'Redondeo del recibo';
          v_lines := jsonb_build_array(acc_line(acc_account_for(p_tenant, 'redondeo', '*', v_store), v_amt), acc_line(v_deu, -v_amt));
        else
          v_desc := 'Ajuste a favor del cliente';
          v_lines := jsonb_build_array(acc_line(acc_account_for(p_tenant, 'ajustes_cc', '*', v_store), v_amt), acc_line(v_deu, -v_amt));
        end if;
      else
        if m.method = 'rounding' then
          v_desc := 'Redondeo del recibo';
          v_lines := jsonb_build_array(acc_line(v_deu, v_amt), acc_line(acc_account_for(p_tenant, 'redondeo', '*', v_store), -v_amt));
        else
          v_desc := case m.kind when 'charge' then 'Cargo manual en cuenta corriente' else 'Ajuste en contra del cliente' end;
          v_lines := jsonb_build_array(acc_line(v_deu, v_amt), acc_line(acc_account_for(p_tenant, 'ajustes_cc', '*', v_store), -v_amt));
        end if;
    end case;
    perform acc_post(p_tenant, acc_ar_date(m.created_at), 'cc_movement', m.id, 'main',
                     v_desc || coalesce(' · ' || v_cust, ''), v_store, v_lines);
  end if;

  if m.voided_at is not null then
    perform acc_post_reversal(p_tenant, 'cc_movement', m.id, 'main', 'void', acc_ar_date(m.voided_at),
                              'Anulación de movimiento de cuenta corriente' || coalesce(' · ' || v_cust, ''));
  end if;
end;
$$;
revoke all on function acc_sync_cc_movement(uuid, uuid, boolean) from public, anon, authenticated;

-- libro_iva_data: definición de 20261103100000_libro_iva_digital.
create or replace function libro_iva_data(p_period date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid := libro_iva_assert();
  v_from   date;
  v_to     date;
  v_tax    jsonb;
begin
  if p_period is null then
    raise exception 'period_invalid';
  end if;
  v_from := date_trunc('month', p_period)::date;
  v_to := (v_from + interval '1 month')::date;
  if v_from < date '2000-01-01' or v_from > (now() at time zone 'America/Argentina/Buenos_Aires')::date then
    raise exception 'period_invalid';
  end if;
  v_tax := _tax_settings_eff(v_tenant);

  return jsonb_build_object(
    'period', to_char(v_from, 'YYYY-MM'),
    'today', (now() at time zone 'America/Argentina/Buenos_Aires')::date,
    'emitter', jsonb_build_object(
      'cuit', v_tax ->> 'cuit',
      'iva_condition', v_tax ->> 'iva_condition',
      'name', (select coalesce(nullif(trim(b.legal_name), ''), t.name)
                 from tenants t left join tenant_branding b on b.tenant_id = t.id
                where t.id = v_tenant)),
    'environment', (select s.environment from arca_settings s where s.tenant_id = v_tenant),
    'ventas', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', d.id, 'origin', d.origin, 'cbte_tipo', d.cbte_tipo, 'pto_vta', d.pto_vta,
               'cbte_nro', d.cbte_nro, 'cbte_fch', d.cbte_fch, 'concepto', d.concepto,
               'doc_tipo', d.doc_tipo, 'doc_nro', d.doc_nro, 'imp_total', d.imp_total,
               'emission_type', d.emission_type, 'inform_status', d.inform_status,
               'receptor_name', coalesce(d.receptor_override ->> 'name', s.fiscal_snapshot -> 'receptor' ->> 'name'),
               'sale', jsonb_build_object('number', s.number, 'total', coalesce(n.amount, s.total), -- PLT-53 era: 'sale', jsonb_build_object('number', s.number, 'total', s.total,
                                          'net_taxed', s.net_taxed, 'iva_total', s.iva_total),
               'tax_lines', case when n.id is not null then n.tax_lines else coalesce(( -- PLT-53 era: 'tax_lines', coalesce((
                 select jsonb_agg(jsonb_build_object(
                          'kind', l.kind, 'tax', l.tax, 'rate_code', l.rate_code, 'rate', l.rate,
                          'base', l.base, 'amount', l.amount, 'arca_id', l.arca_id,
                          'jurisdiction', l.jurisdiction, 'name', l.name) order by l.created_at, l.id)
                   from sale_tax_lines l where l.sale_id = s.id), '[]'::jsonb) end) -- PLT-53 era: from sale_tax_lines l where l.sale_id = s.id), '[]'::jsonb))
             order by d.cbte_fch, d.cbte_tipo, d.pto_vta, d.cbte_nro)
        from fiscal_documents d
        left join sales s on s.id = d.sale_id -- PLT-53 era: join sales s on s.id = d.sale_id
        left join financial_credit_notes n on n.id = d.financial_credit_id -- PLT-53
       where d.tenant_id = v_tenant
         and (s.id is not null or n.id is not null) -- PLT-53
         and d.environment = 'produccion'
         and d.status = 'aprobado'
         and d.cbte_fch >= v_from and d.cbte_fch < v_to), '[]'::jsonb),
    -- Comprobantes del mes que todavía no tienen CAE: bloquean la generación.
    'pending', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', d.id, 'origin', d.origin, 'cbte_tipo', d.cbte_tipo, 'pto_vta', d.pto_vta,
               'cbte_nro', d.cbte_nro, 'status', d.status, 'error_code', d.last_error_code,
               'sale_number', s.number,
               'date', coalesce(d.cbte_fch, (d.created_at at time zone 'America/Argentina/Buenos_Aires')::date))
             order by d.created_at)
        from fiscal_documents d
        left join sales s on s.id = d.sale_id -- PLT-53 era: join sales s on s.id = d.sale_id
        left join financial_credit_notes n on n.id = d.financial_credit_id -- PLT-53
       where d.tenant_id = v_tenant
         and (s.id is not null or n.id is not null) -- PLT-53
         and d.environment = 'produccion'
         and d.status in ('pendiente', 'enviando', 'requiere_accion', 'rechazado')
         and coalesce(d.cbte_fch, (d.created_at at time zone 'America/Argentina/Buenos_Aires')::date) >= v_from
         and coalesce(d.cbte_fch, (d.created_at at time zone 'America/Argentina/Buenos_Aires')::date) < v_to), '[]'::jsonb),
    'homologacion_count', (
      select count(*) from fiscal_documents d
       where d.tenant_id = v_tenant and d.environment = 'homologacion' and d.status = 'aprobado'
         and d.cbte_fch >= v_from and d.cbte_fch < v_to),
    'compras', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', i.id, 'kind', i.kind, 'letter', i.letter, 'point_of_sale', i.point_of_sale,
               'number', i.number, 'issue_date', i.issue_date, 'currency', i.currency,
               'fx_rate', i.fx_rate, 'vat_lines', i.vat_lines, 'exempt_amount', i.exempt_amount,
               'non_taxed_amount', i.non_taxed_amount, 'other_taxes', i.other_taxes, 'total', i.total,
               'supplier', jsonb_build_object('id', sp.id, 'name', sp.name, 'cuit', sp.cuit,
                                              'iva_condition', sp.iva_condition,
                                              'foreign_tax_id', sp.foreign_tax_id))
             order by i.issue_date, sp.name, i.point_of_sale, i.number)
        from supplier_invoices i
        join suppliers sp on sp.id = i.supplier_id
       where i.tenant_id = v_tenant
         and i.status = 'posted'
         and i.issue_date >= v_from and i.issue_date < v_to), '[]'::jsonb));
end;
$$;
revoke all on function libro_iva_data(date) from public, anon;
grant execute on function libro_iva_data(date) to authenticated;

-- -----------------------------------------------------------------------------
-- G) Coherencia con devoluciones y anulación (revisión PLT-53)
-- -----------------------------------------------------------------------------
-- Una venta con NC financiera no se anula: la anulación revierte el cargo
-- entero, liberaría el crédito de la nota como saldo a favor y la NC de
-- anulación sólo acredita lo que queda. Se corrige con una devolución o con
-- otra NC.
create or replace function trg_sales_block_void_with_credit_notes()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status = 'voided' and old.status is distinct from 'voided'
     and exists (select 1 from financial_credit_notes n where n.sale_id = new.id and n.tenant_id = new.tenant_id) then
    raise exception 'sale_has_credit_notes'
      using detail = 'La venta tiene notas de crédito por importe: hacé una devolución o una nota de crédito por el resto.';
  end if;
  return new;
end;
$$;
revoke all on function trg_sales_block_void_with_credit_notes() from public, anon, authenticated;
drop trigger if exists sales_block_void_with_credit_notes on sales;
create trigger sales_block_void_with_credit_notes before update of status on sales
  for each row when (new.status = 'voided' and old.status is distinct from 'voided')
  execute function trg_sales_block_void_with_credit_notes();

-- Una devolución bloquea la venta (serializa con las notas) y, si la venta
-- tiene NC financieras, no puede acreditar más que lo que queda de la factura
-- (total - devoluciones - notas). Sin notas, el comportamiento no cambia.
create or replace function trg_sale_returns_credit_cap()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_total numeric;
  v_used  numeric;
begin
  select s.total into v_total from sales s where s.id = new.sale_id for update;
  if coalesce(new.total, 0) <= 0
     or not exists (select 1 from financial_credit_notes n where n.sale_id = new.sale_id and n.tenant_id = new.tenant_id) then
    return new;
  end if;
  v_used := coalesce((select sum(r.total) from sale_returns r where r.sale_id = new.sale_id and r.id <> new.id), 0)
          + coalesce((select sum(n.amount) from financial_credit_notes n where n.sale_id = new.sale_id and n.tenant_id = new.tenant_id), 0);
  if round(v_used + new.total, 2) > round(v_total, 2) then
    raise exception 'return_exceeds_credit_balance'
      using detail = 'left:' || greatest(round(v_total - v_used, 2), 0)::text;
  end if;
  return new;
end;
$$;
revoke all on function trg_sale_returns_credit_cap() from public, anon, authenticated;
drop trigger if exists sale_returns_credit_cap on sale_returns;
create trigger sale_returns_credit_cap before insert or update of total on sale_returns
  for each row execute function trg_sale_returns_credit_cap();
