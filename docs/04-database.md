# Database — NinjaSoft POS

> Modelo de datos multi-tenant sobre Postgres (Supabase). Este documento es la referencia técnica de todas las tablas, relaciones, índices y policies.

---

## 1. Principios de diseño

Resumen (ver `docs/01-mvp.md` § 3):

1. **`tenant_id` obligatorio** en toda tabla operativa, con FK a `tenants(id)` y RLS activa.
2. **UUID v4** en todas las primary keys (`gen_random_uuid()`).
3. **Timestamps universales:** `created_at`, `updated_at`, `created_by`, `updated_by`.
4. **Baja lógica** con `deleted_at`.
5. **Auditoría automática** con triggers en tablas críticas.
6. **Toda FK con índice que la cubra** (SEC-19). Cada FK nueva lleva en la misma migración un índice cuyas columnas iniciales sean las de la FK: `create index if not exists <tabla>_<cols>_fk_idx on public.<tabla> (<cols>);` (o un índice compuesto / PK / unique que ya empiece por esas columnas; como en el advisor, un parcial también cuenta, aunque para FKs con `on delete cascade` conviene uno completo). Sin él, cada `delete`/`update` de la tabla referenciada recorre la tabla hija entera. `tests/integration/sec19-fk-indexes.test.ts` (job `rls`) falla si alguna FK de `public` queda sin índice fuera de su allowlist; `scripts/security/fk-index-migration.mjs` genera la migración desde el advisor `unindexed_foreign_keys`.

---

## 2. Función `current_tenant_id()`

Función fundamental que extrae el tenant del JWT del usuario. Toda RLS la usa.

```sql
create or replace function current_tenant_id()
returns uuid
language sql stable
as $$
  select coalesce(
    (auth.jwt() -> 'app_metadata' ->> 'current_tenant_id')::uuid,
    null
  )
$$;
```

El `tenant_id` activo se guarda en `app_metadata.current_tenant_id` después de elegir tenant. Esta decisión está registrada en ADR-009.

---

## 3. Triggers globales

### 3.1. `set_updated_at`

```sql
create or replace function set_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end;
$$;
```

Aplicar a toda tabla mutable.

### 3.2. `write_audit_log`

Trigger genérico que registra cambios en `audit_logs`:

```sql
create or replace function write_audit_log()
returns trigger language plpgsql as $$
begin
  insert into audit_logs (
    tenant_id, actor_user_id, entity_type, entity_id, action,
    before_data, after_data
  )
  values (
    coalesce(new.tenant_id, old.tenant_id),
    (auth.jwt() ->> 'sub')::uuid,
    tg_table_name,
    coalesce(new.id, old.id),
    tg_op,
    case when tg_op in ('UPDATE','DELETE') then to_jsonb(old) else null end,
    case when tg_op in ('INSERT','UPDATE') then to_jsonb(new) else null end
  );
  return coalesce(new, old);
end;
$$;
```

Aplicar a tablas críticas: `sales`, `payments`, `cash_shifts`, `subscriptions`, `tenant_users`, `tenant_feature_flags`, `users`.

---

## 4. Tablas del MVP

### 4.1. Globales del SaaS (sin `tenant_id`)

#### `tenants`

```sql
create table tenants (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  slug         text not null unique,
  cuit         text,
  industry     text check (industry in ('kiosco','textil','retail','restaurante','pyme','otro')),
  country      text not null default 'AR',
  status       text not null default 'trial' check (status in ('trial','active','past_due','suspended','cancelled')),
  trial_ends_at timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz
);

create index tenants_status_idx on tenants(status);
create index tenants_slug_idx on tenants(slug);
```

#### `plans`

```sql
create table plans (
  id           uuid primary key default gen_random_uuid(),
  key          text not null unique check (key in ('start','pro','business','enterprise')),
  name         text not null,
  description  text,
  monthly_price_ars numeric(12,2) not null,
  yearly_price_ars  numeric(12,2),
  limits       jsonb not null default '{}'::jsonb,
  is_active    boolean not null default true,
  created_at   timestamptz default now()
);
```

`limits` ejemplo:
```json
{ "stores": 3, "users": 10, "sales_per_month": 50000 }
```

#### `feature_flags`

```sql
create table feature_flags (
  id              uuid primary key default gen_random_uuid(),
  key             text not null unique,
  description     text,
  default_enabled boolean not null default false,
  created_at      timestamptz default now()
);
```

Ejemplos de keys: `afip_enabled`, `multi_store`, `promotions_v2`, `barcode_scanner`, `csv_import`.

#### `system_settings`

```sql
create table system_settings (
  key   text primary key,
  value jsonb not null,
  updated_at timestamptz default now()
);
```

#### `users`

Manejada por Supabase Auth en `auth.users`. Tabla espejo en `public.users` para datos públicos:

```sql
create table public.users (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text not null unique,
  full_name   text,
  avatar_url  text,
  locale      text default 'es-AR',
  is_internal boolean not null default false,  -- staff NinjaSoft
  created_at  timestamptz default now(),
  updated_at  timestamptz default now()
);
```

#### `audit_logs`

```sql
create table audit_logs (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid,
  actor_user_id  uuid,
  entity_type    text not null,
  entity_id      uuid,
  action         text not null,  -- INSERT, UPDATE, DELETE, custom (sale_voided, plan_changed...)
  before_data    jsonb,
  after_data     jsonb,
  reason         text,
  ip_address     inet,
  user_agent     text,
  created_at     timestamptz not null default now()
);

create index audit_logs_tenant_idx on audit_logs(tenant_id, created_at desc);
create index audit_logs_entity_idx on audit_logs(entity_type, entity_id);
create index audit_logs_actor_idx on audit_logs(actor_user_id, created_at desc);
```

`audit_logs` es **append-only**: no se permite UPDATE ni DELETE (excepto para retención programada).

### 4.2. Relaciones tenant ↔ usuarios

#### `tenant_users`

```sql
create table tenant_users (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  role       text not null check (role in ('owner','manager','cashier','viewer')),
  status     text not null default 'active' check (status in ('active','suspended','invited')),
  invited_at timestamptz,
  joined_at  timestamptz,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  unique(tenant_id, user_id)
);

create index tenant_users_user_idx on tenant_users(user_id);
create index tenant_users_tenant_idx on tenant_users(tenant_id);
```

#### `subscriptions`

```sql
create table subscriptions (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id) on delete cascade unique,
  plan_id        uuid not null references plans(id),
  status         text not null check (status in ('trial','active','past_due','suspended','cancelled')),
  billing_cycle  text not null default 'monthly' check (billing_cycle in ('monthly','yearly')),
  current_period_start timestamptz,
  current_period_end   timestamptz,
  cancel_at_period_end boolean default false,
  created_at     timestamptz default now(),
  updated_at     timestamptz default now()
);
```

#### `tenant_feature_flags`

```sql
create table tenant_feature_flags (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id) on delete cascade,
  feature_flag_id uuid not null references feature_flags(id) on delete cascade,
  enabled         boolean not null,
  configured_by   uuid references users(id),
  configured_at   timestamptz default now(),
  unique(tenant_id, feature_flag_id)
);
```

### 4.3. Operativas del tenant

#### `stores` (sucursales)

```sql
create table stores (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  name       text not null,
  address    text,
  phone      text,
  is_default boolean default false,
  is_active  boolean default true,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  deleted_at timestamptz
);
```

#### `cash_registers` (cajas)

```sql
create table cash_registers (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  store_id   uuid not null references stores(id),
  name       text not null,
  is_active  boolean default true,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
```

#### Extensión F17 · H89-H91 (ADR-045): sucursales, cajas y personal por sucursal

Migraciones `20261013100000_sucursales_cajas`, `20261013110000_personal_por_sucursal` y `20261013120000_venta_sucursal_del_turno`.

- `stores` suma `code` (único vivo por negocio, en mayúsculas), `short_name`, `color` (`#rrggbb`), `email`, `city`, `province`, `postal_code`, `timezone`, `afip_pos_number` (PV ARCA, 1 a 99998), `opening_hours` (jsonb `{ mon: [{from, to}], ... }`), `notes`, `sort`, `archived_reason`. Estados: activa, pausada (`is_active = false`) y archivada (`deleted_at`). Una sola principal viva por negocio (índice parcial; cambiar con `set_default_store`).
- `cash_registers` suma `code` (único vivo por sucursal), `kind` (`fixed`, `mobile`, `self_service`), `device_notes`, `printer_notes`, `afip_pos_number`, `sort`, `deleted_at`, `archived_reason`.
- `cash_shifts.store_id` (not null): desnormalizado de la caja por trigger; es histórico (mover la caja no lo cambia).
- Triggers `stores_enforce_rules` y `cash_registers_enforce_rules`: feature y límite del plan al crear o restaurar (`multi_sucursal` + `max_stores`; `multi_caja` + `max_registers_per_store`), y reglas de archivo y pausa (principal, turno abierto, última sucursal activa, última caja).
- `staff_branch_assignments(store_id, user_id | cashier_profile_id, kind home|cover|extra, role, valid_from, valid_until, reason, transfer_id, superseded_by, prev_valid_until, deleted_at, cancel_reason)`: personal por sucursal con vigencias. Escritura sólo por `staff_branch_schedule` y `staff_branch_cancel`.
- Helpers: `branch_today()`, `staff_allowed_store_ids(...)`, `user_allowed_store_ids()`, `user_can_access_store(store)`, `user_store_role(store)`, `tenant_limit_for(tenant, key)`, `resolve_sale_shift(shift, strict)`.
- RLS: lectura de `stores` y `cash_registers` para miembros, escritura owner/manager, sin DELETE. Policies RESTRICTIVE de lectura por sucursal en `sales`, `cash_shifts`, `cash_movements` y `cash_z_closures`.

#### `categories`

```sql
create table categories (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  parent_id   uuid references categories(id),
  name        text not null,
  sort_order  int default 0,
  is_active   boolean default true,
  created_at  timestamptz default now(),
  updated_at  timestamptz default now(),
  deleted_at  timestamptz
);
```

#### `products`

```sql
create table products (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  category_id     uuid references categories(id),
  sku             text,
  barcode         text,
  name            text not null,
  description     text,
  price           numeric(12,2) not null check (price >= 0),
  cost            numeric(12,2),
  stock           numeric(12,3) not null default 0,
  stock_min       numeric(12,3) default 0,
  unit            text default 'un',  -- un, kg, lt, etc.
  image_url       text,
  is_active       boolean default true,
  metadata        jsonb default '{}'::jsonb,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now(),
  created_by      uuid references users(id),
  updated_by      uuid references users(id),
  deleted_at      timestamptz
);

create unique index products_tenant_sku_idx on products(tenant_id, sku) where sku is not null and deleted_at is null;
create unique index products_tenant_barcode_idx on products(tenant_id, barcode) where barcode is not null and deleted_at is null;
create index products_tenant_name_idx on products(tenant_id, name);
create index products_category_idx on products(category_id);
```

#### `stock_movements`

