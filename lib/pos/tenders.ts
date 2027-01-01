// Registro DATA-DRIVEN de medios de cobro del POS ("tenders"). Cada entrada es
// una forma de cobrar: medio (método de la venta) + proveedor + marca + canal.
// La hoja de cobro (CheckoutSheet) arma su grilla a partir de acá, filtrando
// por lo que el negocio habilitó, conectó y lo que su plan permite.
//
// La UI es sólo un espejo: el gating real vive en el server (trigger de
// `payments` vía payment_method_plan_key, create_sale y cada Edge de cobro).
// Sumar un proveedor nuevo = sumar una entrada acá (y su feature en
// lib/payments/providerFeature.ts), sin tocar la pantalla.

import { isProviderEnabled } from "@/lib/payments/defaults";
import { providerFeature } from "@/lib/payments/providerFeature";
import { paymentIcon } from "@/lib/payments/logos";

export type SaleMethod =
  | "cash"
  | "debit"
  | "credit"
  | "transfer"
  | "qr"
  | "other"
  | "store_credit"
  | "account"
  | "directo"
  // Ualá Bis (ADR-143): QR, POS o Tap registrados con número de operación.
  | "ualabis"
  // Seña del turno ya cobrada (ADR-088): la agrega la hoja, no es un tender.
  | "sena"
  // H160 (ADR-179): cheque y e-cheq del cliente (entran a la cartera de
  // Tesorería) y efectivo en dólares con la cotización del día.
  | "cheque"
  | "echeq"
  | "cash_usd";

export type TenderChannel = "manual" | "qr" | "link" | "point";

// Cómo se completa el cobro:
//  - cash: efectivo con recibido y vuelto.
//  - direct: se registra tal cual (transferencia).
//  - card: tarjeta manual (débito o crédito con cuotas).
//  - terminal: terminal de la marca sin integración (se cobra en el equipo y se
//    registra como débito/crédito).
//  - qr: QrCheckoutModal (QR o link del proveedor).
//  - point: PointCheckoutModal (la terminal recibe la orden por API).
//  - store_credit / account: saldo a favor o cuenta corriente del cliente.
//  - cheque: datos del cheque o e-cheq (H160), entra a la cartera.
//  - cash_usd: dólares recibidos con la cotización y el vuelto en pesos (H160).
export type TenderFlow =
  | "cash"
  | "direct"
  | "card"
  | "terminal"
  | "qr"
  | "point"
  | "store_credit"
  | "account"
  | "cheque"
  | "cash_usd";

export type TenderGroupKey =
  | "cash"
  | "transfer"
  | "card"
  | "mercadopago"
  | "payway"
  | "getnet"
  | "nave"
  | "fiserv"
  | "wallets"
  | "cheque"
  | "customer";

export type QrProviderKey =
  | "mercadopago"
  | "mobbex"
  | "modo"
  | "pagos360"
  | "payway"
  | "getnet"
  | "nave"
  | "gocuotas"
  | "directo"
  | "ualabis"
  | "viumi"
  | "talo"
  | "dlocalgo"
  // Cupón Rapipago / Pago Fácil de Mercado Pago (ADR-180).
  | "mp_cupon";
export type PointProviderKey = "mercadopago_point" | "nave_point" | "fiserv_point";

export interface TenderDef {
  /** Id estable "marca:canal" (se usa en pos_layout.payments). */
  id: string;
  group: TenderGroupKey;
  brand: string;
  brandLabel: string;
  channel: TenderChannel;
  /** Rótulo corto del botón dentro de su grupo ("QR", "Link", "Point"…). */
  label: string;
  /** Método de la venta. null = lo decide el cobro (débito/crédito). */
  method: SaleMethod | null;
  /** payment_providers.key que el negocio tiene que tener habilitado. */
  provider: string | null;
  /** Proveedor cuya conexión (config.connected) se exige. */
  connection: string | null;
  /** Feature de plan (espejo del server). */
  featureKey: string | null;
  logo: string | null;
  flow: TenderFlow;
  qrProvider?: QrProviderKey;
  pointProvider?: PointProviderKey;
  /** Ayuda corta debajo del rótulo. */
  hint?: string;
  /** Rótulo de una palabra para los botones compactos ("Posnet"). */
  shortLabel?: string;
  /**
   * Getnet (ADR-069): juego de credenciales que exige el canal. QR y link
   * hosted usan Web Checkout; el checkout propio, Checkout API.
   */
  connectionSlot?: "web_checkout" | "checkout_api";
  /** QR / link del checkout PROPIO de NinjaPos (/pagar) en vez del hosted. */
  qrMode?: "own";
  /** Exige un número de operación (viaja como reference del pago). */
  requiresReference?: boolean;
  /**
   * Ayuda bajo el número de operación ({monto} = total a cobrar). Sin ella:
   * "Cobrá {monto} en el portal de {marca}...".
   */
  referenceHelp?: string;
  /** Monto mínimo que acepta el proveedor. */
  minAmount?: number;
  /**
   * Respaldo manual de un proveedor con API: sólo se ofrece mientras su
   * conexión (provider) NO esté conectada (Directo, ADR-041).
   */
  manualFallback?: boolean;
  /**
   * Tarjeta con terminal integrada de la caja (ADR-053): el monto va a la
   * terminal y el cupón vuelve solo. Sólo en el tender sintético "card:terminal".
   */
  integrated?: IntegratedTenderInfo;
}

