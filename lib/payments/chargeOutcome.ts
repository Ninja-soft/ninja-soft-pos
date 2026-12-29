// =============================================================================
// PAY-13 · Resultado unificado de un cobro electrónico (QR / link / Point).
//
// Cada modal de cobro (QrCheckoutModal, PointCheckoutModal) resolvía los
// errores y rechazos de su proveedor por su cuenta. `toChargeOutcome` traduce
// la respuesta de la Edge (estado del poll o código de error al crear) a un
// resultado común:
//
//   - approved       → el pago se acreditó.
//   - pending        → el cobro sigue abierto.
//   - rejected       → el proveedor (o el cliente) no lo aceptó: rechazo,
//                      cancelación, vencimiento o monto/datos que no acepta.
//   - provider_down  → el proveedor no respondió o devolvió un error interno.
//   - config_error   → falta conectar, el plan no lo incluye, el medio está
//                      apagado o la terminal no corresponde.
//
// En `rejected` y `provider_down` la hoja ofrece "Probar otro medio"
// (`suggestFallback`). No hay reintento automático contra el proveedor:
// `canRetry` sólo dice si tiene sentido mostrar "Reintentar" al cajero.
// Los mensajes son para el cajero: nunca muestran el código crudo.
// =============================================================================
import { getnetSlotError } from "@/lib/payments/getnetSlots";
import { cuponErrorCopy } from "@/lib/payments/mpCupon";
import { directoErrorCopy } from "@/lib/payments/directo";

export type ChargeOutcomeKind = "approved" | "pending" | "rejected" | "provider_down" | "config_error";

export interface ChargeOutcome {
  kind: ChargeOutcomeKind;
  message: string;
  canRetry: boolean;
  suggestFallback: boolean;
}

/**
 * Respuesta de una Edge de cobro: el estado del poll (`status`, `reason`) o el
 * error al crear el cobro (`error`, `detail`, `httpStatus`).
 */
export interface EdgeChargeResponse {
  status?: string | null;
  reason?: string | null;
  error?: string | null;
  detail?: string | null;
  httpStatus?: number | null;
}

export interface ChargeOutcomeContext {
  /** Nombre del medio como lo ve el cajero (si no, el del catálogo interno). */
  providerName?: string;
  /**
   * Texto para un error del proveedor sin copy propio (p. ej. el de la
   * terminal: "¿Está encendida y en modo PDV?").
   */
  fallbackMessage?: string;
}

const POINT_PROVIDERS = new Set(["mercadopago_point", "nave_point", "fiserv_point"]);

const PROVIDER_NAME: Record<string, string> = {
  mercadopago: "Mercado Pago",
  mercadopago_point: "Mercado Point",
  nave_point: "Nave Point",
  fiserv_point: "Clover Point",
  mobbex: "Mobbex",
  modo: "MODO",
  pagos360: "Pagos360",
  payway: "Payway",
  getnet: "Getnet",
  nave: "Nave",
  gocuotas: "GO Cuotas",
  directo: "Directo",
  ualabis: "Ualá Bis",
  viumi: "Viumi",
  talo: "Talo",
  dlocalgo: "dLocal Go",
  mp_cupon: "Mercado Pago",
};

// Cuenta a conectar en Medios de pago (las terminales cuelgan de otra cuenta).
const PROVIDER_ACCOUNT: Record<string, string> = {
  mercadopago_point: "Mercado Pago",
  nave_point: "Nave",
  fiserv_point: "Fiserv",
};

// Motivos de baja que informan Nave y Clover para un cobro en la terminal.
const REASON_COPY: Record<string, string> = {
  device_busy: "La terminal Clover está ocupada con otra operación. Terminala y reintentá.",
  cancelled_on_device: "El cobro se canceló en la terminal.",
  clover_auth_failed: "Clover rechazó el token. Revisá la conexión de Fiserv en Medios de pago.",
  low_battery: "La terminal tiene poca batería (menos de 5%). Cargala y reintentá.",
  "low battery": "La terminal tiene poca batería (menos de 5%). Cargala y reintentá.",
  manual_disabled_by_user: "El cobro se canceló desde la terminal.",
  device_already_on_payment_flow: "La terminal está ocupada con otro cobro.",
  disabled_by_user_timeout: "La terminal no respondió a tiempo y el cobro se dio de baja.",
};