```sql
create table stock_movements (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  product_id  uuid not null references products(id),
  store_id    uuid references stores(id),
  delta       numeric(12,3) not null,  -- positivo = ingreso, negativo = egreso
  reason      text not null check (reason in ('purchase','sale','sale_void','adjustment','transfer','loss','return')),
  reference_id uuid,                   -- id de la venta, ajuste, etc.
  notes       text,
  created_at  timestamptz default now(),
  created_by  uuid references users(id)
);

create index stock_movements_product_idx on stock_movements(product_id, created_at desc);
create index stock_movements_tenant_idx on stock_movements(tenant_id, created_at desc);
```

#### `customers`

```sql
create table customers (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  name            text not null,
  document_type   text check (document_type in ('cuit','dni','cuil','passport','other')),
  document_number text,
  iva_condition   text check (iva_condition in ('consumidor_final','responsable_inscripto','monotributo','exento','no_responsable')),
  email           text,
  phone           text,
  address         text,
  notes           text,
  is_active       boolean default true,
  metadata        jsonb default '{}'::jsonb,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now(),
  deleted_at      timestamptz
);

create index customers_tenant_doc_idx on customers(tenant_id, document_number);
create index customers_tenant_name_idx on customers(tenant_id, name);
```

#### `cash_shifts` (turnos de caja)

```sql
create table cash_shifts (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants(id),
  cash_register_id    uuid not null references cash_registers(id),
  opened_by           uuid not null references users(id),
  closed_by           uuid references users(id),
  opened_at           timestamptz not null default now(),
  closed_at           timestamptz,
  opening_amount      numeric(12,2) not null,
  expected_amount     numeric(12,2),
  closing_amount      numeric(12,2),
  difference          numeric(12,2) generated always as (closing_amount - expected_amount) stored,
  status              text not null default 'open' check (status in ('open','closed')),
  notes               text,
  created_at          timestamptz default now(),
  updated_at          timestamptz default now()
);

create index cash_shifts_tenant_idx on cash_shifts(tenant_id, opened_at desc);
create index cash_shifts_register_idx on cash_shifts(cash_register_id, status);
```

#### `cash_movements`

```sql
create table cash_movements (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  cash_shift_id   uuid not null references cash_shifts(id),
  type            text not null check (type in ('income','expense','sale','sale_void')),
  amount          numeric(12,2) not null,
  payment_method  text,
  reason          text,
  reference_id    uuid,           -- id de venta cuando aplica
  created_at      timestamptz default now(),
  created_by      uuid references users(id)
);

create index cash_movements_shift_idx on cash_movements(cash_shift_id, created_at);
```

#### `sales`

```sql
create table sales (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants(id),
  store_id          uuid not null references stores(id),
  cash_shift_id     uuid references cash_shifts(id),
  customer_id       uuid references customers(id),
  number            bigint not null,   -- número correlativo por tenant
  status            text not null default 'completed' check (status in ('completed','voided','suspended')),
  subtotal          numeric(12,2) not null,
  discount_total    numeric(12,2) not null default 0,
  tax_total         numeric(12,2) not null default 0,
  total             numeric(12,2) not null,
  notes             text,
  voided_at         timestamptz,
  voided_by         uuid references users(id),
  void_reason       text,
  created_at        timestamptz default now(),
  updated_at        timestamptz default now(),
  created_by        uuid references users(id),
  unique(tenant_id, number)
);

create index sales_tenant_created_idx on sales(tenant_id, created_at desc);
create index sales_shift_idx on sales(cash_shift_id);
create index sales_customer_idx on sales(customer_id);
create index sales_status_idx on sales(tenant_id, status);
```

#### `sale_items`

```sql
create table sale_items (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  sale_id       uuid not null references sales(id) on delete cascade,
  product_id    uuid not null references products(id),
  product_name  text not null,     -- snapshot
  sku           text,              -- snapshot
  quantity      numeric(12,3) not null,
  unit_price    numeric(12,2) not null,
  discount      numeric(12,2) not null default 0,
  subtotal      numeric(12,2) not null,
  created_at    timestamptz default now()
);

create index sale_items_sale_idx on sale_items(sale_id);
create index sale_items_product_idx on sale_items(product_id);
```

#### `payments`

```sql
create table payments (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  sale_id       uuid not null references sales(id) on delete cascade,
  method        text not null check (method in ('cash','debit','credit','transfer','qr','other')),
  amount        numeric(12,2) not null,
  reference     text,              -- número de cupón, qr, etc.
  metadata      jsonb default '{}'::jsonb,
  created_at    timestamptz default now()
);

create index payments_sale_idx on payments(sale_id);
create index payments_tenant_method_idx on payments(tenant_id, method, created_at desc);
```

Columnas agregadas después (ver migraciones): `card_voucher jsonb` (datos del cupón de tarjeta: `lote`, `cupon`, `autorizacion`, `marca`, `ultimos4`, `comercio`, `cuotas`, `adquirente`, opcionales salvo lo que exijan las reglas del cupón de `pos_settings.card_voucher_rules`, validadas por el trigger `payments_card_voucher`, ADR-054) y `reconciled_at timestamptz` / `reconciled_by uuid` (conciliación de tarjetas, ADR-044). Las dos de conciliación sólo cambian por la RPC `set_payments_reconciled` (trigger `payments_reconcile_guard` rechaza el UPDATE directo).

La numeración del cupón (`lote`, `cupon`, `autorizacion`, `ultimos4`, `comercio`, `cuotas`) se corrige sólo por la RPC `update_payment_voucher` (dueño o encargado cualquiera; cajero los de sus turnos y pendientes), que deja el historial en `payment_voucher_edits` (`payment_id`, `edited_by` / `edited_by_name`, `edited_at`, `changed_keys`, `before_data`, `after_data`, `was_reconciled`, `as_supervisor`, `reason`; lectura por tenant con `internal_scope()`, sin escritura por PostgREST) y en `audit_logs` (`payment_voucher_updated`). Migración `20261018200000_edicion_cupon_tarjeta`, ADR-044 (adenda).

---

## 5. Diagrama ER simplificado

```mermaid
erDiagram
  TENANTS ||--o{ TENANT_USERS : has
  USERS ||--o{ TENANT_USERS : in
  TENANTS ||--|| SUBSCRIPTIONS : has
  PLANS ||--o{ SUBSCRIPTIONS : assigned
  TENANTS ||--o{ TENANT_FEATURE_FLAGS : configures
  FEATURE_FLAGS ||--o{ TENANT_FEATURE_FLAGS : applied

  TENANTS ||--o{ STORES : owns
  STORES ||--o{ CASH_REGISTERS : has
  CASH_REGISTERS ||--o{ CASH_SHIFTS : runs
  CASH_SHIFTS ||--o{ CASH_MOVEMENTS : records

  TENANTS ||--o{ CATEGORIES : organizes
  TENANTS ||--o{ PRODUCTS : stocks
  CATEGORIES ||--o{ PRODUCTS : groups
  PRODUCTS ||--o{ STOCK_MOVEMENTS : tracks

  TENANTS ||--o{ CUSTOMERS : registers
  TENANTS ||--o{ SALES : closes
  CUSTOMERS ||--o{ SALES : pays
  STORES ||--o{ SALES : at
  CASH_SHIFTS ||--o{ SALES : in
  SALES ||--o{ SALE_ITEMS : contains
  SALES ||--o{ PAYMENTS : settled_by
  PRODUCTS ||--o{ SALE_ITEMS : sold_as
```

---

## 6. Reglas de RLS

Patrón estándar aplicado a toda tabla con `tenant_id`:

```sql
alter table <t> enable row level security;

create policy "<t>_select" on <t> for select
  using (tenant_id = current_tenant_id());

create policy "<t>_insert" on <t> for insert
  with check (tenant_id = current_tenant_id());

create policy "<t>_update" on <t> for update
  using (tenant_id = current_tenant_id())
  with check (tenant_id = current_tenant_id());
```

Tablas globales (sin `tenant_id`):

- `tenants`, `plans`, `feature_flags`, `system_settings`: solo lectura para usuarios autenticados, escritura solo via `service_role` (panel interno).
- `users`: cada usuario solo ve y edita su propia fila.
- `audit_logs`: cada tenant ve solo sus logs; INSERT permitido a `service_role` y triggers; UPDATE/DELETE bloqueados.

Documentación detallada por tabla en `supabase/policies/<tabla>.md`.

---

### 6.1 Grants del Data API (ADR-184)

Desde SEC-07 los privilegios de `anon`, `authenticated` y `service_role` son **explícitos** (sin `auto_expose_new_tables`). Toda tabla o vista nueva lleva en su migración:

- `grant select, insert, update, delete on table public.<t> to authenticated;` (o lo que necesite; RLS decide las filas).
- A `anon`, como mucho `select` y sólo si un flujo público la lee directo. **anon nunca escribe por el Data API**: lo público va por RPC o Edge.
- Sin policies → sin grants (sólo RPC/service_role).
- Funciones nuevas: `revoke execute on function … from public, anon;` y `grant execute … to authenticated;` explícitos. El EXECUTE de PUBLIC es un default global de Postgres que no se puede quitar por esquema (SEC-09): sin el revoke, anon la puede ejecutar.

`grants.expected.json` se actualiza en el mismo PR y `tests/integration/grants-parity.test.ts` (estricto en CI) falla si la base no coincide.

## 7. Datos snapshot en `sale_items`

Las columnas `product_name` y `sku` se copian al crear el item porque el producto puede cambiar después. La venta debe ser **inmutable en su contenido** una vez completada.

---

## 8. Numeración correlativa de ventas

`sales.number` es un correlativo por tenant. Se genera en la Edge Function `create_sale` con `select coalesce(max(number), 0) + 1 from sales where tenant_id = X for update;` dentro de la transacción.

Cuando entre AFIP (Fase 3), se sumará `point_of_sale` y `voucher_number` AFIP.

---

## 8.1 Extensión F12 — servicios y agenda

Cuando entre F12 (comercios simples y servicios), se agregará un bloque de tablas operativas multi-tenant:

- [ ] `service_items`: servicios vendibles sin stock obligatorio, con duración, precio, categoría y comisión default.
- [ ] `appointment_resources`: profesionales, sillas, cabinas o recursos reservables.
- [ ] `appointments`: turno, cliente, profesional/recurso, estado, seña, no-show y notas.
- [ ] `appointment_services`: servicios asociados al turno.
- [ ] `service_sessions`: packs/sesiones vendidas y saldo consumible.
- [ ] `staff_commissions`: comisión calculada por venta/servicio/producto/profesional.
- [ ] `tips`: propinas por venta/profesional/medio de pago.
- [ ] `item_modifiers`: modificadores simples para catálogo chico (tamaño, sabor, topping, extra).

Reglas:

- [ ] Todas las tablas operativas llevan `tenant_id` y RLS estándar.
- [ ] Servicios pueden venderse en `sale_items` como snapshot igual que productos.
- [ ] El stock es opcional para servicios; si un servicio consume insumos, se modela como extensión posterior de inventario/recetas.
- [ ] Cambios de turno, comisión, profesional asignado y packs quedan auditados.

---

## 8.2 Extensión F13 — gastronomía