export interface IntegratedTenderInfo {
  terminalId: string;
  /** Nombre de la terminal en el registro ("Pinpad caja 1"). */
  label: string;
  /** Marca adquirente (payway, fiserv, getnet). */
  providerKey: string;
  /** El protocolo pide elegir la marca de la tarjeta antes de mandar. */
  requiresBrand: boolean;
  /** Simulador: cobros de prueba. */
  simulated: boolean;
}

export const INTEGRATED_CARD_TENDER_ID = "card:terminal";

/**
 * Tender "Tarjeta en terminal" a partir de "Tarjeta en posnet": mismo grupo y
 * planes, con la terminal integrada de la caja. Se ofrece primero; el
 * posnet manual queda como respaldo.
 */
export function integratedCardTender<T extends TenderDef>(card: T, info: IntegratedTenderInfo): T {
  return {
    ...card,
    id: INTEGRATED_CARD_TENDER_ID,
    brandLabel: "Tarjeta en terminal",
    label: "Tarjeta en terminal",
    logo: paymentIcon(info.providerKey) ?? card.logo,
    hint: info.simulated ? `${info.label} (simulador)` : `Cobra ${info.label} y completa el cupón`,
    integrated: info,
  };
}

// Isotipos oficiales: misma fuente que la configuración de medios de pago
// (lib/payments/logos). Las tarjetas usan sus logos de red.
const icon = (k: string) => paymentIcon(k) ?? "";
const LOGO = {
  cash: icon("cash"),
  transfer: icon("transfer"),
  mercadopago: icon("mercadopago"),
  payway: icon("payway"),
  getnet: icon("getnet"),
  nave: icon("nave"),
  modo: icon("modo"),
  mobbex: icon("mobbex"),
  pagos360: icon("pagos360"),
  gocuotas: icon("gocuotas"),
  directo: icon("directo"),
  ualabis: icon("ualabis"),
  // Viumi (ADR-173): sin isotipo oficial (null = respaldo genérico; el logo
  // horizontal sí está, ver lib/payments/logos).
  viumi: paymentIcon("viumi"),
  talo: icon("talo"),
  dlocalgo: icon("dlocalgo"),
  mp_cupon: icon("mercadopago"),
  clover: icon("fiserv_point"),
} as const;

// Proveedores que habilitan la tarjeta manual (débito/crédito con posnet
// propio o terminal sin integrar). Espejo de los providers de débito/crédito
// que usaba PaymentModal.
export const CARD_PROVIDERS = [
  "mercadopago_point",
  "payway",
  "payway_point",
  "getnet",
  "getnet_point",
  "nave_point",
  "fiserv",
  "fiserv_point",
  "mobbex",
] as const;

function qr(
  brand: QrProviderKey,
  brandLabel: string,
  group: TenderGroupKey,
  channel: "qr" | "link",
  hint?: string,
): TenderDef {
  return {
    id: `${brand}:${channel}`,
    group,
    brand,
    brandLabel,
    channel,
    label: channel === "qr" ? "QR" : "Link",
    method: "qr",
    provider: brand,
    connection: brand,
    featureKey: providerFeature(brand),
    logo: LOGO[brand],
    flow: "qr",
    qrProvider: brand,
    hint,
  };
}

