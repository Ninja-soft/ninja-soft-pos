// =============================================================================
// _shared/shipping/correoArgentino.ts  (ADR-103 · LOG-01 · ADR-310)
//
// Adaptador de Correo Argentino por la API MiCorreo (pymes). PAQ.AR
// (corporativo) queda FUERA hasta que haya un negocio con acuerdo comercial.
//
// Fuente ÚNICA: el manual público "Correo Argentino: API MiCorreo" (8/8/2022),
//   https://www.correoargentino.com.ar/MiCorreo/public/img/pag/apiMiCorreo.pdf
// Lo que documenta y lo que usamos:
//   • Base QA  https://apitest.correoargentino.com.ar/micorreo/v1
//     Base prod https://api.correoargentino.com.ar/micorreo/v1
//   • POST /token (HTTP Basic con la credencial de API que da Correo por
//     ambiente) → { token (JWT), expires }. El resto va con Bearer.
//   • POST /users/validate { email, password } → { customerId, createdAt };
//     404 "Usuario no valido o inexistente".
//   • GET  /agencies?customerId=&provinceCode= → sucursales de una provincia.
//   • POST /rates { customerId, postalCodeOrigin, postalCodeDestination,
//     deliveredType "D"|"S" (sin él devuelve ambos), dimensions { weight en
//     gramos 1..25000, height/width/length en cm <= 150, enteros } } →
//     { customerId, validTo, rates: [{ deliveredType, productType,
//     productName, price }] }.
//   • POST /shipping/import { customerId, extOrderId, orderNumber, sender,
//     recipient (name y email obligatorios), shipping { deliveryType, agency
//     (obligatoria a sucursal), address (obligatoria a domicilio), weight,
//     declaredValue, height, length, width } } → { createdAt }.
//     Errores 402 { code, message } (p. ej. "La orden ya fue importada con
//     anterioridad.").
// LIMITACIONES (del manual, no supuestos): la importación NO devuelve número
// de seguimiento ni etiqueta (se paga e imprime en la web de MiCorreo), no hay
// endpoint de seguimiento ni de cancelación. Capacidades: quote + points;
// label, track y cancel en false (migración 20270214120000).
//
// NADA VERIFICADO contra la API real (no hay credenciales): `verified: false`
// en el registro, shipping_providers.status sigue 'skeleton' y sólo opera un
// negocio con el flag per_tenant `shipping_correo_argentino` (LOG-H01 valida).
//
// Credenciales (shipping_secrets): api_user / api_password (credencial de API
// que entrega Correo para cada ambiente) y username / password (email y
// contraseña de la cuenta MiCorreo, para obtener el customerId). Config:
// customer_id opcional (si falta se obtiene con /users/validate).
// PURO salvo el caché de token y customerId en memoria del isolate.
// =============================================================================
import { errorFromResponse, errorMessageFrom, httpCall, jwtExpMs, toBase64 } from "./http.ts";
import {
  CarrierError,
  type Address,
  type CarrierAdapter,
  type CarrierContext,
  type CreateShipmentRequest,
  type Package,
  type PickupPoint,
  type Quote,
  type QuoteRequest,
  type ServiceType,
  type ShipmentStatus,
} from "./types.ts";

export const MICORREO_HOSTS = {
  sandbox: "https://apitest.correoargentino.com.ar/micorreo/v1",
  production: "https://api.correoargentino.com.ar/micorreo/v1",
} as const;

export const MICORREO_DOC_URL = "https://www.correoargentino.com.ar/MiCorreo/public/img/pag/apiMiCorreo.pdf";

export function micorreoBase(ctx: Pick<CarrierContext, "sandbox">): string {
  return ctx.sandbox ? MICORREO_HOSTS.sandbox : MICORREO_HOSTS.production;
}

const NAME = "Correo Argentino";