Cuando entre F13 (gastronomía PRO), se agregará un bloque de tablas operativas multi-tenant para mesas, comandas y cocina:

- [ ] `dining_areas`: salones/sectores (principal, terraza, barra, patio).
- [ ] `dining_tables`: mesas con capacidad, posición, estado y sector.
- [ ] `restaurant_orders`: pedido gastronómico por mesa/mostrador/delivery/takeaway.
- [ ] `restaurant_order_items`: ítems con curso, estación, estado de cocina y snapshot.
- [ ] `order_modifiers`: modificadores gastronómicos por ítem.
- [ ] `kitchen_stations`: cocina, barra, cafetería, heladería, parrilla, postres, despacho.
- [ ] `kitchen_tickets`: comandas enviadas a impresión/KDS.
- [ ] `kitchen_ticket_items`: detalle ruteado por estación.
- [ ] `table_transfers`: movimientos/uniones/transferencias de mesa.
- [ ] `delivery_orders`: datos de canal, dirección, cadete, estado y horario prometido.
- [ ] `recipes` y `recipe_items`: receta/escandallo e insumos.
- [ ] `production_batches`: producción previa y merma básica.

Reglas:

- [ ] Todas las tablas operativas llevan `tenant_id` y RLS estándar.
- [ ] Una venta puede nacer desde `restaurant_orders` y terminar en `sales` al cobrar.
- [ ] Las comandas son append-only: una anulación o cambio posterior genera ticket de corrección, no borra historia.
- [ ] El ruteo a estación debe ser idempotente para evitar doble impresión o doble aparición en KDS.
- [ ] Mover/unir/dividir mesas queda auditado.
- [ ] Si se activa receta/escandallo, el descuento de insumos debe ser idempotente y reversible por anulación.

---

## 8.3 Extensión F7/H12-H13b — planes custom y notificaciones

Cuando se complete la consola internal de suscripciones y notificaciones, se agregará un bloque multi-tenant para monetización flexible:

- [ ] `tenant_plan_overrides`: plan específico por cliente con límites, módulos, soporte, precio, moneda, ciclo y vigencia.
- [ ] `subscription_price_changes`: aumentos/cambios programados con antes/después, fecha efectiva, aviso, aceptación y estado.
- [ ] `billing_events`: pagos, deuda, vencimientos, recibos internos y eventos de cobranza.
- [ ] `account_notifications`: notificaciones in-app por tenant.
- [ ] `account_notification_recipients`: destinatarios por usuario/rol/sucursal y estado de lectura/acción.
- [ ] `notification_delivery_logs`: trazabilidad de email/WhatsApp/push/webhook cuando aplique.

Reglas:

- [ ] Todo plan custom referencia un plan base global.
- [ ] Los overrides son por tenant y nunca modifican el plan base.
- [ ] Aumentos de cuota/precio guardan valor anterior, valor nuevo, fecha efectiva, motivo y actor.
- [ ] Notificaciones críticas se insertan en la misma transacción lógica que el evento que las dispara.
- [ ] RLS: cada tenant ve solo sus notificaciones; internal ve todo con auditoría.
- [ ] Delivery externo de notificaciones se registra, pero el in-app inbox es la fuente mínima garantizada.

---

## 8.4 Extensión F14 — motor comercial enterprise

Cuando entre F14, se agregará un bloque de configuración comercial versionada y auditada:

- [ ] `tenant_entitlements`: permisos efectivos por tenant/modulo/recurso.
- [ ] `tenant_usage_counters`: uso mensual o por periodo para cuotas medibles.
- [ ] `usage_events`: eventos crudos para reconstruir consumo.
- [ ] `plan_addons`: catalogo global de add-ons.
- [ ] `tenant_addons`: add-ons contratados por tenant con vigencia.
- [ ] `pricing_rules`: reglas comerciales de precio/descuento/recargo.
- [ ] `surcharge_rules`: variantes por medio, cuotas, canal, sucursal y vigencia.
- [ ] `commercial_rule_versions`: versiones publicadas/draft/archivadas.
- [ ] `commercial_change_requests`: solicitudes maker-checker con aprobacion.
- [ ] `config_templates`: plantillas por rubro/plan.
- [ ] `config_snapshots`: snapshots para diff y rollback.
- [ ] `billing_ledger`: cargos, creditos, pagos, deuda y vencimientos de NinjaSoft.
- [ ] `supplier_accounts`: proveedores y condiciones.
- [ ] `purchase_orders`: ordenes de compra.
- [ ] `purchase_order_items`: detalle y recepcion parcial.
- [ ] `inventory_lots`: lotes y vencimientos.
- [ ] `inventory_serial_numbers`: numeros de serie y garantia.
- [ ] `stock_counts`: conteos fisicos/ciclicos.
- [ ] `offline_operation_queue`: operaciones generadas offline con `client_operation_id`.
- [ ] `api_clients`: credenciales/scopes de API por tenant.
- [ ] `webhook_subscriptions`: endpoints externos por evento.
- [ ] `webhook_delivery_logs`: entregas, reintentos y errores.

Reglas:

- [ ] Configuracion sensible debe tener version, actor, motivo y estado.
- [ ] Cambios publicados son append-only; rollback crea una nueva version.
- [ ] `tenant_usage_counters` se puede recalcular desde `usage_events`.
- [ ] Offline usa idempotencia por tenant + `client_operation_id`.
- [ ] API/webhooks tienen scopes, rate limit y audit log.

---

## 8.5 Extensión F15 — escuela y onboarding guiado

Cuando entre F15, se agregará un bloque para cursos, tours, sugerencias y certificaciones:

- [ ] `learning_courses`: cursos.
- [ ] `learning_modules`: modulos dentro de cursos.
- [ ] `learning_lessons`: lecciones.
- [ ] `learning_steps`: pasos, recursos y checks.
- [ ] `learning_assessments`: evaluaciones.
- [ ] `learning_progress`: progreso por usuario/tenant.
- [ ] `learning_certifications`: certificaciones disponibles.
- [ ] `user_certifications`: certificaciones obtenidas.
- [ ] `guided_tours`: recorridos guiados.
- [ ] `guided_tour_versions`: version draft/publicada.
- [ ] `guided_tour_steps`: pasos anclados a UI.
- [ ] `onboarding_checklists`: checklist por rubro/plan.
- [ ] `onboarding_tasks`: tareas generadas por tenant.
- [ ] `onboarding_suggestions`: sugerencias/nudges configurables.
- [ ] `suggestion_events`: vistas, clicks, pospuestos, completados.
- [ ] `knowledge_articles`: base de conocimiento contextual.
- [ ] `practice_sandboxes`: laboratorios demo por tenant.

Reglas:

- [ ] El contenido se segmenta por plan, rubro, rol, pais, feature flag y version de producto.
- [ ] Los tours publicados son inmutables; editar crea nueva version.
- [ ] Progreso y certificaciones son por usuario y tenant.
- [ ] Sugerencias respetan cooldown y maximo por sesion/dia.
- [ ] El laboratorio nunca emite AFIP real ni altera stock/caja productivos.

---

## 8.6 Extensión F16 — comercio unificado tipo Napse/TOTVS

Cuando entre F16, se agregará un bloque para OMS, pagos orquestados, fiscal hub, promociones/fidelización enterprise, integraciones y riesgo:

- [ ] `commerce_orders`: orden omnicanal con canal, origen, estado, cliente, totales y referencias externas.
- [ ] `commerce_order_items`: ítems de orden con snapshot, canal, fulfillment y estado.
- [ ] `commerce_reservations`: reservas de stock por canal/sucursal/depósito con expiración.
- [ ] `fulfillment_tasks`: picking, packing, entrega, retiro y tareas de preparación.
- [ ] `fulfillment_shipments`: envíos, retiro en tienda, ship-from-store y tracking.
- [ ] `cross_channel_returns`: devoluciones/cambios entre canales con trazabilidad fiscal/stock/pago.
- [ ] `payment_transactions`: estado único de pagos presenciales, QR, link, e-commerce y marketplace.
- [ ] `payment_reconciliations`: conciliaciones por lote, cupón, autorización, terminal, adquirente y liquidación.
- [ ] `payment_terminal_health`: salud de terminales, caídas, latencia y último heartbeat.
- [ ] `fiscal_documents`: comprobantes fiscales/no fiscales por país/canal/venta/orden.
- [ ] `fiscal_document_files`: XML/PDF/adjuntos con almacenamiento seguro y retención.
- [ ] `promo_campaigns`: campañas omnicanal con presupuesto, vigencia, simulación y estado.
- [ ] `loyalty_accounts`: cuenta de fidelización por cliente.
- [ ] `loyalty_movements`: puntos, cashback, beneficios, vencimientos y canjes.
- [ ] `gift_cards`: gift cards/vales con saldo, vencimiento y riesgo.
- [ ] `customer_wallets`: monedero electrónico/saldo a favor enterprise.
- [ ] `integration_connectors`: conectores por canal/app/ERP/marketplace.
- [ ] `integration_jobs`: jobs de sync con estado, intento, payload hash e idempotencia.
- [ ] `integration_dead_letters`: errores no resueltos con replay manual auditado.
- [ ] `risk_rules`: reglas de riesgo/fraude por tenant/canal.
- [ ] `risk_events`: eventos sospechosos, score, resolución y auditoría.

Reglas:

- [ ] Toda entidad cross-channel lleva `tenant_id`, `source_channel`, `external_reference` e `idempotency_key` cuando aplique.
- [ ] Los conectores nunca escriben directo en tablas críticas sin pasar por comandos idempotentes.
- [ ] Pagos y fiscal tienen estados propios, no se infieren solo desde `sales.status`.
- [ ] Devoluciones cross-channel vinculan orden/venta original, pago, documento fiscal y movimiento de stock.
- [ ] Dead-letter y replay son operaciones auditadas y visibles para soporte.
- [ ] Riesgo/fraude nunca bloquea silenciosamente: debe explicar regla, score y acción requerida.

## 8.7 Extensión F17: stock por sucursal y traslados (ADR-046)

Migraciones `20261013200000` (features), `20261013200100` (stock por sucursal) y `20261013200200` (traslados).

- [x] `product_stock(tenant_id, store_id, product_id, variant_id, qty, min_qty, max_qty, location)`: stock en mano por sucursal, único por `(store_id, product_id, variant_id)` con `nulls not distinct`. Sólo lectura por RLS; el saldo cambia por triggers sobre `stock_movements` y la configuración por RPC (`set_store_stock_settings`).
- [x] `stock_movements.store_id` se completa en `BEFORE INSERT` (venta referenciada o sucursal principal) y `AFTER INSERT/DELETE` aplica el delta a `product_stock`. Motivos nuevos: `production`, `count`, `transfer_out`, `transfer_in`, `transfer_return`.
- [x] Invariante al commit (triggers de restricción diferidos): `products.stock` = Σ `product_stock.qty` (variante null) y `product_variants.stock` = Σ por variante. Una diferencia (edición directa, alta con stock inicial, import) entra como movimiento `adjustment` en la sucursal principal. Diagnóstico: `product_stock_mismatches(tenant)` (service_role).
- [x] `stock_transfers` (remito correlativo `number` por tenant, estados `draft → pending_approval → scheduled → in_transit → partially_received → received / cancelled`), `stock_transfer_items` (pedido, enviado, recibido, motivo de diferencia), `stock_transfer_events` (timeline) y `stock_transfer_settings` (aprobación por unidades o valor, permisos de cajero, sobrantes, motivo obligatorio, bloqueo sin stock). Sólo lectura por RLS (la configuración la escriben owner/manager); todo cambio por RPC `transfer_*` SECURITY DEFINER con `audit_logs`.
- [x] Lecturas: `stock_by_store(product_ids)` (saldo, mínimos y en camino) y `stock_low_by_store(limit)` (faltantes por sucursal con el saldo de todas, para sugerir traslados).
- [ ] RLS por sucursal (`user_can_access_store`) cuando exista H91.