export const TENDERS: TenderDef[] = [
  {
    id: "cash",
    group: "cash",
    brand: "cash",
    brandLabel: "Efectivo",
    channel: "manual",
    label: "Efectivo",
    method: "cash",
    provider: "cash",
    connection: null,
    featureKey: null,
    logo: LOGO.cash,
    flow: "cash",
  },
  {
    id: "transfer",
    group: "transfer",
    brand: "transfer",
    brandLabel: "Transferencia",
    channel: "manual",
    label: "Transferencia",
    method: "transfer",
    provider: "transfer",
    connection: null,
    featureKey: null,
    logo: LOGO.transfer,
    flow: "direct",
  },
  {
    // Talo (ADR-175): transferencia con CVU y alias únicos por venta. La venta
    // se cierra sola cuando Talo confirma el pago (no hace falta comprobante).
    ...qr("talo", "Talo", "transfer", "link", "CVU único, se confirma solo"),
    label: "Transferencia",
  },
  {
    // Tarjeta en posnet: terminal NO integrada. Se elige la entidad, el tipo
    // (débito/crédito, con cuotas) y se cargan los datos del cupón. El pago
    // se registra como debit/credit según lo elegido (method null = lo decide
    // el cobro). Reemplaza a "card:debit" / "card:credit" (ver LEGACY_TENDER_IDS).
    id: "card",
    group: "card",
    brand: "card",
    brandLabel: "Tarjeta en posnet",
    channel: "manual",
    label: "Tarjeta en posnet",
    shortLabel: "Posnet",
    method: null,
    provider: null,
    connection: null,
    featureKey: null,
    logo: null,
    flow: "card",
    hint: "Posnet sin integrar: cargás el cupón",
  },
  qr("mercadopago", "Mercado Pago", "mercadopago", "qr", "Billeteras y tarjetas"),
  qr("mercadopago", "Mercado Pago", "mercadopago", "link", "Para mandar por mensaje"),
  {
    id: "mercadopago:point",
    group: "mercadopago",
    brand: "mercadopago",
    brandLabel: "Mercado Pago",
    channel: "point",
    label: "Point",
    method: null,
    provider: "mercadopago_point",
    connection: "mercadopago",
    featureKey: providerFeature("mercadopago_point"),
    logo: LOGO.mercadopago,
    flow: "point",
    pointProvider: "mercadopago_point",
    hint: "Lector conectado",
  },
  // Cupón Rapipago / Pago Fácil (ADR-180): canal de la conexión de Mercado
  // Pago con su propia feature. Para cobrar a distancia y dejar en espera: el
  // cliente paga en efectivo días después.
  {
    ...qr("mp_cupon", "Mercado Pago", "mercadopago", "link", "Paga en efectivo, a distancia"),
    id: "mercadopago:cupon",
    brand: "mercadopago",
    label: "Cupón Rapipago / Pago Fácil",
    shortLabel: "Cupón",
    provider: "mercadopago",
    connection: "mercadopago",
  },
  qr("payway", "Payway", "payway", "qr", "Checkout de la tienda"),
  qr("payway", "Payway", "payway", "link", "Para mandar por mensaje"),
  {
    id: "payway:point",
    group: "payway",
    brand: "payway",
    brandLabel: "Payway",
    channel: "point",
    label: "Point",
    method: null,
    provider: "payway_point",
    connection: null,
    featureKey: providerFeature("payway_point"),
    logo: LOGO.payway,
    flow: "terminal",
    hint: "Cobrás en la terminal",
  },
  { ...qr("getnet", "Getnet", "getnet", "qr", "Checkout Getnet"), connectionSlot: "web_checkout" },
  { ...qr("getnet", "Getnet", "getnet", "link", "Para mandar por mensaje"), connectionSlot: "web_checkout" },
  {
    // Checkout propio con la Checkout API (ADR-069): link + QR a /pagar con la
    // marca del negocio y sus planes de cuotas, como Payway.
    ...qr("getnet", "Getnet", "getnet", "link", "Tu checkout con tu marca y tus cuotas"),
    id: "getnet:own",
    label: "Link (checkout propio)",
    // Feature propia (gating real en las Edges getnet y getnet_checkout).
    featureKey: "getnet_checkout_propio",
    connectionSlot: "checkout_api",
    qrMode: "own",
  },
  qr("nave", "Nave", "nave", "qr", "QR interoperable"),
  qr("nave", "Nave", "nave", "link", "Para mandar por mensaje"),
  {
    id: "nave:point",
    group: "nave",
    brand: "nave",
    brandLabel: "Nave",
    channel: "point",
    label: "Point",
    method: null,
    provider: "nave_point",
    connection: "nave",
    featureKey: providerFeature("nave_point"),
    logo: LOGO.nave,
    flow: "point",
    pointProvider: "nave_point",
    hint: "Terminal Nave",
  },
  {
    // Clover Point (ADR-047): terminal Clover de Fiserv por Cloud Pay Display.
    // Usa la conexión de la marca Fiserv (fila `fiserv`).
    id: "fiserv:point",
    group: "fiserv",
    brand: "fiserv",
    brandLabel: "Clover",
    channel: "point",
    label: "Point",
    method: null,
    provider: "fiserv_point",
    connection: "fiserv",
    featureKey: providerFeature("fiserv_point"),
    logo: LOGO.clover,
    flow: "point",
    pointProvider: "fiserv_point",
    hint: "Terminal Clover",
  },
  qr("modo", "MODO", "wallets", "qr", "App de los bancos"),
  qr("mobbex", "Mobbex", "wallets", "qr"),
  qr("mobbex", "Mobbex", "wallets", "link"),
  qr("pagos360", "Pagos360", "wallets", "link", "Link de pago"),
  // GO Cuotas (ADR-033): checkout Redirect como QR + link; desde $1.500.
  { ...qr("gocuotas", "GO Cuotas", "wallets", "qr", "Cuotas con débito"), minAmount: 1500 },
  { ...qr("gocuotas", "GO Cuotas", "wallets", "link", "Cuotas con débito"), minAmount: 1500 },
  // Directo (ADR-041): con la API conectada, QR + link de la orden de
  // Directo; sin conexión, respaldo manual (ADR-034): se cobra en el portal de
  // Directo y acá se registra el número de operación.
  qr("directo", "Directo", "wallets", "qr", "Crédito sin tarjeta"),
  qr("directo", "Directo", "wallets", "link", "Crédito sin tarjeta"),
  {
    id: "directo",
    group: "wallets",
    brand: "directo",
    brandLabel: "Directo",
    channel: "manual",
    label: "Crédito",
    method: "directo",
    provider: "directo",
    connection: null,
    featureKey: providerFeature("directo"),
    logo: LOGO.directo,
    flow: "direct",
    hint: "Con número de operación",
    requiresReference: true,
    manualFallback: true,
  },
  // Ualá Bis (ADR-143): con la API conectada, link de pago y QR del checkout
  // de Ualá (desde $25). El registro manual cubre lo que no tiene API (QR de
  // Ualá, POS Mini / Pro, Tap en tu celu) y se ofrece siempre: no es respaldo.
  { ...qr("ualabis", "Ualá Bis", "wallets", "link", "Link de pago con tarjeta"), minAmount: 25 },
  { ...qr("ualabis", "Ualá Bis", "wallets", "qr", "Tarjeta desde el celular"), minAmount: 25 },
  {
    id: "ualabis",
    group: "wallets",
    brand: "ualabis",
    brandLabel: "Ualá Bis",
    channel: "manual",
    label: "QR, POS o Tap",
    method: "ualabis",
    provider: "ualabis",
    connection: null,
    featureKey: providerFeature("ualabis"),
    logo: LOGO.ualabis,
    flow: "direct",
    hint: "Con número de operación",
    requiresReference: true,
    referenceHelp:
      "Cobrá {monto} con el QR, el POS o Tap en tu celu de Ualá Bis y cargá el número de operación que te muestra la app.",
  },
  // Viumi (ADR-173): link de pago y QR del checkout de Viumi (Banco Macro).
  // Sólo con la API conectada; no hay registro manual.
  { ...qr("viumi", "Viumi", "wallets", "link", "Link de pago con tarjeta"), minAmount: 1 },
  { ...qr("viumi", "Viumi", "wallets", "qr", "Tarjeta desde el celular"), minAmount: 1 },
  // dLocal Go (ADR-180): link de pago y QR del checkout de dLocal Go.
  { ...qr("dlocalgo", "dLocal Go", "wallets", "link", "Link de pago con tarjeta"), minAmount: 1 },
  { ...qr("dlocalgo", "dLocal Go", "wallets", "qr", "Tarjeta desde el celular"), minAmount: 1 },
  {
    // H160 (ADR-179): efectivo en dólares (feature efectivo_usd).
    id: "cash_usd",
    group: "cash",
    brand: "cash_usd",
    brandLabel: "Dólares",
    channel: "manual",
    label: "Dólares",
    method: "cash_usd",
    provider: null,
    connection: null,
    featureKey: "efectivo_usd",
    logo: null,
    flow: "cash_usd",
    hint: "Cotización del día, vuelto en pesos",
  },
  {
    // H160 (ADR-179): cheque y e-cheq del cliente, a la cartera de Tesorería.
    id: "cheque",
    group: "cheque",
    brand: "cheque",
    brandLabel: "Cheque",
    channel: "manual",
    label: "Cheque",
    method: "cheque",
    provider: null,
    connection: null,
    featureKey: "tesoreria",
    logo: null,
    flow: "cheque",
    hint: "Entra a la cartera",
  },
  {
    id: "echeq",
    group: "cheque",
    brand: "echeq",
    brandLabel: "E-cheq",
    channel: "manual",
    label: "E-cheq",
    method: "echeq",
    provider: null,
    connection: null,
    featureKey: "tesoreria",
    logo: null,
    flow: "cheque",
    hint: "Entra a la cartera",
  },
  {
    id: "store_credit",
    group: "customer",
    brand: "store_credit",
    brandLabel: "Vale",
    channel: "manual",
    label: "Vale",
    method: "store_credit",
    provider: null,
    connection: null,
    featureKey: null,
    logo: null,
    flow: "store_credit",
    hint: "Saldo a favor",
  },
  {
    id: "account",
    group: "customer",
    brand: "account",
    brandLabel: "Cuenta corriente",
    channel: "manual",
    label: "Cuenta corriente",
    method: "account",
    provider: null,
    connection: null,
    featureKey: "cuenta_corriente",
    logo: null,
    flow: "account",
    hint: "Fiado",
  },
];