// ---------------------------------------------------------------------------
// Provincias (tabla "Province Codes" del manual)
// ---------------------------------------------------------------------------
export const PROVINCE_CODES: Record<string, string> = {
  A: "Salta",
  B: "Provincia de Buenos Aires",
  C: "Ciudad Autónoma de Buenos Aires",
  D: "San Luis",
  E: "Entre Ríos",
  F: "La Rioja",
  G: "Santiago del Estero",
  H: "Chaco",
  J: "San Juan",
  K: "Catamarca",
  L: "La Pampa",
  M: "Mendoza",
  N: "Misiones",
  P: "Formosa",
  Q: "Neuquén",
  R: "Río Negro",
  S: "Santa Fe",
  T: "Tucumán",
  U: "Chubut",
  V: "Tierra del Fuego",
  W: "Corrientes",
  X: "Córdoba",
  Y: "Jujuy",
  Z: "Santa Cruz",
};

function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PROVINCE_ALIASES: [RegExp, string][] = [
  [/^(caba|capital|capital federal|ciudad autonoma|ciudad autonoma de buenos aires|ciudad de buenos aires|c a b a)$/, "C"],
  [/^((provincia de )?buenos aires|pba|bs as|bsas|gba)$/, "B"],
  [/tierra del fuego/, "V"],
];

/** Nombre o código de provincia (o un CPA "B1842ZAB") → código de una letra. */
export function provinceCode(raw: string | null | undefined): string | null {
  const t = (raw ?? "").trim();
  if (!t) return null;
  if (/^[A-Za-z]$/.test(t) && PROVINCE_CODES[t.toUpperCase()]) return t.toUpperCase();
  const cpa = /^([A-Za-z])\d{4}[A-Za-z]{0,3}$/.exec(t);
  if (cpa && PROVINCE_CODES[cpa[1]!.toUpperCase()]) return cpa[1]!.toUpperCase();
  const n = norm(t);
  for (const [re, code] of PROVINCE_ALIASES) if (re.test(n)) return code;
  for (const [code, name] of Object.entries(PROVINCE_CODES)) if (norm(name) === n) return code;
  return null;
}

/** CP de 4 dígitos (acepta CPA). null si no tiene 4 dígitos. */
export function cp4(raw: string | null | undefined): string | null {
  const d = (raw ?? "").replace(/\D/g, "");
  return d.length >= 4 ? d.slice(0, 4) : null;
}

// ---------------------------------------------------------------------------
// Config y credenciales
// ---------------------------------------------------------------------------
export interface MiCorreoConfig {
  customer_id?: string;
}

export function micorreoConfig(ctx: CarrierContext): MiCorreoConfig {
  const c = ctx.config;
  if (c.api === "paqar") {
    throw new CarrierError("not_supported", "PAQ.AR todavía no está integrado: por ahora sólo cuentas MiCorreo.");
  }
  const id = typeof c.customer_id === "string" ? c.customer_id.trim() : "";
  return { customer_id: id || undefined };
}

// ---------------------------------------------------------------------------
// Token (JWT) y customerId: caché por host y usuario en el isolate.
// ---------------------------------------------------------------------------
const tokenCache = new Map<string, { token: string; exp: number }>();
const customerCache = new Map<string, string>();

export function clearMiCorreoCache(): void {
  tokenCache.clear();
  customerCache.clear();
}

async function token(ctx: CarrierContext, force = false): Promise<string> {
  const user = (ctx.secrets.api_user ?? "").trim();
  const pass = ctx.secrets.api_password ?? "";
  if (!user || !pass) throw new CarrierError("missing_config", "Faltan el usuario y la contraseña de la API de MiCorreo (los da Correo Argentino).");
  const base = micorreoBase(ctx);
  const key = `${base}|${user}`;
  const now = ctx.now().getTime();
  const hit = tokenCache.get(key);
  if (!force && hit && hit.exp - 5 * 60_000 > now) return hit.token;
  const res = await httpCall(ctx.fetch, {
    method: "POST",
    url: `${base}/token`,
    headers: { Authorization: `Basic ${toBase64(`${user}:${pass}`)}` },
  });
  if (res.status === 401 || res.status === 403) {
    throw new CarrierError("invalid_credentials", "Correo Argentino rechazó la credencial de la API.", { httpStatus: res.status });
  }
  // El token no escribe nada en el carrier: un 5xx acá se puede reintentar.
  if (!res.ok) throw await errorFromResponse(res, "GET", "Token de MiCorreo");
  let body: Record<string, unknown> = {};
  try {
    body = ((await res.json()) ?? {}) as Record<string, unknown>;
  } catch {
    /* sin cuerpo */
  }
  const t = typeof body.token === "string" ? body.token : "";
  if (!t) throw new CarrierError("invalid_credentials", "Correo Argentino no devolvió el token de acceso.");
  tokenCache.set(key, { token: t, exp: jwtExpMs(t, now) });
  return t;
}

