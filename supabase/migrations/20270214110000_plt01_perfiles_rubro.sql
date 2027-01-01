-- =============================================================================
-- 20270214110000_plt01_perfiles_rubro  (F5 · PLT-01 · ADR-309, amplía ADR-075)
-- -----------------------------------------------------------------------------
-- Suma tres perfiles por rubro al catálogo de plataforma business_profiles:
--   * heladeria: mostrador, venta libre y balanza opcional (scale_enabled exige
--     la feature balanza: si el plan no la tiene, apply_business_profile la
--     informa como bloqueada), categorías Helados, Postres, Bebidas y Envases,
--     unidades un y kg; sugiere pos_quick_keys_pro.
--   * estetica: servicios sin stock, packs y productos de reventa; sugiere
--     agenda, agenda_senas y packs (la comisión por profesional vive en agenda).
--   * mayorista: sugiere cuenta_corriente, listas_precios_pro, presupuestos y
--     medidas_bultos.
--
-- Sólo datos: no cambia ninguna función ni grant. apply_business_profile
-- (20261102200000_perfiles_rubro) lee la definición de la tabla, sólo prende
-- flags operativos de pos_settings (FLAG-OPERATIVO, CLAUDE.md §6), crea las
-- categorías que falten y NUNCA otorga features de plan: planFeatures y medios
-- de pago son sugerencias que la UI muestra como "disponible en plan X".
--
-- Fuente de verdad: lib/profiles/business-profiles.json. tests/unit/
-- businessProfiles.test.ts compara esta semilla (más la de 20261102200000) con
-- el JSON. "otro" pasa al final del orden (sort 14).
-- =============================================================================

with src as (
  select elem, ord
  from jsonb_array_elements($profiles$
[
  {
    "key": "heladeria",
    "version": 1,
    "label": "Heladería",
    "tagline": "Mostrador de helados por tamaño y sabor, postres y para llevar.",
    "vertical": "heladeria",
    "flags": [
      "allow_free_sale",
      "scale_enabled"
    ],
    "scanner": false,
    "posPreset": "mostrador",
    "categories": [
      "Helados",
      "Postres",
      "Bebidas",
      "Envases"
    ],
    "units": [
      "un",
      "kg"
    ],
    "payments": [
      "efectivo",
      "transferencia",
      "mercado_pago",
      "mercadopago_point"
    ],
    "planFeatures": [
      "pos_quick_keys_pro"
    ],
    "shortcuts": [
      "Cargá un producto por tamaño (cucurucho, cuarto, medio, kilo) y marcalo como favorito: queda como botón grande.",
      "Usá modificadores con el modelo Sabores para elegir los gustos al cobrar, sin un producto por sabor.",
      "F12 para cobrar."
    ],
    "tips": [
      "La balanza es opcional: sirve si vendés helado suelto por kilo. Sin la función de balanza en tu plan, queda informada y no se activa.",
      "Los envases y cucuruchos también pueden llevar stock para saber cuándo reponer."
    ]
  },
  {
    "key": "estetica",
    "version": 1,
    "label": "Estética / peluquería",
    "tagline": "Turnos, servicios sin stock, packs de sesiones y venta de productos.",
    "vertical": "estetica",
    "flags": [
      "allow_free_sale"
    ],
    "scanner": true,
    "posPreset": "mostrador",
    "categories": [
      "Peluquería",
      "Uñas",
      "Estética",
      "Packs",
      "Productos"
    ],
    "units": [
      "un",
      "h"
    ],
    "payments": [
      "efectivo",
      "transferencia",
      "mercado_pago",
      "mercadopago_point"
    ],
    "planFeatures": [
      "agenda",
      "agenda_senas",
      "packs"
    ],
    "shortcuts": [
      "Marcá tus servicios más pedidos como favoritos para cobrarlos con un toque.",
      "Venta libre para cobrar un trabajo con monto a medida."
    ],
    "tips": [
      "Cargá los servicios sin control de stock: no descuentan inventario. Los productos de reventa sí llevan stock.",
      "En la agenda cada profesional tiene su porcentaje de comisión por servicio.",
      "Con señas de turnos cobrás una parte al reservar y el POS la descuenta al cobrar."
    ]
  },
  {
    "key": "mayorista",
    "version": 1,
    "label": "Mayorista / distribuidora",
    "tagline": "Venta por bulto y por unidad, listas por cliente, presupuestos y cuenta corriente.",
    "vertical": "pyme",
    "flags": [],
    "scanner": true,
    "posPreset": "mostrador",
    "categories": [
      "Almacén",
      "Bebidas",
      "Limpieza",
      "Perfumería",
      "Descartables"
    ],
    "units": [
      "un",
      "kg"
    ],
    "payments": [
      "efectivo",
      "transferencia",
      "mercado_pago",
      "cuenta_corriente"
    ],
    "planFeatures": [
      "cuenta_corriente",
      "listas_precios_pro",
      "presupuestos",
      "medidas_bultos"
    ],
    "shortcuts": [
      "F2 para buscar por nombre o código y F12 para cobrar.",
      "Elegí el cliente antes de cobrar para aplicar su lista de precios y su cuenta corriente."
    ],
    "tips": [
      "Con medidas y bultos vendés el mismo producto por caja cerrada o por unidad.",
      "Armá un presupuesto y convertilo en venta con un click cuando el cliente lo acepta.",
      "Las listas profesionales calculan el precio sobre el costo, con escalas por cantidad y plazos de pago."
    ]
  }
]
$profiles$::jsonb) with ordinality as t(elem, ord)
)
insert into business_profiles (key, version, label, definition, is_active, sort, updated_at)
select elem ->> 'key', (elem ->> 'version')::int, elem ->> 'label', elem, true, 10 + ord::int, now()
from src
on conflict (key) do update
  set version    = excluded.version,
      label      = excluded.label,
      definition = excluded.definition,
      is_active  = true,
      sort       = excluded.sort,
      updated_at = now();

update business_profiles set sort = 14, updated_at = now() where key = 'otro';