export const TENDER_GROUPS: { key: TenderGroupKey; label: string }[] = [
  { key: "cash", label: "Efectivo" },
  { key: "transfer", label: "Transferencia" },
  { key: "card", label: "Tarjeta en posnet" },
  { key: "mercadopago", label: "Mercado Pago" },
  { key: "payway", label: "Payway" },
  { key: "getnet", label: "Getnet" },
  { key: "nave", label: "Nave" },
  { key: "fiserv", label: "Clover" },
  { key: "wallets", label: "Billeteras y links" },
  { key: "cheque", label: "Cheques" },
  { key: "customer", label: "Cuenta del cliente" },
];

export const TENDER_BY_ID: Record<string, TenderDef> = Object.fromEntries(
  TENDERS.map((t) => [t.id, t]),
);

// ── Disponibilidad ────────────────────────────────────────────────────────────

export interface ProviderStatus {
  provider_key: string;
  enabled: boolean;
  connected: boolean;
  /** Getnet (ADR-069): slots cargados. Sin flags, `connected` = Web Checkout. */
  web_checkout_connected?: boolean;
  checkout_api_connected?: boolean;
  /**
   * Getnet (ADR-069 adenda): checkout propio habilitado (flag PCI que expone
   * la Edge). Sin él, "Link (checkout propio)" no aparece.
   */
  own_checkout_enabled?: boolean;
  surcharge_pct?: number;
  /** config.plan_mode del medio: "global" = recargo único. */
  plan_mode?: string | null;
  /**
   * PAY-18: config.fallback del medio. Id del tender (o payment_providers.key)
   * que la hoja sugiere primero cuando este proveedor no responde.
   */
  fallback?: string | null;
}