type Method = "GET" | "POST";

/** Llamada con Bearer; ante un 401 renueva el token una vez. */
async function authed(ctx: CarrierContext, method: Method, path: string, body: unknown, what: string): Promise<Response> {
  const base = micorreoBase(ctx);
  for (let i = 0; i < 2; i++) {
    const t = await token(ctx, i > 0);
    const res = await httpCall(ctx.fetch, {
      method,
      url: `${base}${path}`,
      headers: {
        Authorization: `Bearer ${t}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      timeoutMs: path === "/shipping/import" ? 30_000 : 15_000,
    });
    if (res.status === 401 && i === 0) continue;
    if (!res.ok) throw await errorFromResponse(res, method, what);
    return res;
  }
  throw new CarrierError("invalid_credentials", "Correo Argentino rechazó el token de acceso.");
}

/** Los POST de lectura (/users/validate, /rates) no escriben: se pueden reintentar. */
function asRead(e: unknown): unknown {
  if (e instanceof CarrierError && e.uncertain) {
    return new CarrierError(e.code, e.message, { retryable: true, httpStatus: e.httpStatus });
  }
  return e;
}

/** customerId de la cuenta MiCorreo: config o POST /users/validate. */
async function customerId(ctx: CarrierContext, force = false): Promise<string> {
  const cfg = micorreoConfig(ctx);
  if (cfg.customer_id && !force) return cfg.customer_id;
  const email = (ctx.secrets.username ?? "").trim();
  const password = ctx.secrets.password ?? "";
  if (!email || !password) {
    throw new CarrierError("missing_config", "Faltan el email y la contraseña de tu cuenta MiCorreo.");
  }
  const key = `${micorreoBase(ctx)}|${email.toLowerCase()}`;
  const hit = customerCache.get(key);
  if (hit && !force) return hit;
  let res: Response;
  try {
    res = await authed(ctx, "POST", "/users/validate", { email, password }, "Usuario de MiCorreo");
  } catch (e) {
    if (e instanceof CarrierError && e.code === "not_found") {
      throw new CarrierError("invalid_credentials", "MiCorreo no reconoce el email o la contraseña de la cuenta.", { httpStatus: 404 });
    }
    throw asRead(e);
  }
  let b: Record<string, unknown> = {};
  try {
    b = ((await res.json()) ?? {}) as Record<string, unknown>;
  } catch {
    /* sin cuerpo */
  }
  const raw = b.customerId;
  const id = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
  if (!id) throw new CarrierError("invalid_credentials", "MiCorreo no devolvió el número de cliente de la cuenta.");
  customerCache.set(key, id);
  return id;
}

// ---------------------------------------------------------------------------
// Estados (A CONFIRMAR: la API MiCorreo no expone seguimiento; el mapeo cubre
// los textos del seguimiento público de Correo Argentino para cuando se cargue
// un estado a mano o se sume un endpoint documentado).
// ---------------------------------------------------------------------------
export function mapCorreoArgentinoStatus(estado: string | null | undefined): ShipmentStatus | null {
  const s = norm(estado ?? "");
  if (!s) return null;
  if (/anulad|cancelad/.test(s)) return "cancelled";
  if (/no entregad|visita|ausente|domicilio cerrado|sin exito|rechazad|direccion (incorrecta|inexistente)/.test(s)) return "failed_attempt";
  if (/devuelto|devolucion entregada|entregado al remitente/.test(s)) return "returned";
  if (/entregad/.test(s)) return "delivered";
  if (/espera en sucursal|para retir|disponible en sucursal|en sucursal de destino/.test(s)) return "ready_for_pickup";
  if (/en distribucion|en poder del distribuidor|en reparto|en camino/.test(s)) return "out_for_delivery";
  if (/preimposicion|importad|pendiente|generad/.test(s)) return "created";
  if (/imposicion|admitid|recibid|ingresad|retirad/.test(s)) return "picked_up";
  if (/transito|en viaje|despachad|clasificacion|en proceso/.test(s)) return "in_transit";
  return null;
}

// ---------------------------------------------------------------------------
// Payloads (exportados para los tests con fixtures)
// ---------------------------------------------------------------------------
export interface MiCorreoDims {
  weight: number;
  height: number;
  width: number;
  length: number;
}

/** Un bulto → dimensiones del manual (enteros: gramos y cm) con sus topes. */
export function dimensionsFor(packages: Package[]): MiCorreoDims {
  if (packages.length === 0) throw new CarrierError("validation", "Cargá el peso y las medidas del paquete.");
  if (packages.length > 1) {
    throw new CarrierError("validation", "MiCorreo acepta un solo bulto por envío: separalo en varios envíos.");
  }
  const p = packages[0]!;
  const weight = Math.ceil((Number(p.weight_kg) || 0) * 1000);
  const cm = (v: number) => Math.ceil(Number(v) || 0);
  const d = { weight, height: cm(p.height_cm), width: cm(p.width_cm), length: cm(p.length_cm) };
  if (d.weight < 1 || d.weight > 25_000) throw new CarrierError("validation", "MiCorreo acepta paquetes de hasta 25 kg.");
  for (const v of [d.height, d.width, d.length]) {
    if (v < 1 || v > 150) throw new CarrierError("validation", "Cada medida del paquete tiene que estar entre 1 y 150 cm.");
  }
  return d;
}

export function ratesBody(customer: string, req: QuoteRequest): Record<string, unknown> {
  const origin = cp4(req.origin.postal_code);
  if (!origin) throw new CarrierError("missing_config", "Falta el código postal de despacho (de la sucursal o de la conexión).");
  const dest = cp4(req.destination.postal_code);
  if (!dest) throw new CarrierError("validation", "El código postal de destino no es válido.");
  return {
    customerId: customer,
    postalCodeOrigin: origin,
    postalCodeDestination: dest,
    ...(req.service_type ? { deliveredType: req.service_type === "branch" ? "S" : "D" } : {}),
    dimensions: dimensionsFor(req.packages),
  };
}

function money(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : undefined;
}

export function parseRates(body: unknown, wanted?: ServiceType): Quote[] {
  const b = (body ?? {}) as Record<string, unknown>;
  const rates = Array.isArray(b.rates) ? (b.rates as Record<string, unknown>[]) : [];
  const out: Quote[] = [];
  for (const r of rates) {
    const t = String(r.deliveredType ?? "").toUpperCase();
    const type: ServiceType | null = t === "D" ? "door" : t === "S" ? "branch" : null;
    const cost = money(r.price);
    if (!type || cost === undefined || cost <= 0) continue;
    if (wanted && wanted !== type) continue;
    const product = String(r.productName ?? "").trim() || NAME;
    out.push({
      provider_key: "correo_argentino",
      service_type: type,
      service_code: String(r.productType ?? "").trim() || "CP",
      service_name: `${product} ${type === "branch" ? "a sucursal" : "a domicilio"}`,
      cost,
      currency: "ARS",
    });
  }
  if (out.length === 0) throw new CarrierError("validation", "Correo Argentino no devolvió tarifas para ese destino.");
  return out;
}

function addr(a: Address | undefined, requireFull: boolean, who: string): Record<string, string | null> {
  const x = a ?? ({ postal_code: "" } as Address);
  const out = {
    streetName: (x.street ?? "").trim().slice(0, 100) || null,
    streetNumber: (x.number ?? "").trim().slice(0, 10) || null,
    floor: (x.floor ?? "").trim().slice(0, 3) || null,
    apartment: (x.apartment ?? "").trim().slice(0, 3) || null,
    city: (x.city ?? "").trim().slice(0, 100) || null,
    provinceCode: provinceCode(x.province ?? "") ?? provinceCode(x.postal_code),
    postalCode: (x.postal_code ?? "").trim().toUpperCase().slice(0, 8) || null,
  };
  if (requireFull) {
    if (!out.streetName || !out.streetNumber || !out.city) throw new CarrierError("validation", `Completá calle, número y localidad ${who}.`);
    if (!cp4(out.postalCode)) throw new CarrierError("validation", `El código postal ${who} no es válido.`);
    if (!out.provinceCode) throw new CarrierError("validation", `No reconocemos la provincia ${who}.`);
  }
  return out;
}

export function importBody(customer: string, req: CreateShipmentRequest): Record<string, unknown> {
  const email = (req.recipient.email ?? "").trim();
  if (!req.recipient.name?.trim()) throw new CarrierError("validation", "Falta el nombre del destinatario.");
  if (!email) throw new CarrierError("validation", "MiCorreo exige el email del destinatario.");
  const dims = dimensionsFor(req.packages);
  const branch = req.service_type === "branch";
  if (branch && !req.pickup_point_id) throw new CarrierError("validation", "Elegí la sucursal de Correo Argentino donde retira el destinatario.");
  return {
    customerId: customer,
    extOrderId: req.reference,
    orderNumber: req.reference.replace(/-/g, "").slice(0, 8).toUpperCase(),
    sender: {
      name: req.sender.name?.trim().slice(0, 100) || null,
      phone: req.sender.phone?.trim() || null,
      cellPhone: null,
      email: req.sender.email?.trim() || null,
      originAddress: addr(req.origin, false, "de despacho"),
    },
    recipient: {
      name: req.recipient.name.trim().slice(0, 100),
      phone: req.recipient.phone?.trim() ?? "",
      cellPhone: "",
      email,
    },
    shipping: {
      deliveryType: branch ? "S" : "D",
      agency: branch ? req.pickup_point_id : null,
      address: addr(req.destination, !branch, "del destino"),
      weight: dims.weight,
      declaredValue: Math.round(Math.max(0, Number(req.declared_value) || 0) * 100) / 100,
      height: dims.height,
      length: dims.length,
      width: dims.width,
    },
  };
}

/** "La orden ya fue importada con anterioridad." = el alta anterior llegó. */
export function isAlreadyImported(message: string): boolean {
  return /ya fue importad/.test(norm(message));
}

const DAYS: [string, string][] = [
  ["monday", "Lun"],
  ["tuesday", "Mar"],
  ["wednesday", "Mié"],
  ["thursday", "Jue"],
  ["friday", "Vie"],
  ["saturday", "Sáb"],
  ["sunday", "Dom"],
];

function hhmm(v: unknown): string {
  const s = String(v ?? "").replace(/\D/g, "").padStart(4, "0").slice(0, 4);
  return `${s.slice(0, 2)}:${s.slice(2)}`;
}

export function formatHours(hours: unknown): string | undefined {
  if (!hours || typeof hours !== "object") return undefined;
  const h = hours as Record<string, unknown>;
  const parts: string[] = [];
  for (const [k, label] of DAYS) {
    const d = h[k] as { start?: unknown; end?: unknown } | null | undefined;
    if (d && d.start && d.end) parts.push(`${label} ${hhmm(d.start)}-${hhmm(d.end)}`);
  }
  return parts.length ? parts.join(" · ").slice(0, 200) : undefined;
}

/** Sucursales activas que entregan al destinatario, las del CP pedido primero. */
export function parseAgencies(body: unknown, postalCode?: string): PickupPoint[] {
  const list = Array.isArray(body) ? (body as Record<string, unknown>[]) : [];
  const want = Number(cp4(postalCode) ?? NaN);
  const out: (PickupPoint & { _d: number })[] = [];
  for (const a of list) {
    const status = String(a.status ?? "ACTIVE").toUpperCase();
    if (status !== "ACTIVE") continue;
    const services = (a.services ?? {}) as Record<string, unknown>;
    if (services.pickupAvailability === false) continue;
    const loc = (a.location ?? {}) as Record<string, unknown>;
    const ad = (loc.address ?? {}) as Record<string, unknown>;
    const code = String(a.code ?? "").trim();
    if (!code) continue;
    const lat = Number(loc.latitude);
    const lng = Number(loc.longitude);
    const pc = typeof ad.postalCode === "string" ? ad.postalCode : undefined;
    const d = Number(cp4(pc) ?? NaN);
    out.push({
      id: code,
      name: String(a.name ?? code),
      address: [ad.streetName, ad.streetNumber].filter((x) => typeof x === "string" && x).join(" ").trim(),
      city: typeof ad.locality === "string" && ad.locality ? ad.locality : typeof ad.city === "string" ? ad.city : undefined,
      province: typeof ad.province === "string" ? ad.province : undefined,
      postal_code: pc,
      hours: formatHours(a.hours),
      lat: Number.isFinite(lat) ? lat : undefined,
      lng: Number.isFinite(lng) ? lng : undefined,
      kind: "branch",
      _d: Number.isFinite(want) && Number.isFinite(d) ? Math.abs(d - want) : Number.MAX_SAFE_INTEGER,
    });
  }
  out.sort((x, y) => x._d - y._d || x.name.localeCompare(y.name));
  return out.map(({ _d, ...p }) => p);
}

const IMPORTED = "Importado en MiCorreo";

// ---------------------------------------------------------------------------
// Adaptador
// ---------------------------------------------------------------------------
export const correoArgentinoAdapter: CarrierAdapter = {
  key: "correo_argentino",
  name: NAME,
  // Sólo lo que documenta el manual MiCorreo: sin etiqueta, seguimiento ni cancelación.
  capabilities: { quote: true, label: false, points: true, track: false, cancel: false, webhooks: false, pickup: false },
  labelFormats: [],

  mapStatus(carrierStatus) {
    return mapCorreoArgentinoStatus(carrierStatus);
  },

  async testConnection(ctx) {
    micorreoConfig(ctx);
    await token(ctx, true);
    const id = await customerId(ctx, true);
    return { ok: true, detail: `Cuenta MiCorreo válida (cliente ${id}) en ${ctx.sandbox ? "prueba (QA)" : "producción"}.` };
  },

  async quote(ctx, req) {
    const id = await customerId(ctx);
    const body = ratesBody(id, req);
    try {
      const res = await authed(ctx, "POST", "/rates", body, "Tarifa de Correo Argentino");
      return parseRates(await res.json(), req.service_type);
    } catch (e) {
      throw asRead(e);
    }
  },

  async listPoints(ctx, q) {
    const province = provinceCode(q.province ?? "") ?? provinceCode(q.postal_code);
    if (!province) {
      throw new CarrierError("validation", "Correo Argentino busca sucursales por provincia: completá la provincia del destino.");
    }
    const id = await customerId(ctx);
    const qs = new URLSearchParams({ customerId: id, provinceCode: province });
    const res = await authed(ctx, "GET", `/agencies?${qs.toString()}`, undefined, "Sucursales de Correo Argentino");
    return parseAgencies(await res.json(), q.postal_code);
  },

  async create(ctx, req) {
    const id = await customerId(ctx);
    const body = importBody(id, req);
    let res: Response;
    try {
      res = await authed(ctx, "POST", "/shipping/import", body, "Importación en MiCorreo");
    } catch (e) {
      // Reintento de un alta que ya había llegado: el envío existe en MiCorreo.
      if (e instanceof CarrierError && e.code === "validation" && isAlreadyImported(e.message)) {
        return { external_id: req.reference, tracking_number: "", status: "created", carrier_status: IMPORTED };
      }
      throw e;
    }
    let json: Record<string, unknown> | null = null;
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch {
      json = null;
    }
    if (!json || typeof json.createdAt !== "string") {
      // 2xx sin la fecha de alta: no sabemos si quedó importado.
      throw new CarrierError("unknown", errorMessageFrom(json, "MiCorreo respondió sin confirmar la importación."), { uncertain: true });
    }
    // MiCorreo no devuelve número de seguimiento: se asigna al pagar en su web.
    return { external_id: req.reference, tracking_number: "", status: "created", carrier_status: IMPORTED };
  },

  async label() {
    throw new CarrierError("not_supported", "Con MiCorreo la etiqueta se paga e imprime en la web de MiCorreo.");
  },

  async track() {
    throw new CarrierError("not_supported", "MiCorreo no ofrece seguimiento por API: seguilo en la web de Correo Argentino.");
  },

  async cancel() {
    throw new CarrierError("not_supported", "MiCorreo no permite cancelar por API: cancelalo desde la web de MiCorreo.");
  },
};