## 8.8 Extensión F8: cobros en espera (ADR-048)

Migración `20261014100000_cobros_en_espera`.

- [x] `pending_charges`: venta estacionada esperando el pago de un QR o link. `tenant_id`, `store_id`, `register_id`, `cash_shift_id` (turno dueño hoy; null = pasado a la próxima apertura), `origin_shift_id`, `created_by`, cliente (`customer_id`, nombre, email, celular), `sale_args` (argumentos de `create_sale`: ítems, extras, descuentos, promo, cupón), `cart` y `lines` (sólo display), `amount` (monto del intent = total + propina autoritativos), `sale_total`, `provider_key`, `channel` (`qr` | `link`), `intent_id` (único, FK `mp_payment_intents`), `previous_intent_ids`, `share_url`, `qr_data`, `shared_via[]`, `share_count`, `status` (`waiting` | `paid` | `completed` | `cancelled` | `expired`), `expires_at`, `paid_at`, `paid_amount`, `completed_at`, `sale_id`, `sale_number`, cancelación, `carry_over`, `needs_review`, `last_error`, `attempts`, `acknowledged_at/by`, `notes`, `version` (edición optimista), timestamps y `deleted_at`.
- [x] `pending_charge_events`: línea de tiempo (`created`, `shared`, `edited`, `regenerated`, `extended`, `updated`, `paid`, `payment_rejected`, `completed`, `completion_failed`, `cancelled`, `expired`, `carried_over`, `attached_to_shift`, `paid_after_cancel`, `old_intent_paid`, `acknowledged`).
- [x] RLS: lectura por negocio y sucursal permitida (`user_allowed_store_ids`); sin policies de escritura. Todo cambio por RPC SECURITY DEFINER con `audit_logs`: `park_pending_charge`, `complete_pending_charge`, `cancel_pending_charge`, `update_pending_charge`, `replace_pending_charge_intent`, `mark_pending_charge_shared`, `ack_pending_charge`. La Edge `pending_charge_share` escribe con service_role (envío de email).
- [x] Venta del lado del servidor: `_pc_complete` (lock del cobro y del intent, idempotente) corre `create_sale` con el carrito guardado, el monto del intent y el turno abierto (el suyo, el de su caja o el de su sucursal), con los claims de la transacción del usuario que estacionó. Disparadores: trigger `AFTER UPDATE OF status` en `mp_payment_intents`, trigger `AFTER INSERT` en `cash_shifts` (enganche y reintentos al abrir caja), cron `pending-charges-tick` (vencimiento y reintentos) y el POS.
- [x] `close_cash_shift(p_shift_id, p_closing_amount, p_notes, p_pending_action)`: con cobros abiertos en el turno exige `cancel` o `carry` (se dropea la firma de 3 args).
- [x] `notifications.type` suma `cobros`; `system_emails.kind` suma `payment_link`.

## 8.9 Extensión F18: compras, proveedores, costos e importaciones (ADR-050)

Migraciones `20261016100000` (features `compras` y `compras_importacion`), `20261016100100` (costos, configuración, proveedores), `20261016100200` (órdenes, recepciones, lotes, costeo, sugerencia) y `20261016100300` (comprobantes, pagos, cuenta corriente). Lectura: `tenant_id = current_tenant_id() or internal_scope()` (ADR-052).

- [x] `products.last_cost`, `avg_cost`, `replacement_cost`, `cost_updated_at` (netos de IVA, en pesos) y `product_cost_history` (por trigger `products_cost_track`, con la fuente). Con `purchase_settings.sync_product_cost`, `products.cost` sigue a la base elegida (`cost_basis`: last, average, replacement).
- [x] `purchase_settings` (pk `tenant_id`): modo simple o profesional, base de costo, reglas de recepción, moneda habitual. Escritura por RPC `purchase_settings_save`.
- [x] `suppliers` (CUIT único por negocio entre los vigentes, check `cuit_is_valid`, CBU 22 dígitos, alias, baja lógica) y `supplier_products` (único por proveedor, producto y variante vigentes). Escritura por tabla: owner/manager y feature `compras` (`purchase_can_write()`); auditoría con `write_audit_log`.
- [x] `purchase_orders` (`number` correlativo, estados `draft → sent → partially_received → received / cancelled`, moneda y TC, descuento global, totales) y `purchase_order_items` (`discounts numeric[]` en cascada, `line_net`). RPC `purchase_order_save | _send | _reopen | _cancel | _close`.
- [x] `goods_receipts` (`number`, OC opcional, sucursal, remito, moneda y TC, `costing` jsonb, `landed_total`, `dispatch_number`, `invoice_id`) y `goods_receipt_items` (esperado, recibido, motivo de diferencia, costo en moneda, en pesos, puesto en depósito y `valued_unit_cost`, peso, volumen, lote, vencimiento). RPC `purchase_receive` (stock + `stock_movements` `purchase` con `store_id`, último costo, promedio ponderado, `supplier_products`) y `purchase_apply_costing` (`compras_importacion`).
- [x] `product_lots` (lote de ingreso con n° de despacho, vencimiento y costo). Consumo por lote desde ADR-059 (§8.13).
- [x] `purchase_events` (timeline de órdenes, recepciones, comprobantes y pagos) + `audit_logs` en cada RPC.
- [x] `supplier_invoices` (factura, ND, NC; letra, PV y número únicos entre vigentes; `vat_lines` y `other_taxes` jsonb; anulación con motivo) y `supplier_payments` (`number`, medio, referencia, retenciones jsonb, `amount = net_paid + withholdings_total`). RPC `supplier_invoice_save | _void`, `supplier_payment_create | _void`.
- [x] Vistas `supplier_account_entries` y `supplier_balances` (`security_invoker`): saldo en pesos al TC de cada documento.
- [x] `purchase_suggestions(store, supplier, limit)` (SECURITY INVOKER): faltantes bajo el mínimo contando traslados en camino y OC abiertas.

## 8.10 Extensión F17: configuración heredable, terminales, impresoras y reportes por sucursal (ADR-049)

Migraciones `20261015100000_config_heredable`, `20261015110000_terminales_cobro`, `20261015120000_venta_config_efectiva`, `20261015130000_impresoras_marca_sucursal`, `20261015200000_reportes_por_sucursal` y `20261015300000_personal_tickets_auditoria_sucursal`.

- [x] `store_groups(tenant_id, name, color, sort, deleted_at)` y `stores.store_group_id`: zona o región, nivel de herencia entre el negocio y la sucursal. RLS lectura miembros, escritura owner/manager (alta con `multi_sucursal`). Auditada.
- [x] `config_overrides(tenant_id, scope, scope_id, domain, domain_key, patch, updated_by, deleted_at)`: override **por campo** (`patch` parcial) por alcance `store_group` / `store` / `register` y dominio `payment_method` (clave = `provider_key`), `pos_settings` o `ticket`. Único vivo por `(tenant_id, scope, scope_id, domain, domain_key)`. RLS sólo lectura; escritura únicamente por RPC.
- [x] Whitelist `config_field_type(domain, scope, field)` + validación `config_field_error`. Medios: `enabled` (también caja), `surcharge_pct`, `plan_mode`, `merchant_numbers` (mapa), `sort`. POS: redondeo, venta sin stock, descuento máximo por rol (mapa), cliente obligatorio, cupón de tarjeta, garantía, recibo por mail y, también por caja, venta libre, cierre ciego, tolerancia, motivo de cierre, display de cliente, `print_profiles` y `pos_layout` (mapas). Ticket (grupo y sucursal): razón social, CUIT, teléfono, dirección, título, leyenda, pie y `use_store_contact`.
- [x] Resolución: `_effective_config(tenant, domain, key, store, register)` (service_role, triggers) y `effective_config(domain, key, store, register)` (JWT, valida sucursal del negocio y `user_can_access_store`) → `{ value, sources }`. Orden negocio ← grupo ← sucursal ← caja; mapas mezclados por clave; sin `multi_sucursal` no aplican grupo ni sucursal, sin `multi_caja` no aplica la caja. Espejo puro en `lib/config/inheritance.ts`.
- [x] RPC `config_override_set` (campos y "volver a heredar"), `config_override_copy` (copiar de otra sucursal, `replace` / `merge`) y `config_override_reset_field` ("aplicar a todas"): owner/manager con acceso a la sucursal (grupo exige alcance central), gating `multi_sucursal` / `multi_caja`, `payment_method_plan_key` antes de prender un medio, `audit_logs`.
- [x] Enforcement: trigger `payments_branch_method` (medio apagado por override en la sucursal o caja de la venta → `payment_method_disabled_in_store`, vía `payment_method_blocked_at`). `create_sale` y `close_cash_shift` leen la configuración efectiva del turno (`_pos_close_config`); con `stock_sucursales` y 2+ sucursales, sin venta en negativo también se controla el saldo de la sucursal (`insufficient_stock_branch`).
- [x] `payment_terminals(tenant_id, store_id, cash_register_id, provider_key, kind point|qr_caja|clover|posnet_manual|posnet_integrado|pinpad (ADR-053), external_id, external_meta, environment, label, merchant_number, acquirer, is_default, active, last_seen_at, notes, deleted_at)`. Único por `(tenant_id, provider_key, environment, external_id)` vivo y un default por `(cash_register_id, provider_key)`. Trigger de reglas (caja de la sucursal, tipo coherente con el proveedor). RLS lectura por `user_allowed_store_ids()`, escritura owner/manager con acceso a la sucursal; auditada. `terminal_for_user(tenant, user, terminal, store)` (service_role) para las Edges. `mp_payment_intents.payment_terminal_id`. Backfill de `config.mp_qr`, `point_pos_ids` de Nave y `device_serials` de Clover a terminales flotantes de la sucursal principal (lo viejo no se borra).
- [x] `printers(tenant_id, store_id, cash_register_id, name, kind thermal_58|thermal_80|a4|label|kitchen, connection, address, active, notes, last_test_at, last_test_ok, deleted_at)` con la misma RLS que las terminales y `printer_mark_test(printer, ok)`. Los perfiles por documento (`print_profiles`, ahora con `kitchen` y `transfer`) suman `printer_id` y `fallback_printer_id` y se heredan con `config_overrides`.
- [x] `stores.logo_path` / `logo_url` (logo propio opcional, bucket `tenant-assets/<tenant>/stores/<store>/`).
- [x] Reportes: `report_store_filter(p_store_id)` y `p_store_id` opcional en `sales_report`, `staff_productivity` y `gastro_*_report`; `register_stock_waste` con sucursal.
- [x] `audit_logs.store_id` completado por el trigger `audit_logs_fill_store` (fila de `stores` o `store_id` del dato), índice `(tenant_id, store_id, created_at desc)`. `staff_assign_on_invite(...)` (service_role) para invitar con sucursales.
- [x] Políticas nuevas con `internal_scope()` (nunca `or is_internal()`, ADR-052).