// Medios con checkout propio: medio y cuotas se resuelven en su pantalla, así
// que el recargo plano del medio se suma siempre al monto del QR / link.
// Espejo del criterio de QrCheckoutModal.
export const QR_SELF_MANAGED = new Set(["modo", "pagos360", "payway", "getnet", "nave", "gocuotas", "directo", "ualabis", "viumi", "talo", "dlocalgo", "mp_cupon"]);

export interface TenderContext {
  /** Todas las filas de tenant_payment_methods (habilitadas o no). */
  providers: ProviderStatus[] | undefined;
  /** gating.features. undefined = cargando → optimista (el server corta igual). */
  features: Record<string, boolean> | undefined;
  hasCustomer: boolean;
  storeCreditBalance: number;
}

export interface ResolvedTender extends TenderDef {
  /** % de recargo del medio (tenant_payment_methods.surcharge_pct). */
  surchargePct: number;
  /**
   * % que el modal del QR / link va a sumar solo (checkout propio o recargo
   * único). Sólo para mostrarlo antes de generar: la hoja NO lo suma.
   */
  qrSurchargePct: number;
  /**
   * PAY-18: medio de respaldo sugerido si este cobro electrónico falla por el
   * proveedor (`provider_down`). Sólo un tender usable de otra conexión y con
   * su plan confirmado; null = sin respaldo.
   */
  fallbackTenderId?: string | null;
}

function featureAllowed(key: string | null, features: Record<string, boolean> | undefined) {
  if (!key) return true;
  if (!features) return true;
  return features[key] === true;
}