const APPROVED = new Set(["approved", "paid", "accredited"]);
const REJECTED = new Set(["rejected", "cancelled", "canceled", "expired", "failed", "refunded"]);

// Códigos de configuración del negocio (no se arreglan reintentando).
const CONFIG_CODES = new Set([
  "not_connected",
  "payment_method_not_allowed",
  "payment_method_disabled_in_store",
  "qr_pos_not_found",
  "qr_pos_not_configured",
  "web_checkout_not_connected",
  "checkout_api_not_connected",
  "checkout_api_unavailable",
  "mp_cupon_forbidden",
  "mp_cupon_method_unavailable",
  "directo_invalid_credentials",
  "directo_policy_required",
  "directo_invalid_plan",
  "directo_missing_fields",
  "directo_invalid_policy_product",
  "directo_invalid_base_url",
]);

// Terminal elegida que no sirve: el cajero puede elegir otra y reintentar.
const DEVICE_CODES = new Set(["invalid_device", "device_switched_to_pdv", "device_not_pdv", "device_not_found"]);

// El proveedor no aceptó este cobro (monto o datos del comprador).
const REJECTED_CODES = new Set([
  "payer_email_invalid",
  "payer_doc_invalid",
  "payer_name_invalid",
  "invalid_method",
  "mp_cupon_payer_rejected",
  "mp_cupon_amount_rejected",
  "mp_cupon_amount_above_max",
  "mp_cupon_amount_below_min",
  "directo_buyer_required",
  "directo_sex_required",
  "directo_invalid_person",
  "directo_rejected",
  "directo_no_installments",
  "directo_invalid_request",
]);

// Errores de red del cliente de Supabase (la Edge ni llegó a responder).
const NETWORK_CODES = new Set(["Failed to fetch", "FunctionsFetchError", "FunctionsRelayError", "network_error"]);

function kindOfCode(code: string, httpStatus: number | null | undefined): ChargeOutcomeKind {
  if (CONFIG_CODES.has(code) || DEVICE_CODES.has(code) || code.startsWith("terminal_")) return "config_error";
  if (/_(auth_failed|no_token)$/.test(code)) return "config_error";
  if (REJECTED_CODES.has(code) || /_(min|max)_amount$/.test(code)) return "rejected";
  if (httpStatus != null && httpStatus >= 400 && httpStatus < 500 && !code) return "config_error";
  return "provider_down";
}

function nameFor(provider: string, ctx?: ChargeOutcomeContext): string {
  return ctx?.providerName || PROVIDER_NAME[provider] || "el medio de pago";
}