## 8.11 Extensión: cuentas para cobrar por transferencia (ADR-055)

Migración `20261018400000_transferencias_cuentas`.

- [x] `transfer_accounts(tenant_id, bank_slug, bank_name, custom_logo_path, custom_logo_url, holder_name, cuit, cbu, alias, account_type caja_ahorro|cuenta_corriente|cuenta_virtual|otra, currency ARS|USD, note, is_default, is_active, sort, created_by, deleted_at)`. CBU / CVU con `cbu_is_valid` (dos dígitos verificadores), CUIT con `cuit_is_valid`, alias `^[A-Za-z0-9.-]{6,20}$`, CBU o alias obligatorio. Únicos vivos por negocio: CBU, alias (sin mayúsculas) y una sola cuenta por defecto. RLS: lectura miembros (`internal_scope()`), alta y edición owner/manager, sin DELETE (baja lógica). Guard `transfer_accounts_guard` (normaliza, logo sólo de la carpeta del negocio, `transferencia` y la segunda cuenta activa con `transferencia_multicuenta`, cuenta por defecto única y automática) y `transfer_accounts_next_default`. Auditada con `write_audit_log`.
- [x] Bucket público `transfer-logos` (png, jpeg, webp hasta 512 KB): escritura, listado y borrado sólo en `<tenant>/` con rol owner/manager.
- [x] Herencia (ADR-049) del medio `transfer`: `transfer_show_screen` (también caja), `transfer_require_reference`, `transfer_accounts` (mapa id → visible) y `transfer_default_account` (grupo y sucursal). Base del negocio en `tenant_payment_methods.config` del medio `transfer` (`transfer_settings_save`, auditada). Trigger `config_overrides_transfer_guard`: campos sólo en `domain_key='transfer'` y elegir cuentas pide `transferencia_multicuenta`.
- [x] `_transfer_effective(tenant, store, register)` / `transfer_effective(store, register)` (JWT): cuentas visibles, por defecto y flags. Sin `transferencia_multicuenta` sólo la cuenta por defecto.
- [x] Trigger `payments_transfer_account` (BEFORE INSERT en `payments`): toda transferencia guarda en `metadata.transfer` la cuenta elegida (`card_voucher.transfer_account_id`, que se limpia) o la por defecto de la sucursal, con snapshot (entidad, titular, CUIT, CBU, alias, tipo, moneda, n° de operación). Con la marca del POS (`transfer_pos`) y n° obligatorio rechaza sin número (`transfer_reference_required`); una cuenta oculta en la sucursal, `transfer_account_not_available`.

---

## 8.12 Extensión F17: personal, caja propia, PIN y auditoría (ADR-051)

Migraciones `20261017100000_personal_estados`, `20261017110000_pin_supervisor_politicas`, `20261017120000_propiedad_caja` y `20261017130000_monitor_cajas_auditoria`.

- [x] `staff_status_events(tenant_id, user_id | cashier_profile_id, kind, subtype, starts_on, ends_on, reason, notes, deleted_at, ...)`: suspensiones, licencias, bajas y reingresos con vigencias. Lectura: dueño, encargado o la propia persona; escritura sólo por RPC (`staff_set_status`, `staff_end_status`, `staff_rehire`). `tenant_users.status` suma `inactive`.
- [x] `security_settings(tenant_id pk, pin_policy jsonb, supervisor_roles, supervisor_user_ids, pin_max_attempts, pin_lock_minutes, pin_rotation_days, shared_shift)`: lectura del negocio, escritura `security_settings_save` (dueño).
- [x] `supervisor_auth_tokens`: autorizaciones de un solo uso (acción, supervisor, quien pidió, monto, vencimiento). Sin acceso de clientes. `account_supervisor_pins.pin_set_at` para la rotación.
- [x] Guardas por trigger: `cash_shifts_guard`, `cash_movements_guard`, `sales_supervisor`, `sale_returns_supervisor`. Policy RESTRICTIVE `audit_logs_role_scope`.
- [x] Lecturas por RPC: `cash_monitor`, `owner_dashboard_stats`, `audit_log_search`, `audit_log_facets`, `staff_people`, `my_staff_status`, `supervisor_list`, `supervisor_pin_status`.

## 8.13 Extensión F8: terminal integrada (ADR-053)

Migración `20261018100000_terminal_integrada` (no aplicada).

- [x] Feature `terminal_integrada` (OPTIONAL, grupo pagos, Pro+).
- [x] `payment_terminals.kind` suma `posnet_integrado` y `pinpad` (marcas `payway`, `fiserv`, `getnet`); configuración en `external_meta.integration` (adaptador, transporte, puerto, destino del puente, timeout, códigos de tarjeta, razón social, CUIT). El trigger de reglas exige la feature y la marca en el plan al dar de alta, pasar a integrada o reactivar.
- [x] `terminal_transactions(tenant_id, terminal_id, store_id, cash_register_id, op sale|void|refund|close_batch|test, status approved|declined|timeout|cancelled|error, amount, installments, adapter, simulated, result jsonb, raw, client_ref, payment_id unique, created_by, created_at)`. RLS sólo lectura (`internal_scope()` o negocio actual y sucursales del usuario). Escritura sólo por `terminal_tx_record(...)` (SECURITY DEFINER: rol, terminal del usuario, feature, `audit_logs`, `last_seen_at`).
- [x] Triggers `payments_terminal_tx` (BEFORE INSERT: un `card_voucher` con `origen = 'terminal'` exige `terminal_tx` de una venta aprobada, mismo negocio y monto, menos de 24 h y sin usar; pisa lote, cupón, autorización y últimos 4 con la bitácora; `simulado` si vino del simulador) y `payments_terminal_tx_link` (AFTER INSERT: vincula `payment_id`).

## 8.14 Extensión F17: credenciales, planes, plantilla, clientes, comparativo y monitor por sucursal (ADR-057)

Migraciones `20261020100000_credenciales_por_sucursal`, `20261020110000_planes_por_sucursal`, `20261020120000_plantilla_sucursal`, `20261020130000_clientes_sucursal_alta`, `20261020140000_reportes_comparativos` y `20261020150000_monitor_sucursales`.

- [x] `payment_secrets` suma `id uuid` (PK) y `store_id` (null = credencial del negocio, FK a `stores` con cascade). Unicidad `payment_secrets_scope_key unique nulls not distinct (tenant_id, provider_key, store_id)`: el upsert de PostgREST usa `onConflict "tenant_id,provider_key,store_id"`. Trigger `payment_secrets_store_guard` (la sucursal es del negocio). Sigue sin acceso de clientes (sólo service_role). `payment_secret_scope_check(tenant, user, store)` (service_role: rol, personal activo, `multi_sucursal`, sucursal viva y permitida) y `payment_secret_scopes()` (dueño o encargado: proveedor, sucursal y nombres de claves, sin valores).
- [x] `mp_payment_intents.secret_store_id`: sucursal de la credencial con la que se creó el cobro (null = la del negocio); status, cancel, poll y webhooks usan esa misma credencial.
- [x] `payment_plans.store_id` (null = plan del negocio). Único `payment_plans_scope_code_uk (tenant_id, provider_key, code, store_id) nulls not distinct` (reemplaza a `payment_plans_tenant_provider_code_uk`). Policies RESTRICTIVE para filas de sucursal: `multi_sucursal` y `user_can_access_store` (insert y update), acceso (delete). Trigger `payment_plans_store_guard` y auditoría `audit_payment_plans`. `effective_payment_plans(store)` (invoker): la fila de la sucursal pisa a la del negocio con el mismo medio y `code`, una inactiva la oculta; sin `multi_sucursal` no aplica. Espejo puro en `lib/payments/planScope.ts`.
- [x] `store_templates(tenant_id, name, description, source_store_id, parts, payload, created_by, deleted_at)`: foto de lo que una sucursal pisa (overrides por dominio, impresoras con un token en lugar del id, planes propios). Lectura miembros (`internal_scope()`), escritura sólo por RPC. `store_template_save`, `store_template_delete` y `store_copy_setup(destino, desde sucursal | desde plantilla, partes)`: dueño o encargado con acceso a origen y destino, `multi_sucursal`, todo por `config_override_set`, perfiles de impresión remapeados a las impresoras nuevas, planes por upsert, personal como acceso adicional vía `staff_branch_schedule`; `audit_logs` `store_setup_copied` / `store_template_saved` / `store_template_deleted`. Terminales y credenciales nunca se copian.
- [x] `customers.store_id_alta` (FK a `stores`, set null): trigger `customers_fill_store_alta` (respeta la enviada si es del negocio y el usuario tiene acceso; si no, `user_current_store_id()`: turno abierto → asignación vigente → única permitida → principal), guarda al editar, backfill por la primera venta. RLS sin cambios. `customer_branch_stats(cliente)` por sucursal, acotado por `report_store_filter`.
- [x] `branch_compare_report(desde, hasta, sucursales[])`: KPIs por sucursal (ventas, tickets, ticket promedio, unidades, anulaciones, devoluciones por la sucursal de la venta, margen estimado con el costo actual y su cobertura, diferencias de Z, clientes nuevos, compradores y recurrentes, medios de pago y ventas por día) y totales. Acceso por sucursal; comparar más de una exige `multi_sucursal`.
- [x] `branch_monitor_overview()`: por sucursal permitida, cajas abiertas y totales, turnos, ventas de hoy, personal en turno y asignado, faltantes, cobros en espera (esperando y pagados sin venta), terminales con última señal y último Z con la tolerancia efectiva. `monitor_cajas` y dueño o encargado. Las alertas se calculan en `lib/branches/monitorAlerts.ts`.

## 8.15 Extensión F18: compras v2 y tesorería (ADR-059)

Migraciones `20261022100000_features_compras_v2`, `20261022100100_lotes_consumo`, `20261022100200_compras_devoluciones_anulacion`, `20261022100300_tesoreria`, `20261022100400_compras_ordenes_pago` y `20261022100500_listas_proveedor`. Lectura: `tenant_id = current_tenant_id() or internal_scope()` (ADR-052); escrituras por RPC `SECURITY DEFINER` con auditoría, salvo `treasury_accounts` (tabla con RLS de escritura para dueño o encargado con la feature).