/** ¿El tender se puede usar con la config del negocio? (sin preferencias). */
export function tenderReady(t: TenderDef, ctx: TenderContext): boolean {
  const rows = ctx.providers ?? [];
  const byKey = new Map(rows.map((r) => [r.provider_key, r]));
  // Efectivo y transferencia sin fila cuentan como habilitados (lib/payments/defaults).
  const enabled = { has: (key: string) => isProviderEnabled(key, byKey.get(key)) };
  const connected = (key: string) => rows.some((r) => r.provider_key === key && r.connected);
  // Getnet: el canal exige su juego de credenciales (una conexión vieja sin
  // flags sólo tenía Web Checkout). El checkout propio, además, el flag PCI.
  const slotConnected = (key: string, slot: "web_checkout" | "checkout_api") =>
    rows.some(
      (r) =>
        r.provider_key === key &&
        (slot === "checkout_api"
          ? r.checkout_api_connected === true && r.own_checkout_enabled === true
          : (r.web_checkout_connected ?? (r.checkout_api_connected === undefined ? r.connected : false)) === true),
    );
  // Sin ninguna configuración: sólo los medios manuales básicos (como antes).
  const noConfig = !rows.some((r) => r.enabled);

  if (!featureAllowed(t.featureKey, ctx.features)) return false;

  switch (t.flow) {
    case "cash":
    case "direct":
      // Respaldo manual: desaparece cuando el proveedor está conectado por API.
      if (t.manualFallback && connected(t.provider ?? "")) return false;
      // Sin configuración sólo se ofrecen efectivo y transferencia.
      return (noConfig && !t.requiresReference) || enabled.has(t.provider ?? "");
    case "card":
      return (
        noConfig ||
        CARD_PROVIDERS.some(
          (p) => enabled.has(p) && featureAllowed(providerFeature(p), ctx.features),
        )
      );
    case "terminal":
      return enabled.has(t.provider ?? "");
    case "qr":
    case "point":
      if (t.connectionSlot) {
        return enabled.has(t.provider ?? "") && slotConnected(t.connection ?? t.provider ?? "", t.connectionSlot);
      }
      return enabled.has(t.provider ?? "") && connected(t.connection ?? t.provider ?? "");
    case "store_credit":
      return ctx.hasCustomer && ctx.storeCreditBalance > 0;
    case "account":
      return ctx.hasCustomer;
    case "cheque":
    case "cash_usd":
      // H160: sólo con la feature confirmada (no se anticipa mientras carga).
      return Boolean(t.featureKey && ctx.features?.[t.featureKey] === true);
  }
}

/** Tenders utilizables, en el orden del registro. */
export function resolveTenders(ctx: TenderContext): ResolvedTender[] {
  const pct = new Map(
    (ctx.providers ?? []).map((r) => [r.provider_key, Number(r.surcharge_pct) || 0]),
  );
  const globalMode = new Set(
    (ctx.providers ?? []).filter((r) => r.plan_mode === "global").map((r) => r.provider_key),
  );
  const ready = TENDERS.filter((t) => tenderReady(t, ctx));
  return ready.map((t) => ({
    ...t,
    fallbackTenderId: t.flow === "qr" || t.flow === "point" ? configuredFallback(t, ready, ctx) : null,
    // Recargo global del medio: sólo efectivo y transferencia (los QR lo
    // aplica su propio modal; las tarjetas usan planes de cuotas).
    surchargePct:
      (t.flow === "cash" || t.flow === "direct") && !t.requiresReference
        ? (pct.get(t.provider ?? "") ?? 0)
        : 0,
    qrSurchargePct:
      t.flow === "qr" && t.qrProvider && (QR_SELF_MANAGED.has(t.qrProvider) || globalMode.has(t.qrProvider))
        ? (pct.get(t.qrProvider) ?? 0)
        : 0,
  }));
}

// ── Medio de respaldo (PAY-18) ───────────────────────────────────────────────
//
// El dueño elige, en la conexión de un proveedor, otro medio para cuando ese
// proveedor no responde. Se guarda en tenant_payment_methods.config.fallback
// de la fila de la conexión (FLAG-OPERATIVO, sin migración). Es sólo una
// sugerencia en la hoja de cobro: nunca se cobra solo con el respaldo (evita
// el doble cobro) y el trigger de `payments` sigue gateando el medio elegido.

/** Fila de tenant_payment_methods donde vive el respaldo de un tender. */
export function fallbackOwnerKey(t: Pick<TenderDef, "connection" | "provider">): string | null {
  return t.connection ?? t.provider ?? null;
}