/** Copy de un código de error al crear el cobro (null = sin copy propio). */
function codeCopy(code: string, provider: string, name: string, detail?: string | null): string | null {
  // Getnet (ADR-065): la Edge manda un diagnóstico legible y sin secretos.
  if (code === "getnet_no_token" && detail) {
    return `Getnet no aceptó las credenciales. ${detail} Probalas en Configuración → Medios de pago → Getnet.`;
  }
  if (code === "getnet_error" && detail) return `Getnet no pudo crear el cobro: ${detail}`;
  // Getnet (ADR-069): credenciales del juego equivocado o checkout propio apagado.
  const slotMsg = getnetSlotError(code);
  if (slotMsg) return slotMsg;
  // Cupón Rapipago / Pago Fácil (ADR-180).
  const cuponMsg = cuponErrorCopy(code);
  if (cuponMsg) return cuponMsg;
  // Directo (ADR-181).
  const directoMsg = directoErrorCopy(code);
  if (directoMsg) return directoMsg;
  if (code.startsWith("terminal_")) {
    return "Esa terminal no está disponible para esta sucursal. Revisala en Configuración → Terminales.";
  }
  const account = PROVIDER_ACCOUNT[provider];
  switch (code) {
    case "payment_method_disabled_in_store":
      return `${name} está apagado en esta sucursal o caja (Configuración → Medios de pago).`;
    case "not_connected":
      return account
        ? `Conectá tu cuenta de ${account} en Configuración → Medios de pago.`
        : `Conectá ${name} en Configuración → Medios de pago.`;
    case "payment_method_not_allowed":
      return `Tu plan no incluye ${name}. Mejorá tu plan para cobrar con este medio.`;
    case "invalid_device":
      return "Esa terminal no está en tu cuenta. Elegí otra o revisá la conexión.";
    case "device_switched_to_pdv":
      return "El lector estaba en modo normal y ya lo pasamos a modo PDV. Apagalo y prendelo (Mercado Pago lo pide para tomar el modo) y tocá Reintentar.";
    case "device_not_pdv":
      return "El lector está en modo normal y tiene que estar en modo PDV para recibir cobros del POS. Pedile al dueño o encargado que lo cambie (o desde la app de Mercado Pago: Point › Configuración › Modo de uso › PDV) y reinicialo.";
    case "device_not_found":
      return "Ese lector no aparece en la cuenta de Mercado Pago conectada. Revisá que esté vinculado a la misma cuenta (app de Mercado Pago › Point).";
    case "modo_no_token":
      return "MODO rechazó las credenciales del comercio (Username/Password). Verificá que el ambiente coincida con el switch Sandbox o consultá a MODO si falta activarlas.";
    case "getnet_no_token":
      return "Getnet rechazó las credenciales (Client ID / Client Secret). Revisalas en Configuración → Medios de pago.";
    case "gocuotas_min_amount":
      return "GO Cuotas acepta cobros desde $1.500. Para montos menores usá otro medio de pago.";
    case "gocuotas_auth_failed":
      return "GO Cuotas rechazó la API Key de la sucursal. Verificá que sea del mismo ambiente que el switch Sandbox del medio.";
    case "ualabis_min_amount":
      return "Ualá Bis acepta cobros desde $25. Para montos menores usá otro medio de pago.";
    case "ualabis_max_amount":
      return "Ualá Bis acepta cobros de hasta $9.999.999 por link. Dividí el cobro o usá otro medio.";
    case "ualabis_auth_failed":
      return "Ualá Bis rechazó las credenciales. Probalas en Configuración → Medios de pago → Ualá Bis (y revisá que sean del mismo ambiente que el switch Sandbox).";
    case "viumi_min_amount":
      return "Viumi no acepta cobros de menos de $1. Usá otro medio de pago.";
    case "viumi_max_amount":
      return "El monto supera el máximo que acepta Viumi por link. Dividí el cobro o usá otro medio.";
    case "viumi_auth_failed":
      return "Viumi rechazó las credenciales. Probalas en Configuración → Medios de pago → Viumi (y revisá que sean del mismo ambiente que el switch Sandbox).";
    case "talo_auth_failed":
      return "Talo rechazó las credenciales. Probalas en Configuración → Medios de pago → Talo (y revisá que sean del mismo ambiente que el switch Sandbox).";
    case "talo_max_amount":
      return "El monto supera el máximo por cobro de Talo. Dividí el cobro o usá otro medio.";
    case "dlocalgo_min_amount":
      return "El monto es menor al mínimo que acepta dLocal Go. Usá otro medio de pago.";
    case "dlocalgo_max_amount":
      return "El monto supera el máximo que acepta dLocal Go. Dividí el cobro o usá otro medio.";
    case "dlocalgo_auth_failed":
      return "dLocal Go rechazó las credenciales. Probalas en Configuración → Medios de pago → dLocal Go (y revisá que sean del mismo ambiente que el switch Sandbox).";
    case "nave_auth_failed":
      return "Nave rechazó las credenciales (Client ID / Client Secret). Verificá que el ambiente coincida con el switch Sandbox del medio.";
    case "nave_unreachable":
      return "No pudimos comunicarnos con Nave. Revisá tu conexión y probá de nuevo.";
    case "modo_unreachable":
      return "No pudimos comunicarnos con MODO. Revisá tu conexión y probá de nuevo.";
    case "qr_pos_not_found":
    case "qr_pos_not_configured":
      return "Mercado Pago no encuentra la caja QR del negocio. Volvé a configurarla en Configuración → Medios de pago.";
    default:
      return null;
  }
}