- [x] Feature `tesoreria` (OPTIONAL Business+, requiere `compras`). `stock_movements.reason` suma `purchase_return` y `purchase_void` (check NOT VALID).
- [x] `product_lots.qty_available` y `voided_at` (backfill: el stock de la sucursal se reparte del lote más nuevo al más viejo). `lot_allocations` (lote o "sin lote", tipo `sale | sale_void | return | purchase_return | receipt_void`, venta, línea, cantidad con signo). Trigger `stock_movement_lots` AFTER INSERT en `stock_movements` (`sale` consume FEFO/FIFO en la sucursal; `sale_void` y `return` devuelven), sin tocar `create_sale`. Vista `lot_sales` (`security_invoker`): ventas por lote neto de anulaciones.
- [x] `goods_receipts.status` (`posted | voided`), `void_reason`, `voided_at`, `voided_by` y guard `goods_receipts_voided_guard` (una recepción anulada no cambia más); `goods_receipt_items.qty_returned`. RPC `purchase_receipt_void` (dueño o encargado; sin factura, devoluciones ni lotes consumidos y con stock en la sucursal) y helpers `purchase_avg_after_outflow`, `purchase_total_stock`, `purchase_store_qty`.
- [x] `purchase_returns` (`number` DEV-, proveedor, sucursal, recepción opcional, motivo, totales, `credit_invoice_id` único) y `purchase_return_items` (línea de recepción, lote, costo, promedio antes y después). RPC `purchase_return_create` (stock, lote, promedio, NC opcional vía `supplier_invoice_save`) y `purchase_return_link_credit_note`; anular la NC desvincula la devolución (trigger). `purchase_events.entity` suma `return`; `purchase_log` recreada.
- [x] `treasury_accounts` (caja general o banco, saldo inicial, sucursal, `transfer_account_id` sin FK para unificar con `transfer_accounts` de ADR-055), `treasury_movements` (importe con signo, tipo, referencia, conciliación `reconciled_at` + `statement_ref`, anulación lógica) y vista `treasury_balances` (saldo y saldo conciliado). RPC `treasury_movement_create`, `treasury_transfer`, `treasury_movement_void`, `treasury_reconcile` con `treasury_assert()`.
- [x] ADR-158 (`20261227100000` a `20261227100200`): `treasury_accounts.kind` suma `pos_cash` (una por caja, trigger en `cash_registers`), `wallet` y `receivable` (`provider_key`, `cash_register_id`, `is_system`; guard de cuentas de sistema y de saldo inicial con movimientos). `treasury_account_transfer_accounts` (puente con `transfer_accounts`, RLS, escritura por `treasury_account_link_transfer`). `treasury_movements` suma `sale_collection` / `sale_collection_void` (trigger diferido en `payments` y `sales`), `sale_id`, `expense_account_id`, `receipt_number`, `receipt_vat`, `proof_path` (bucket privado `treasury-proofs`). RPC `treasury_position`, `treasury_pending_collections`, `treasury_accounts_sync`, `treasury_account_ledger_create`, `acc_entry_lookup`. `acc_settings.settlement_source`. `cash_shifts.zero_close_*` con `cash_shift_confirm_zero_close`, y `cash_z_closures.review_*` con `cash_z_review`.
- [x] `cheques` (propio o de terceros, e-cheq, número, banco, fechas, librador, estado `en_cartera | entregado | depositado | rechazado | anulado`, cuenta, cliente, proveedor y orden de pago). RPC `cheque_register` y `cheque_transition` (depositar, debitar, rechazar con reversa); `cheque_transition_ok` espejo de `lib/treasury/cheques.ts`.
- [x] `supplier_payments.kind` (`simple | order`) y método `mixto` (check NOT VALID). `supplier_payment_lines` (medio, importe, turno y `cash_movements` del efectivo, cuenta y movimiento de tesorería, cheque) y `supplier_payment_allocations` (imputación en pesos con `released_at`). Vista `supplier_invoice_open`. RPC `supplier_payment_order_create` y `supplier_payment_void` recreada con reversas. `treasury_receivables(p_to)` para el flujo de fondos.
- [x] `suppliers.price_list_mapping` y `supplier_price_list_imports` (archivo, moneda, TC, contadores y resumen). RPC `supplier_price_list_apply`.

## 8.16 Extensión F18: listas de precios PRO (ADR-058)

Migraciones `20261021100000_features_listas_precios_pro`, `20261021100100_listas_precios_pro`, `20261021100200_resolver_listas_pro` y `20261021100300_precios_masivos_etiquetas`.

- [x] `price_lists` suma `kind` (`fixed`, `derived`, `cost`, `currency`), `base_list_id`, `adjustment_amount`, `cost_basis`, `markup_mode`, `markup_value`, `currency`, `fx_source`, `rounding` jsonb, `min_margin_pct`, `valid_from`, `valid_to`, `pos_selectable`, `notes` (check `price_lists_pro_check`; trigger `price_lists_pro`: forma del redondeo, madre del negocio, sin ciclos y `listas_precios_pro` cuando cambia algo PRO). `products.min_price` (trigger `products_min_price`).
- [x] `price_list_breaks(price_list_id, product_id?, variant_id?, min_qty, kind price|pct, value)`, `payment_terms(name, days, surcharge_pct, rate_mode, monthly_rate, is_active, sort, deleted_at)` + `customers.payment_term_id`, `price_list_assignments(price_list_id, scope customer|customer_group|store|store_group, scope_id)` único por destino, `fx_rates(currency, source, rate_date, rate)` y `price_index_values(index_key, period, value)`. RLS de lectura `tenant_id = current_tenant_id() or internal_scope()`; escritura dueño o encargado con `price_pro_can_write()` (`listas_precios` + `listas_precios_pro`) o `price_can_write()` (asignaciones; por sucursal además `multi_sucursal`). Auditoría por `write_audit_log`.
- [x] `price_schedules(list_id?, product_id, variant_id?, price, effective_at, status pending|scheduled|applied|cancelled, batch_id, source)`: sólo lectura; los escriben RPC. Triggers `*_consume_due` dan por aplicados los vencidos cuando alguien cambia el precio a mano.
- [x] `price_settings(mode simple|pro, require_approval, label_queue)` con `price_settings_get` / `price_settings_save` (pro y aprobación exigen PRO; la aprobación la cambia el dueño).
- [x] `_resolve_unit_price(tenant, producto, variante, cantidad, cliente, sucursal, lista, fecha, p_term, p_pos_list)` y `resolve_unit_price` (misma firma, negocio actual o `internal_scope()`); helpers `_price_round`, `_price_list_price`, `_price_assigned_lists`, `_price_sched`, `_price_fx`, `_price_cost`. Headers `x-ninja-price-list` y `x-ninja-payment-term`. `price_context_snapshot(sucursal, cliente)` (foto para el POS) y `product_prices_overview(producto)`.
- [x] `price_bulk_batches` + `price_bulk_lines` (sólo lectura). RPC `price_bulk_preview`, `price_bulk_create`, `price_bulk_decide`, `price_bulk_revert`, `price_schedules_apply_due`, `price_schedule_set`, `price_schedule_cancel`, `price_list_import`; escriben `audit_logs` y el historial con origen `bulk` o `import`.
- [x] `price_label_queue(store_id, product_id, variant_id?, list_id?, old_price, new_price, source, printed_at, printed_by)`, una pendiente por sucursal y producto; triggers en `products.price`, `product_variants.price_override` y `price_list_items` (listas de mostrador o asignadas a la sucursal). `price_labels_mark_printed(ids)` con acceso a la sucursal.

## 8.17 Extensión F20-9: mora, punitorios y promesas de la cobranza de la plataforma (ADR-128)

Migración `20261124100000_cobranza_mora_punitorios` (aplicada; requiere las de ADR-115 y ADR-120). Todo es de plataforma: sin `tenant_id = current_tenant_id()` en las políticas; SELECT sólo staff con `(select internal_scope())` y el negocio lee por RPC.

- [x] Configuración: `platform_interest_policies` (tasa mensual en bp, gracia, `daily_prorata` o `per_month_started`, `cap_bp`, mínimo por mes, ND `on_collection` o `monthly`), `platform_interest_policy_plans(plan_id → policy_id)`, `platform_dunning_ladders` + `platform_dunning_steps(offset_days, action notify|past_due|soft_restrict|suspend|mark_uncollectible, channels, requires_no_promise, min_debt_cents, title, body)` y `platform_holidays(day, name)` editable. `platform_billing_settings` suma interruptores (punitorios apagados por defecto, con débito automático, escalera, promesas del cliente y áreas de la restricción blanda); `tenant_billing_terms` suma `interest_policy_id`, `interest_enabled`, `dunning_ladder_id` y `self_promise_enabled` (null = hereda).
- [x] Estado de trabajo: `platform_interest_accruals` (por cargo: política congelada, vencimiento efectivo, devengado, liquidado y posteado por mes), `platform_interest_pauses` (`tenant_id` null = pausa global), `platform_collection_status` (estado de cobranza derivado: al día, vencida, en promesa, incobrable; restricción blanda y estado puesto por la escalera).
- [x] Hechos: punitorios y condonaciones son movimientos de `platform_ledger` (`interest` con clave `int:{cargo}:{mes}:{liquidado}`, `interest_waiver`); `platform_interest_waivers` (aplicada, para aprobar o rechazada), `platform_promises` (una abierta por negocio), `platform_dunning_events` (un paso por negocio, paso y deuda mientras esté abierta) y `platform_fiscal_pending` (ND y NC pendientes de emitir hasta H130).
- [x] Funciones: `platform_interest_schedule` (cálculo puro, espejo de `lib/billing/interest.ts`), `platform_interest_run` (cron 06:30 ART), `platform_mora_evaluate` / `platform_dunning_run` (cron 09:00 ART, reemplaza a `saas-dunning`), trigger diferido sobre `platform_allocations` que levanta la restricción y la suspensión al pagar lo vencido, `platform_is_business_day` / `platform_next_business_day`.
## 8.18 Extensión F11: pedidos de salón y expedición (H32, ADR-129)

Migraciones `20261123100000_features_pedidos_despacho` y `20261123100100_pedidos_despacho`.

- [x] `pos_settings.order_config` jsonb (objeto): minutos de reserva, acción al vencer (`release` | `cancel`), si el retiro inmediato pasa por expedición, tipos de entrega habilitados, cross-branch por tipo y código de retiro. Defaults y topes en `pos_order_config(tenant)` (espejo `orderConfig` en `lib/orders/logic.ts`).
- [x] `sale_orders(number, store_id, fulfillment_store_id, delivery_type inmediato|retiro|envio, status abierto|tomado|cobrado|anulado|vencido, cliente, pickup_name, pickup_code_hash, ship_address, vendedor (seller_user_id, seller_professional_id, seller_name), cart jsonb (formato de paused_sales.cart), checkout jsonb, total, reservation_id, reserved_until, reservation_released_at, taken_by/at, sale_id, cashier_user_id, anulación, deleted_at)`. Único `(tenant_id, number)` y por `sale_id`.
- [x] `dispatches(number, sale_id, sale_order_id, store_id, fulfillment_store_id, delivery_type, status pendiente|armando|listo|en_transito|entregado|despachado|cancelado, pickup_name, pickup_code_hash, has_pickup_code (generada), failed_attempts, ship_address, shipment_id, tracking, quién y cuándo de cada paso, delivered_to, deleted_at)`. Una entrega abierta por venta (índice parcial).
- [x] `stock_reservations`: canal `pedido`, `pickup_verified_via = 'pedido'` y `sale_order_id` (único). Trigger `stock_reservations_sale_order_sync` (AFTER UPDATE OF status): reserva entregada por create_sale → pedido cobrado y entrega abierta; cancelada o vencida → reserva liberada.
- [x] RLS de lectura `tenant_id = (select current_tenant_id()) or (select internal_scope())` + RESTRICTIVE por sucursal (pedido o entrega). Sin escritura por REST y sin `pickup_code_hash` en los grants por columna. RPC: `sale_order_create`, `sale_order_take`, `sale_order_leave`, `sale_order_cancel`, `sale_order_complete`, `dispatch_create_for_sale`, `dispatch_advance`, `dispatch_deliver`, `dispatch_ship`, `dispatch_cancel`, `stock_reserved_by_store`; job `sale_orders_expire_due` (pg_cron `sale-orders-expire`, cada minuto, sólo service_role). `public_catalog` suma `available` por producto.