/** Lee config.fallback (string no vacío) de la config de un medio. */
export function readFallbackConfig(config: unknown): string | null {
  const v = (config as { fallback?: unknown } | null | undefined)?.fallback;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

// Plan confirmado (estricto): mientras el gating carga no se sugiere nada.
function fallbackPlanOk(t: TenderDef, features: Record<string, boolean> | undefined): boolean {
  const keys = [t.featureKey, t.provider ? providerFeature(t.provider) : null].filter(
    (k): k is string => Boolean(k),
  );
  return keys.every((k) => features?.[k] === true);
}

// Un respaldo de la MISMA conexión caería con el proveedor: no sirve.
function sameOwner(t: TenderDef, owner: string): boolean {
  return fallbackOwnerKey(t) === owner || t.provider === owner;
}

/**
 * Resuelve el respaldo guardado (`value`) contra los tenders usables. Acepta
 * el id del tender ("cash", "mercadopago:qr") o una payment_providers.key
 * (primer tender usable de ese proveedor). Apagado, sin plan o de la misma
 * conexión → null.
 */
export function resolveFallbackTender<T extends TenderDef>(
  value: string | null | undefined,
  owner: string,
  ready: T[],
  features: Record<string, boolean> | undefined,
): T | null {
  if (!value) return null;
  const pool = ready.filter((t) => !sameOwner(t, owner) && fallbackPlanOk(t, features));
  const id = normalizeTenderId(value);
  return pool.find((t) => t.id === id) ?? pool.find((t) => t.provider === value) ?? null;
}

function configuredFallback(t: TenderDef, ready: TenderDef[], ctx: TenderContext): string | null {
  const owner = fallbackOwnerKey(t);
  if (!owner) return null;
  const rows = ctx.providers ?? [];
  const value =
    rows.find((r) => r.provider_key === owner)?.fallback ??
    (t.provider ? rows.find((r) => r.provider_key === t.provider)?.fallback : null) ??
    null;
  return resolveFallbackTender(value, owner, ready, ctx.features)?.id ?? null;
}

/** Rótulo de un tender fuera de su grupo ("Efectivo", "Mercado Pago QR"). */
export function tenderFullLabel(t: Pick<TenderDef, "group" | "label" | "brandLabel">): string {
  return t.label === t.brandLabel ||
    t.group === "cash" ||
    t.group === "transfer" ||
    t.group === "card" ||
    t.group === "customer"
    ? t.label
    : `${t.brandLabel} ${t.label}`;
}

/**
 * Medios que se pueden elegir como respaldo de la conexión `owner` en
 * Configuración: habilitados, conectados, con el plan confirmado y de otra
 * conexión. No entran los que dependen del cliente (vale, cuenta corriente).
 */
export function fallbackOptions(
  owner: string,
  providers: ProviderStatus[] | undefined,
  features: Record<string, boolean> | undefined,
): TenderDef[] {
  const ctx: TenderContext = { providers, features, hasCustomer: false, storeCreditBalance: 0 };
  return TENDERS.filter(
    (t) => t.group !== "customer" && tenderReady(t, ctx) && !sameOwner(t, owner) && fallbackPlanOk(t, features),
  );
}

// ── Preferencias del negocio (pos_layout.payments) ───────────────────────────

export interface TenderPrefs {
  /** Orden de grupos (TenderGroupKey). Los no listados van después. */
  order?: string[];
  /** Ids de tenders ocultos. Sólo ocultan: nunca habilitan. */
  hidden?: string[];
  /** Ids de tenders fijados en el carrito (acceso de un toque). */
  pinned?: string[];
}

// Ids viejos guardados en pos_layout.payments / checkout que hoy son otro
// tender (la tarjeta manual era dos accesos: débito y crédito).
const LEGACY_TENDER_IDS: Record<string, string> = { "card:debit": "card", "card:credit": "card" };

/** Id vigente de un tender (traduce ids viejos guardados en el diseño). */
export function normalizeTenderId(id: string): string {
  return LEGACY_TENDER_IDS[id] ?? id;
}

function normalizeIds(ids: string[] | undefined): string[] {
  return Array.from(new Set((ids ?? []).map(normalizeTenderId)));
}

/**
 * Medios manuales de la hoja de cobro (efectivo, transferencia y tarjeta en
 * posnet sin integrar): van juntos en una fila de botones compactos.
 */
export const MANUAL_TENDER_IDS = ["cash", "transfer", "card"] as const;

export function isManualTender(t: Pick<TenderDef, "id">): boolean {
  return (MANUAL_TENDER_IDS as readonly string[]).includes(t.id);
}

export interface TenderSection {
  key: TenderGroupKey;
  label: string;
  tenders: ResolvedTender[];
}

export function groupTenders(tenders: ResolvedTender[], prefs: TenderPrefs = {}): TenderSection[] {
  const hidden = new Set(normalizeIds(prefs.hidden));
  const visible = tenders.filter((t) => !hidden.has(t.id));
  const order = prefs.order ?? [];
  const rank = (k: string) => {
    const i = order.indexOf(k);
    return i === -1 ? order.length + TENDER_GROUPS.findIndex((g) => g.key === k) : i;
  };
  return TENDER_GROUPS.map((g) => ({
    key: g.key,
    label: g.label,
    tenders: visible.filter((t) => t.group === g.key),
  }))
    .filter((s) => s.tenders.length > 0)
    .sort((a, b) => rank(a.key) - rank(b.key));
}

/**
 * Tenders fijados en el carrito. Si el negocio no eligió, se fija efectivo y
 * el primer cobro electrónico disponible (máximo 3).
 */
export function pinnedTenders(tenders: ResolvedTender[], prefs: TenderPrefs = {}): ResolvedTender[] {
  const hidden = new Set(normalizeIds(prefs.hidden));
  const usable = tenders.filter((t) => !hidden.has(t.id));
  const byId = new Map(usable.map((t) => [t.id, t]));
  if (prefs.pinned && prefs.pinned.length > 0) {
    return normalizeIds(prefs.pinned)
      .map((id) => byId.get(id))
      .filter((t): t is ResolvedTender => Boolean(t))
      .slice(0, 3);
  }
  const out: ResolvedTender[] = [];
  const cash = byId.get("cash");
  if (cash) out.push(cash);
  const electronic = usable.find((t) => t.flow === "qr" || t.flow === "point");
  if (electronic) out.push(electronic);
  const card = usable.find((t) => t.flow === "card");
  if (card && out.length < 3) out.push(card);
  return out;
}

/**
 * Agrupa una lista de tenders por marca, en el orden de aparición. Las marcas
 * con más de un canal (p. ej. GO Cuotas QR + Link, Directo con API, Mobbex)
 * se muestran como una fila con canales; las de un solo canal, como tile.
 */
export function brandRuns<T extends Pick<TenderDef, "brand">>(tenders: T[]): T[][] {
  const runs = new Map<string, T[]>();
  for (const t of tenders) {
    const run = runs.get(t.brand);
    if (run) run.push(t);
    else runs.set(t.brand, [t]);
  }
  return Array.from(runs.values());
}

// ── Selector de la hoja de cobro (pos_layout.checkout) ───────────────────────

export interface CheckoutPickerPrefs {
  /** Ids de tenders fijados arriba de todo. */
  favorites?: string[];
  /** Grupos que no se muestran en el selector. */
  hiddenGroups?: string[];
  /**
   * PAY-18: respaldo sugerido tras la caída de un proveedor. Va primero, en su
   * propia sección, si el tender está visible (nunca habilita uno oculto).
   */
  suggested?: string | null;
}

export type CheckoutSectionKey = TenderGroupKey | "favorites" | "suggested";

export interface CheckoutSection {
  key: CheckoutSectionKey;
  label: string;
  tenders: ResolvedTender[];
}

/**
 * Secciones del selector de la hoja de cobro: "Favoritos" primero (en el orden
 * elegido) y después los grupos visibles, sin repetir los favoritos. Ocultar
 * grupos nunca deja la hoja vacía: si no queda nada, se ignora.
 */
export function checkoutSections(
  tenders: ResolvedTender[],
  prefs: TenderPrefs = {},
  picker: CheckoutPickerPrefs = {},
): CheckoutSection[] {
  const base = groupTenders(tenders, prefs);
  const byId = new Map(base.flatMap((s) => s.tenders).map((t) => [t.id, t]));
  const suggested = picker.suggested ? (byId.get(normalizeTenderId(picker.suggested)) ?? null) : null;
  const favs = normalizeIds(picker.favorites)
    .map((id) => byId.get(id))
    .filter((t): t is ResolvedTender => Boolean(t) && t !== suggested);
  const taken = new Set([...favs.map((t) => t.id), ...(suggested ? [suggested.id] : [])]);
  const hidden = new Set(picker.hiddenGroups ?? []);
  const build = (hide: boolean): CheckoutSection[] => {
    const rest = base
      .filter((s) => !hide || !hidden.has(s.key))
      .map((s) => ({ ...s, tenders: s.tenders.filter((t) => !taken.has(t.id)) }))
      .filter((s) => s.tenders.length > 0);
    const head: CheckoutSection[] = [
      ...(suggested ? [{ key: "suggested" as const, label: "Respaldo sugerido", tenders: [suggested] }] : []),
      ...(favs.length > 0 ? [{ key: "favorites" as const, label: "Favoritos", tenders: favs }] : []),
    ];
    return [...head, ...rest];
  };
  const out = build(true);
  return out.some((s) => s.key !== "suggested") ? out : build(false);
}