function fromError(
  provider: string,
  code: string,
  res: EdgeChargeResponse,
  ctx?: ChargeOutcomeContext,
): ChargeOutcome {
  const name = nameFor(provider, ctx);
  const kind = NETWORK_CODES.has(code) ? "provider_down" : kindOfCode(code, res.httpStatus);
  const specific = NETWORK_CODES.has(code) ? null : codeCopy(code, provider, name, res.detail);
  let message = specific;
  if (!message) {
    if (kind === "config_error") {
      message = `No se pudo generar el cobro con ${name}. Revisá la conexión del medio en Configuración → Medios de pago.`;
    } else if (NETWORK_CODES.has(code)) {
      message = ctx?.fallbackMessage ?? `No pudimos comunicarnos con ${name}. Revisá tu conexión y probá de nuevo.`;
    } else if (/_error$/.test(code) || (res.httpStatus ?? 0) >= 500) {
      message = ctx?.fallbackMessage ?? `${name} devolvió un error al crear el cobro. Probá de nuevo en unos segundos.`;
    } else {
      message = ctx?.fallbackMessage ?? `No se pudo generar el cobro con ${name}.`;
    }
  }
  const deviceFixable = DEVICE_CODES.has(code) || code.startsWith("terminal_");
  return {
    kind,
    message,
    canRetry: kind === "config_error" ? deviceFixable : true,
    suggestFallback: kind === "rejected" || kind === "provider_down",
  };
}

function fromStatus(provider: string, status: string, reason: string | null | undefined): ChargeOutcome {
  const point = POINT_PROVIDERS.has(provider);
  if (APPROVED.has(status)) {
    return { kind: "approved", message: "Pago aprobado.", canRetry: false, suggestFallback: false };
  }
  if (!REJECTED.has(status)) {
    return {
      kind: "pending",
      message: point ? "Esperando el pago en el lector." : "Esperando el pago.",
      canRetry: false,
      suggestFallback: false,
    };
  }
  const reasonMsg = reason ? REASON_COPY[reason] : undefined;
  let message: string;
  if (status === "expired") {
    message = point ? "El cobro venció en el lector." : "El cobro venció sin que el cliente pagara.";
  } else if (status === "rejected" || status === "failed") {
    message =
      reasonMsg ??
      (point ? "El pago fue rechazado en el lector." : "El proveedor rechazó el pago o el cliente no lo completó.");
  } else if (status === "refunded") {
    message = "El pago se devolvió al cliente.";
  } else {
    message = reasonMsg ?? "El cobro se canceló.";
  }
  return { kind: "rejected", message, canRetry: true, suggestFallback: true };
}

/**
 * Traduce la respuesta de una Edge de cobro (poll o error al crear) a un
 * resultado común para la hoja de cobro. Con `error` manda el código; si no,
 * el `status` del poll.
 */
export function toChargeOutcome(
  provider: string,
  edgeResponse: EdgeChargeResponse | null | undefined,
  ctx?: ChargeOutcomeContext,
): ChargeOutcome {
  const res = edgeResponse ?? {};
  const code = (res.error ?? "").trim();
  if (code || (res.httpStatus ?? 0) >= 400) return fromError(provider, code, res, ctx);
  const status = (res.status ?? "").trim().toLowerCase();
  if (!status) return fromError(provider, "", res, ctx);
  return fromStatus(provider, status, res.reason);
}

/**
 * Código de error estable de una Edge de cobro. posApi lanza Error(code)
 * cuando la Edge devolvió 200 con { error }, y FunctionsHttpError (cuerpo
 * real en error.context) cuando devolvió non-2xx: acá se lee de donde venga.
 */
export async function readEdgeError(e: unknown): Promise<EdgeChargeResponse> {
  const ctx = (e as { context?: Response })?.context;
  if (ctx && typeof (ctx as Response).json === "function") {
    const httpStatus = typeof ctx.status === "number" ? ctx.status : null;
    const body = (await ctx.json().catch(() => null)) as { error?: string; detail?: string } | null;
    if (body?.error) return { error: body.error, detail: body.detail ?? null, httpStatus };
    return { error: e instanceof Error ? e.message : "", httpStatus };
  }
  return { error: e instanceof Error ? e.message : "" };
}