## 8.19 Extensión H10: carrito y pedido del catálogo público (ADR-130)

Migraciones `20261125100000_features_catalogo_pedidos` y `20261125100100_catalogo_pedidos`. Sin modelo nuevo de pedido: el del catálogo es un `sale_orders` de H32.

- [x] `sale_orders` suma `source` (`pos` | `catalogo_publico`), `customer_email`, `payment_preference` (`al_retirar` | `link`) y `public_token_hash` (sha256 del token de seguimiento, único parcial; no se concede por columna ni sale en `_sale_order_json`).
- [x] `pos_settings.order_config.catalog` (`enabled`, `store_id`, `pay_link`), leído por `_catalog_order_config` (espejo en `orderConfig().catalog`).
- [x] `catalog_order_attempts(tenant_id, ip_hash, created_at)`: rate limit (5 pedidos por IP y negocio cada 10 minutos, 60 por negocio por hora). RLS activa sin policies ni grants; la IP se guarda con hash y se purga a las 24 h.
- [x] `public_rate_windows(bucket, rate_key, window_start, hits)` (SEC-34, ADR-205): ventana fija de rate limit de las RPC públicas `quote_public_get`, `quote_public_respond` y `public_catalog_order_status` vía `_public_rate_hit`; una fila por bucket, clave (sha256 de IP o token) y minuto, `fillfactor` 50. RLS activa sin policies ni grants; purga `public_rate_windows_sweep` (pg_cron cada 10 min).
- [x] `notifications.type` suma `pedidos`.
- [x] RPC anon SECURITY DEFINER: `public_catalog` (suma `ordering`, variantes con precio y disponible de la sucursal del catálogo), `public_catalog_order_create` (honeypot, rate limit, plan, precios de la lista `catalogo`, disponible, tipo de entrega con `_order_delivery_check`, reserva canal `pedido`, aviso y email encolado) y `public_catalog_order_status` (por token, sin ids). Helpers cerrados a anon y authenticated.
## 8.20 Extensión F20-10 y F20-11: prorrateo, conciliación con Mercado Pago y cobranza 360 (H136, ADR-131)

Migración `20261126100000_cobranza_360` (aplicada; requiere las de ADR-115, ADR-120 y ADR-128). Todo es de plataforma: SELECT sólo staff con `(select internal_scope())`, sin `is_internal()`, sin escritura directa; todo por RPC SECURITY DEFINER con motivo y auditoría.

- [x] Permisos finos: `platform_staff_permissions.permission` acepta `cobranzas` (ver y gestionar, el de siempre), `cobranzas_ver` (sólo ver) y `cobranzas_asignar` (asignar cobradores). `platform_billing_capabilities()` / `platform_billing_can(view|manage|assign)`.
- [x] `tenant_billing_terms` suma `assigned_staff_id`, `assigned_at` y `assigned_by` (cobrador asignado).
- [x] `platform_collection_notes(tenant_id, kind call|whatsapp|email|meeting|other, outcome, body, next_action_at, created_by, voided_at, voided_by, void_reason)`: no se edita ni se borra, sólo se anula.
- [x] `platform_plan_changes(kind upgrade|downgrade|lateral|cycle_up|cycle_down|addon_add, from/to plan y ciclo, addon_key, timing immediate|period_end, status applied|scheduled|cancelled, effective_on, quote jsonb, charge_id, credit_movement_id, source staff|trigger|system, request_id único)`. Uno programado por negocio (índice parcial).
- [x] Conciliación: `platform_mp_recon_runs` (corridas: cron o manual, ok, degradada o error, conteos), `platform_mp_payments_seen` (última foto de cada pago de MP visto, sin datos del pagador) y `platform_recon_diffs(kind missing_local|missing_mp|duplicate|amount_mismatch|chargeback|refund|status_mismatch, severity, status open|resolved|ignored|auto_resolved, diff_key única mientras está abierta, resolución y motivo)`. `platform_billing_settings` suma `recon_window_hours` (72) y `recon_tolerance_cents` (100).
- [x] Funciones: `platform_prorate_cents` (único cálculo, espejo de `lib/billing/proration.ts`), `platform_billing_breakdown_for` / `platform_period_lines_for` (desglose y líneas con un plan y un ciclo dados; las de siempre las llaman con los vigentes), `platform_proration_core` / `platform_proration_quote`, `trg_subscriptions_proration` sobre el núcleo, trigger de addons `subscription_addons_proration`, `platform_plan_changes_run` (pg_cron `platform-plan-changes`, cada hora a los :07), `platform_recon_begin` / `platform_recon_inputs` / `platform_recon_finish` (sólo service_role, Edge `platform_mp_reconcile`, pg_cron `platform-mp-reconcile` 04:00 ART), `platform_register_partial_refund`, `internal_billing_portfolio` e `internal_billing_timeline`.

## 8.21 Extensión F11: depósitos vendibles por sucursal, venta de otra sucursal y entregas partidas (H33 + H32, ADR-136)

Migraciones `20261202100000_features_entregas_remitos` y `20261202100100_depositos_venta_entregas` (aplicadas). No recrean `create_sale`.

- [x] `warehouses` suma `sellable` (el salón siempre; merma y devoluciones nacen en `false` por el trigger `warehouses_sellable_default`) y `sale_priority` (0 a 999, menor = primero). `_sale_salon_take` (la llama create_sale, ADR-088) toma de los depósitos vendibles por prioridad.
- [x] `warehouse_store_links(warehouse_id, store_id, deleted_at)`: sucursales distintas de la del depósito que pueden vender su stock (N a N, baja lógica, único parcial). RLS de lectura por negocio; sin escritura por REST; `role_write_guard` 'manage'.
- [x] `dispatches` suma `sale_store_id` (sucursal de la venta; el trigger `dispatches_sale_store` la completa), `part`, `parts_total` y `fulfillment_id`. Una entrega abierta por venta **y parte** (`dispatches_sale_part_open_key`). La RESTRICTIVE suma `sale_store_id`.
- [x] `dispatch_items(dispatch_id, sale_id, store_id, fulfillment_store_id, sale_store_id, product_id, variant_id, product_name, variant_label, sku, unit, qty, source_store_id, source_warehouse_id)`: renglones de cada entrega de una venta partida. RLS de lectura + RESTRICTIVE por sucursal (arma, entrega o vendió); sin escritura por REST.
- [x] Remitos (`20261202100200_remitos`): `remito_points(store_id, pto_vta, last_number)` (punto de venta interno por sucursal, se crea con el primer remito), `remitos(pto_vta, number, kind entrega|envio, status emitido|anulado, dispatch_id, sale_id, issuer jsonb, receptor, delivery_address, packages, weight_kg, declared_value, show_prices, transporte (carrier_name, carrier_cuit, vehicle_plate, driver_name), cot_number, cot_jurisdiction pba|caba|otra, cot_valid_until, cot_source manual|arba_ws, recepción, emailed_to/at, anulación, deleted_at)` con único `(tenant_id, pto_vta, number)` y un vigente por entrega, y `remito_items`. `pos_settings.remito_config` (umbral de aviso de COT, jurisdicción, precios, leyenda). RLS de lectura + RESTRICTIVE por sucursal; sin escritura por REST. RPC `remito_issue` (idempotente), `remito_update`, `remito_void`, `remito_config_save`, `remito_config_get`; `remito_cot_required` (espejo de `cotRequired`).
- [x] RPC: `warehouse_config_save` (vendible, prioridad y sucursales; dueño o encargado), `warehouse_principal_setup` (el salón como fila), `warehouse_sources` (orígenes para el POS con lo reservado descontado), `pos_sale_create_fulfilled` (mueve el stock de los orígenes al salón de la sucursal de la venta, llama a `create_sale` y abre una entrega por parte, todo en una transacción).

## 8.22 Extensión H21b: estado central de transacciones (PAY-15, ADR-290)

Migración `20270211130000_pay15_estado_transacciones`. Sin tablas ni índices nuevos.

- [x] Vista `payment_transactions_v` (`security_invoker`): una fila por transacción. `source = 'intent'` (cada `mp_payment_intents`, con su pago `payments.reference = intent`) o `'payment'` (cobro `debit` / `credit` / `qr` sin intent). Columnas: `id`, `tenant_id`, `store_id`, `intent_id`, `payment_id`, `sale_id`, `provider_key`, `method`, `amount`, `refunded` (reintegros hechos: `mp_refunds` approved / in_process, tablas del medio en `refunded` sin repetir la pata, devoluciones `origin = 'provider'` de `payment_disputes`), `state`, `intent_status`, `card_brand`, `card_last4` (nada más de la tarjeta), `in_dispute`, `settled_at` (línea de liquidación `matched` o `payments.reconciled_at`), `created_at`, `updated_at`. Filtra la RLS de las tablas base; para `authenticated` sólo dueño / encargado o `internal_scope()`. Sólo SELECT.
- [x] `payment_tx_state(intent_status, amount, refunded, open_dispute, chargeback_lost, settled)` (IMMUTABLE): `iniciada | autorizada | rechazada | reversada | anulada | conciliada | en_disputa`; con cobro gana `en_disputa > reversada > conciliada > autorizada`. Espejo en `lib/payments/txState.ts`.

## 8.23 Extensión H55: fidelización con puntos (PRD-06, ADR-294)

Migración `20270212100000_prd06_puntos`. No recrea `create_sale`.

- [x] `loyalty_programs(tenant_id, is_active, amount_per_point, points_per_step, rounding floor|round|ceil, expiry_days, point_value, tiers jsonb, created_by, updated_by, deleted_at)`: uno vigente por negocio (único parcial). RLS de lectura por negocio (`internal_scope()` para el staff); escritura sólo por `loyalty_program_save` (`config.edit`, feature `fidelizacion`, auditado).
- [x] `customer_points_ledger(tenant_id, customer_id, kind earn|redeem|expire|reverse|adjust, points, sale_id, return_id, amount, reason, expires_at, created_by)`: append-only (UPDATE rechazado por trigger, sin grants de escritura). Saldo = Σ points. Únicos parciales: un `earn` por venta, una reversa de anulación por venta y una por devolución. RLS de lectura por negocio + `customers.view`.
- [x] Constraint triggers diferidos: `sales_loyalty_accrue` (AFTER INSERT, completed con cliente), `sales_loyalty_status` (completed acredita, voided revierte el resto) y `sale_returns_loyalty_reverse` (reversa proporcional acumulada).
- [x] RPC `customer_points_balance(cliente)`, `loyalty_points_adjust(cliente, puntos, motivo)`; `loyalty_expire_points(límite)` sólo service_role, por pg_cron `loyalty-expire-daily`. Espejo puro en `lib/loyalty/points.ts`.

## 8.24 Extensión H55: canje de puntos a saldo a favor (PRD-07, ADR-298)

Migración `20270212140000_prd07_canje_puntos`. No recrea `create_sale` ni toca gift cards.

- [x] `loyalty_programs.min_redeem_points` (canje mínimo, default 1, CHECK 1..1.000.000). `loyalty_program_save` acepta la clave.
- [x] `customer_points_ledger.client_request_id` (único parcial por negocio: idempotencia del canje) y `store_credit_movement_id` (FK al saldo a favor generado, con índice). CHECK: ambas sólo en `redeem`.
- [x] RPC `loyalty_redeem(cliente, puntos, clave)`: `sales.create` + `customers.view`, feature `fidelizacion`, bloqueo FOR UPDATE de la fila del cliente, saldo disponible ≥ puntos, `redeem` en el libro + `store_credit_movements` por puntos × `point_value`, `audit_logs` (`loyalty_points_redeemed`). Misma clave = mismo resultado (`replayed`).
- [x] `customer_points_balance` suma `available` (saldo − vencido sin escribir), `tier_points` y `program.min_redeem_points`. `customer_360_timeline` suma el tipo `points`.

## 8.25 Extensión H30: seña de venta sobre reservas de stock (PRD-12, ADR-299)

Migración `20270212150000_prd12_sena`. No recrea `create_sale` ni `stock_reservation_create` / `stock_reservation_cancel`.

- [x] `reservation_deposits` (espejo de `appointment_deposits`): reserva, cliente, sucursal y turno donde entró, medio, monto, `applied_amount` / `refunded_amount` / `forfeited_amount` (CHECK suma ≤ monto), estado `held` / `applied` / `refunded` / `forfeited`, `client_request_id` (único parcial por negocio), motivo y autor de devolución o pérdida. RLS por negocio + RESTRICTIVE por sucursal (la de la caja o la de la reserva); el negocio sólo lee. Índice en cada FK. Sin baja lógica: es un registro de plata (como las señas de turnos).
- [x] RPC `reservation_deposit_create(reserva, monto, medio, clave, referencia, turno, vence)`: `sales.create`, features `senas_venta` + `reservas_stock`, bloqueo de la reserva, señas ≤ valor de la reserva, movimiento de caja (`income` efectivo / `deposit_in` otros), extiende `expires_at` (default 7 días, tope 30, nunca acorta), `audit_logs`. Misma clave = misma seña (`replayed`).
- [x] `stock_reservation_create_with_deposit(...)`: reserva + seña en una transacción (el stock se compromete una vez, en `stock_reservation_items`).
- [x] `reservation_deposit_refund(seña, motivo, turno)` (dueño o encargado, sale de su caja) y `reservation_deposit_forfeit(seña, motivo)` (dueño o encargado, sólo con la reserva cancelada o vencida; sin movimiento de caja). Vencer o cancelar la reserva libera el stock y deja la seña `held`.
- [ ] Aplicar la seña al cobrar el saldo en `create_sale` (PRD-13) y la UI del POS (PRD-14).

## 8.26 Extensión H34 / TX-4: importaciones reversibles (PRD-17, ADR-306)

Migración `20270213120000_prd17_importaciones_reversibles`. Recrea `import_products`, `import_customers`, sus `_import_*_run` y `_import_audit` (mismas firmas); no toca `_import_exec` ni `create_sale`.

- [x] `import_batches` (entidad `products` | `customers`, archivo, usuario, conteos, `status` `applied` / `partially_reverted` / `reverted`, `reverted_by` / `reverted_at`, `revert_result`, `deleted_at`) e `import_batch_rows` (`entity_id`, `action` `create` | `update`, `before` jsonb, `after_hash`, `revert_status`). RLS por negocio (`current_tenant_id()` o `internal_scope()`) + RESTRICTIVE dueño / encargado; sólo SELECT; índice en cada FK.
- [x] Una llamada aplicada de `import_products` / `import_customers` = un lote (`batch_id` en la respuesta y en la auditoría `imported`). El dry-run no deja lote.
- [x] RPC `import_revert(p_batch_id, p_apply default false)`: dry-run NJDRY; creado → baja lógica, actualizado → `before`, cambiado después (hash distinto) → omitido; idempotente; 30 días; auditoría `import_reverted`.
- [ ] Reversión de listas, stock, sucursales, garantías y motivos, y UI "Deshacer" (PRD-18).

## 8.27 Extensión H40: recordatorios automáticos por email (PRD-26, ADR-337)

Migración `20270219120000_prd26_recordatorios`. No redefine funciones; reemplaza `system_emails_kind_check` (suma `reminder_appointment`, `reminder_birthday`, `reminder_winback`).

- [x] `customers.reminders_opt_out` (default false) y `reminders_opt_out_at`: baja de los recordatorios (link del email o el negocio).
- [x] `reminder_settings(tenant_id PK, enabled, appointments_enabled, appointment_hours_before 1..168, birthdays_enabled, send_hour 0..23, winback_enabled, winback_days 7..365, daily_cap 1..2000, templates jsonb, updated_by)`: apagada por defecto. Lectura del negocio (`internal_scope()` para el staff); escritura sólo por `reminder_settings_save` (dueño o encargado, feature `recordatorios_auto`, auditada).
- [x] `reminder_log(tenant_id, customer_id, kind appointment|birthday|winback, ref_key, ref_id, recipient, status queued|sending|sent|failed|skipped, skip_reason, error, attempts, claimed_at, system_email_id, unsub_hash, sent_at)`: único `(tenant_id, customer_id, kind, ref_key)` (no se encola dos veces). Lectura del negocio + `customers.view`.
- [x] Sólo service_role: `reminders_tick(límite)` (encola en hora de Argentina con tope diario), `reminders_claim(límite)` y `reminders_mark(id, estado, error)`; los usa la Edge `reminders_email` (pg_cron `reminders-email`, cada 15 minutos). Anon: `reminders_unsubscribe(token)`. Flag `reminders_engine` (apagado).

## 8.28 Extensión H40: recordatorios en la UI (PRD-27, ADR-338)

Migración `20270220100000_prd27_recordatorios_ui`. No redefine funciones ni toca tablas.

- [x] `reminder_settings_status()` (STABLE, authenticated): `{feature, flag, email_configured, can_edit, settings, defaults, brand}` para la pantalla (el flag y `tenant_email_smtp` no se leen por el Data API; del email sólo sale un booleano, con la misma condición que `reminders_tick`).
- [x] `customer_set_reminders_opt_out(cliente, baja)` (authenticated, `customers.edit`): marca o saca `customers.reminders_opt_out` desde la ficha; audita `reminders_opt_out` / `reminders_opt_in` con `source = staff`. No exige la feature de plan.

## 8.29 Extensión H41: membresías prepagas sobre los packs (PRD-29, ADR-339)

Migración `20270220110000_prd29_membresias`. Redefine `customer_pack_credits(uuid, boolean)` (copia de `20260608560000_service_packs`); no recrea `create_sale`.

- [x] `service_packs.period` (NULL = pack clásico, `month` | `week` = membresía), `sessions_per_period` (NULL = ilimitadas, sólo con período) y `renewable` (default true). Una membresía no lleva `validity_days`. Crear o cambiar un pack con período exige la feature `membresias` (trigger).
- [x] `customer_memberships(tenant_id, customer_id, pack_id, pack_name, period, status active|paused|expired|cancelled, timezone, anchor_date, periods_count, pause_days, started_at, current_period_end, paused_at, expired_at, cancelled_at, status_reason, last_sale_id, deleted_at)`: una vigente (activa o pausada) por cliente y pack. Lectura del negocio + `customers.view`; escritura sólo por triggers y RPC. Fin del período n = medianoche local de `anchor_date` + n períodos + `pause_days`.
- [x] `customer_pack_credits.membership_id`, `valid_from` (inicio del período) y `unlimited`: cada venta de la membresía es un crédito de UN período (`sessions_total = sessions_per_period`, vence al fin del período). Trigger BEFORE INSERT crea o renueva la membresía; trigger BEFORE UPDATE exige membresía activa y período empezado para consumir, y bloquea desde el Data API los campos de la membresía.
- [x] `membership_set_status(id, pause|resume|cancel, motivo)` (customers.edit + feature, auditada, idempotente). Sólo service_role: `memberships_expire_tick(límite)` (pg_cron `memberships-expire-daily`, 03:10 UTC), vence y avisa al dueño y al encargado.

## 9. Migraciones iniciales sugeridas

Orden recomendado de migraciones para el Hito 0:

1. `00001_extensions.sql` — `pgcrypto`, etc.
2. `00002_functions_helpers.sql` — `current_tenant_id`, `set_updated_at`, `write_audit_log`.
3. `00003_users_and_tenants.sql` — `tenants`, `users`, `tenant_users`.
4. `00004_plans_and_subscriptions.sql` — `plans`, `subscriptions`.
5. `00005_feature_flags.sql` — `feature_flags`, `tenant_feature_flags`.
6. `00006_audit_logs.sql`.
7. `00007_rls_globals.sql` — RLS para tablas globales.
8. `00008_stores_and_registers.sql`.
9. `00009_catalog.sql` — `categories`, `products`, `stock_movements`.
10. `00010_customers.sql`.
11. `00011_cash_shifts.sql` + `cash_movements`.
12. `00012_sales.sql` + `sale_items` + `payments`.
13. `00013_rls_operational.sql` — RLS para todas las tablas operativas.
14. `00014_audit_triggers.sql` — triggers en tablas críticas.
15. `00015_indexes_performance.sql` — índices finales.

Cada una a entregar por el agente `supabase-architect`.

---

## 10. Convenciones generales

- Nombres de tablas: **snake_case plural** (`products`, `cash_shifts`).
- Columnas: **snake_case** (`created_at`, `tenant_id`).
- Foreign keys: `<entidad>_id`.
- Booleans: prefijo `is_` o `has_` (`is_active`, `has_inventory`).
- Estados: columna `status` con `CHECK` constraint, valores en minúsculas y `snake_case`.
- Dinero: `numeric(12,2)` para ARS, `numeric(12,3)` para cantidades fraccionarias.
- Fechas: `timestamptz` siempre (UTC).
- Día y hora para mostrar o agrupar (reportes, "hoy"): siempre en `America/Argentina/Buenos_Aires`, nunca `date_trunc('day', ts)` ni `ts::date` a secas (la sesión corre en UTC y las ventas de 21 a 24 h caen al día siguiente). Usar `(ts at time zone 'America/Argentina/Buenos_Aires')::date`; en el cliente, `lib/reports/localDay.ts` (PRD-72, ADR-264).
