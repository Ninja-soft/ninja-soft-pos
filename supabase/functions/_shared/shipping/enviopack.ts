// =============================================================================
// _shared/shipping/enviopack.ts  (ADR-103 · LOG-03 · ADR-320)
//
// Adaptador de Envíopack (agregador multi-correo: OCA, Andreani, Urbano,
// FastMail y otros, según la cuenta).
//
// Fuente ÚNICA: la documentación pública "API Docs" de Envíopack Argentina,
//   https://developers.enviopack.com.ar/  (consultada el 2027-01-01; la API
// no publica número de versión: base https://api.enviopack.com).
// Lo que documenta y lo que usamos:
//   • POST /auth (x-www-form-urlencoded: api-key, secret-key) → access_token
//     (JWT, dura 4 h) y refresh_token. El token va como parámetro de la URL
//     `?access_token=`. La API bloquea llamadas desde el navegador: sólo
//     servidor (acá, la Edge `shipping`). Rate limit 3000 req / 5 min → 429.
//   • GET /correos?filtrar_activos=1 → correos de la cuenta (test_connection).
//   • GET /cotizar/costo?provincia=&codigo_postal=&peso=&paquetes=AxAxL,…
//     &despacho=D|S&modalidad=D|S&direccion_envio= → [{ correo { id, nombre },
//     despacho, modalidad, servicio N|P|X|R, valor, horas_entrega, … }]: lo
//     que paga el vendedor, de TODOS los correos de la cuenta (multi-carrier).
//     provincia = ISO 3166-2:AR sin "AR-" (mismas letras que Correo).
//   • GET /sucursales?id_correo= → sucursales del correo (campos del ejemplo
//     de /cotizar/precio/a-sucursal: id, nombre, calle, numero,
//     codigo_postal, horario, latitud, longitud, localidad { nombre }).
//   • POST /pedidos/obtener-ids { id_externo } → { id_pedido,
//     id_ultimo_envio, envios_asociados [{ id, estado }] } (búsqueda por
//     nuestra referencia: hace idempotente el reintento de un alta).
//   • POST /pedidos { id_externo (máx. 30), nombre, apellido, email, monto,
//     fecha_alta, pagado, … } → { id }.
//   • POST /envios { pedido, direccion_envio, destinatario, confirmado: true,
//     paquetes [{ alto, ancho, largo, peso }], despacho, modalidad, servicio,
//     correo, calle/numero/…/codigo_postal/provincia/localidad (a domicilio)
//     o sucursal (a sucursal) } → { id, estado, tracking_number }.
//     Estados: B borrador, C por confirmar, E en proceso, P procesado.
//   • GET /envios/:id → estado, tracking_number, pedido.
//   • GET /envios/:id/etiqueta?formato=pdf → PDF, sólo con estado P.
//   • GET /envios/:id/tracking?formato=iso → [{ fecha, mensaje }].
//   • DELETE /pedidos/:id → borra el pedido si no tiene envíos procesados.
// LIMITACIONES (de la doc, no supuestos):
//   • Etiqueta PDF o JPG: NO hay ZPL → labelFormats ["pdf"].
//   • El tracking NO se puede consultar en forma repetitiva (prohíbe un cron):
//     capabilities.track = false (shipping_track_schedule no lo encola); el
//     botón "Actualizar seguimiento" sí lo consulta, y LOG-04 sumará el
//     webhook `envio-cambio-condicion` (hoy webhooks = false).
//   • Cancelar = borrar el pedido, sólo si el envío todavía no fue procesado
//     (informado al correo). Procesado → not_supported (se anula en su panel).
//   • No documenta ambiente de prueba: con `sandbox` de la conexión sólo se
//     consulta (cotizar, sucursales, etiqueta, seguimiento); alta y
//     cancelación responden not_supported para no crear envíos reales.
//   • No documenta un endpoint para programar el retiro (pickup = false).
//
// NADA VERIFICADO contra la API real (no hay credenciales): `verified: false`
// en el registro, shipping_providers.status sigue 'skeleton' y sólo opera un
// negocio con el flag per_tenant `shipping_enviopack` (LOG-H01 valida).
//
// Credenciales (shipping_secrets): api_key / secret_key. Config:
// direccion_envio (id del depósito en Envíopack, obligatorio para el alta) y
// despacho ("D" retiran en el depósito, default; "S" lo llevás a sucursal).
// PURO salvo el caché de token en memoria del isolate.
// =============================================================================
import { argentinaIso } from "./status.ts";
import { cp4, provinceCode } from "./correoArgentino.ts";
import { errorFromResponse, errorMessageFrom, httpCall, jwtExpMs } from "./http.ts";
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
  type TrackingEvent,
} from "./types.ts";

export const ENVIOPACK_BASE = "https://api.enviopack.com";
export const ENVIOPACK_DOC_URL = "https://developers.enviopack.com.ar/";

const NAME = "Envíopack";
const TOKEN_TTL_MS = 4 * 3600_000;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
export interface EnviopackConfig {
  direccion_envio?: string;
  despacho: "D" | "S";
}

export function enviopackConfig(ctx: Pick<CarrierContext, "config">): EnviopackConfig {
  const c = ctx.config;
  const dir = typeof c.direccion_envio === "string" || typeof c.direccion_envio === "number" ? String(c.direccion_envio).trim() : "";
  if (dir && !/^\d{1,12}$/.test(dir)) {
    throw new CarrierError("missing_config", "El ID del depósito de Envíopack tiene que ser un número (Configuración > Mis depósitos).");
  }
  const despacho = String(c.despacho ?? "D").toUpperCase() === "S" ? "S" : "D";
  return { direccion_envio: dir || undefined, despacho };
}

// ---------------------------------------------------------------------------
// Token: caché por api key en el isolate (4 h según la doc).
// ---------------------------------------------------------------------------
const tokenCache = new Map<string, { token: string; exp: number }>();

export function clearEnviopackCache(): void {
  tokenCache.clear();
}

/** Los POST de lectura (/auth, /pedidos/obtener-ids) no escriben: se pueden reintentar. */
function asRead(e: unknown): unknown {
  if (e instanceof CarrierError && e.uncertain) {
    return new CarrierError(e.code, e.message, { retryable: true, httpStatus: e.httpStatus });
  }
  return e;
}

async function token(ctx: CarrierContext, force = false): Promise<string> {
  const apiKey = (ctx.secrets.api_key ?? "").trim();
  const secretKey = (ctx.secrets.secret_key ?? "").trim();
  if (!apiKey || !secretKey) throw new CarrierError("missing_config", "Faltan la API key y la secret key de Envíopack (Credenciales de API de tu cuenta).");
  const now = ctx.now().getTime();
  const hit = tokenCache.get(apiKey);
  if (!force && hit && hit.exp - 5 * 60_000 > now) return hit.token;
  let res: Response;
  try {
    res = await httpCall(ctx.fetch, {
      method: "POST",
      url: `${ENVIOPACK_BASE}/auth`,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ "api-key": apiKey, "secret-key": secretKey }).toString(),
    });
  } catch (e) {
    throw asRead(e);
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    throw new CarrierError("invalid_credentials", "Envíopack rechazó la API key o la secret key.", { httpStatus: res.status });
  }
  // El token no escribe nada: un 5xx se puede reintentar.
  if (!res.ok) throw asRead(await errorFromResponse(res, "POST", "Token de Envíopack"));
  let body: Record<string, unknown> = {};
  try {
    body = ((await res.json()) ?? {}) as Record<string, unknown>;
  } catch {
    /* sin cuerpo */
  }
  const t = typeof body.access_token === "string" ? body.access_token : typeof body.token === "string" ? body.token : "";
  if (!t) throw new CarrierError("invalid_credentials", "Envíopack no devolvió el token de acceso.");
  tokenCache.set(apiKey, { token: t, exp: Math.min(jwtExpMs(t, now), now + TOKEN_TTL_MS) });
  return t;
}

type Method = "GET" | "POST" | "DELETE";

function withToken(path: string, t: string): string {
  return `${ENVIOPACK_BASE}${path}${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(t)}`;
}

/** Llamada con el token en la URL; ante un 401 lo renueva una vez. */
async function authed(ctx: CarrierContext, method: Method, path: string, body: unknown, what: string, accept?: string): Promise<Response> {
  for (let i = 0; i < 2; i++) {
    const t = await token(ctx, i > 0);
    const res = await httpCall(ctx.fetch, {
      method,
      url: withToken(path, t),
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(accept ? { Accept: accept } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      timeoutMs: method === "POST" && path.startsWith("/envios") ? 30_000 : 15_000,
    });
    if (res.status === 401 && i === 0) continue;
    if (!res.ok) throw await errorFromResponse(res, method, what);
    return res;
  }
  throw new CarrierError("invalid_credentials", "Envíopack rechazó el token de acceso.");
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const NUM_ID = /^\d{1,15}$/;

// ---------------------------------------------------------------------------
// Estados
// ---------------------------------------------------------------------------
export const ENVIO_ESTADOS: Record<string, string> = {
  B: "Borrador",
  C: "Por confirmar",
  E: "En proceso",
  P: "Procesado",
};

/**
 * Mensajes del tracking unificado de Envíopack → estado normalizado. La doc
 * muestra "Pre-ingreso", "Guia emitida", "Despacho sucursal", "Arribo
 * sucursal" y "Manifiesto"; el resto se mapea por texto (A CONFIRMAR en
 * LOG-H01 con el árbol de GET /envios/condiciones).
 */
export function mapEnviopackStatus(mensaje: string | null | undefined): ShipmentStatus | null {
  const s = norm(mensaje ?? "");
  if (!s) return null;
  if (/anulad|cancelad/.test(s)) return "cancelled";
  if (/no entregad|visita|ausente|domicilio cerrado|sin exito|rechazad|direccion (incorrecta|inexistente)/.test(s)) return "failed_attempt";
  if (/devuelto|devolucion|retorno al remitente/.test(s)) return "returned";
  if (/entregad/.test(s)) return "delivered";
  if (/disponible (para retir|en sucursal)|para retirar|espera en sucursal/.test(s)) return "ready_for_pickup";
  if (/en distribucion|en reparto|salida a reparto/.test(s)) return "out_for_delivery";
  if (/pre ingreso|guia emitida|procesado|en proceso|generad/.test(s)) return "created";
  if (/retirad|colectad|admitid|ingreso|recibid/.test(s)) return "picked_up";
  if (/despacho|arribo|transito|en viaje|clasificacion/.test(s)) return "in_transit";
  return null;
}

// ---------------------------------------------------------------------------
// Payloads (exportados para los tests con fixtures)
// ---------------------------------------------------------------------------
const SERVICIOS: Record<string, string> = { N: "Estándar", P: "Prioritario", X: "Express", R: "Devolución" };

const cm = (v: number) => Math.max(1, Math.ceil(Number(v) || 0));

/** "alto x ancho x largo" por paquete, en cm enteros (formato de `paquetes`). */
export function paquetesParam(packages: Package[]): string {
  if (packages.length === 0) throw new CarrierError("validation", "Cargá el peso y las medidas del paquete.");
  return packages.map((p) => `${cm(p.height_cm)}x${cm(p.width_cm)}x${cm(p.length_cm)}`).join(",");
}

/** Peso total en kg con 2 decimales. */
export function pesoTotal(packages: Package[]): number {
  const kg = packages.reduce((a, p) => a + Math.max(0, Number(p.weight_kg) || 0), 0);
  if (kg <= 0) throw new CarrierError("validation", "Cargá el peso del paquete.");
  return Math.ceil(Math.round(kg * 10_000) / 100) / 100;
}

function provinciaDe(a: Address, who: string): string {
  const p = provinceCode(a.province ?? "") ?? provinceCode(a.postal_code);
  if (!p) throw new CarrierError("validation", `No reconocemos la provincia ${who}.`);
  return p;
}

export function costoQuery(req: QuoteRequest, cfg: EnviopackConfig): URLSearchParams {
  const cp = cp4(req.destination.postal_code);
  if (!cp) throw new CarrierError("validation", "El código postal de destino no es válido.");
  const qs = new URLSearchParams({
    provincia: provinciaDe(req.destination, "del destino"),
    codigo_postal: cp,
    peso: pesoTotal(req.packages).toFixed(2),
    paquetes: paquetesParam(req.packages),
    despacho: cfg.despacho,
  });
  if (req.service_type) qs.set("modalidad", req.service_type === "branch" ? "S" : "D");
  if (cfg.direccion_envio) qs.set("direccion_envio", cfg.direccion_envio);
  return qs;
}

export interface ServiceCode {
  correo: string;
  modalidad: "D" | "S";
  servicio: string;
  despacho: "D" | "S";
}

/** service_code = "correo:modalidad:servicio:despacho" (lo necesita el alta). */
export function serviceCode(sc: ServiceCode): string {
  return `${sc.correo}:${sc.modalidad}:${sc.servicio}:${sc.despacho}`;
}

export function parseServiceCode(code: string | undefined): ServiceCode | null {
  const m = /^([a-z0-9_-]{1,40}):([DS]):([NPXR]):([DS])$/i.exec((code ?? "").trim());
  if (!m) return null;
  return {
    correo: m[1]!.toLowerCase(),
    modalidad: m[2]!.toUpperCase() as "D" | "S",
    servicio: m[3]!.toUpperCase(),
    despacho: m[4]!.toUpperCase() as "D" | "S",
  };
}

function money(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : undefined;
}

/** Cotizaciones de todos los correos de la cuenta, de menor a mayor costo. */
export function parseCostos(body: unknown, wanted: ServiceType | undefined, despacho: "D" | "S"): Quote[] {
  const list = Array.isArray(body) ? (body as Record<string, unknown>[]) : [];
  const out: Quote[] = [];
  const seen = new Set<string>();
  for (const r of list) {
    const correo = (r.correo ?? {}) as Record<string, unknown>;
    const id = String(correo.id ?? "").trim().toLowerCase();
    const mod = String(r.modalidad ?? "").toUpperCase();
    const serv = String(r.servicio ?? "N").toUpperCase();
    const desp = String(r.despacho ?? despacho).toUpperCase() === "S" ? "S" : "D";
    const type: ServiceType | null = mod === "D" ? "door" : mod === "S" ? "branch" : null;
    const cost = money(r.valor);
    if (!id || !/^[a-z0-9_-]{1,40}$/.test(id) || !type || cost === undefined || cost <= 0 || !SERVICIOS[serv]) continue;
    if (wanted && wanted !== type) continue;
    if (desp !== despacho) continue;
    const code = serviceCode({ correo: id, modalidad: mod as "D" | "S", servicio: serv, despacho: desp });
    if (seen.has(code)) continue;
    seen.add(code);
    const hours = Number(r.horas_entrega);
    const days = Number.isFinite(hours) && hours > 0 ? Math.max(1, Math.ceil(hours / 24)) : null;
    const correoName = String(correo.nombre ?? "").trim() || id;
    out.push({
      provider_key: "enviopack",
      service_type: type,
      service_code: code,
      service_name: `${correoName} ${SERVICIOS[serv]} ${type === "branch" ? "a sucursal" : "a domicilio"}`,
      cost,
      currency: "ARS",
      ...(days ? { eta_days: { min: days, max: days } } : {}),
    });
  }
  if (out.length === 0) throw new CarrierError("validation", "Envíopack no devolvió tarifas para ese destino.");
  out.sort((a, b) => a.cost - b.cost);
  return out;
}

const present = (v: unknown) => v !== undefined && v !== null && v !== "";

/** Sucursales de un correo, las del CP pedido (o más cercano) primero. */
export function parseSucursales(body: unknown, postalCode?: string): PickupPoint[] {
  const list = Array.isArray(body) ? (body as Record<string, unknown>[]) : [];
  const want = Number(cp4(postalCode) ?? NaN);
  const out: (PickupPoint & { _d: number })[] = [];
  for (const s of list) {
    const id = present(s.id) ? String(s.id).trim() : "";
    if (!id) continue;
    const loc = (s.localidad ?? {}) as Record<string, unknown>;
    const pc = present(s.codigo_postal) ? String(s.codigo_postal) : undefined;
    const d = Number(cp4(pc) ?? NaN);
    const lat = Number(s.latitud);
    const lng = Number(s.longitud);
    out.push({
      id,
      name: String(s.nombre ?? id),
      address: [s.calle, s.numero].filter(present).map(String).join(" ").trim(),
      city: typeof loc.nombre === "string" ? loc.nombre : undefined,
      postal_code: pc,
      hours: typeof s.horario === "string" && s.horario ? s.horario.slice(0, 200) : undefined,
      lat: present(s.latitud) && Number.isFinite(lat) ? lat : undefined,
      lng: present(s.longitud) && Number.isFinite(lng) ? lng : undefined,
      kind: "branch",
      _d: Number.isFinite(want) && Number.isFinite(d) ? Math.abs(d - want) : Number.MAX_SAFE_INTEGER,
    });
  }
  out.sort((x, y) => x._d - y._d || x.name.localeCompare(y.name));
  return out.map(({ _d, ...p }) => p);
}

/** id_externo (máx. 30): el id del envío de NinjaSoft sin guiones, recortado. */
export function idExterno(reference: string): string {
  return reference.replace(/-/g, "").slice(0, 30);
}

/** "2027-01-01 09:30:00" en hora de Argentina (formato de fecha_alta). */
export function fechaAlta(now: Date): string {
  return new Date(now.getTime() - 3 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
}

function splitName(full: string): { nombre: string; apellido: string } {
  const parts = full.trim().split(/\s+/);
  if (parts.length === 1) return { nombre: parts[0]!.slice(0, 30), apellido: parts[0]!.slice(0, 30) };
  return { nombre: parts.slice(0, -1).join(" ").slice(0, 30), apellido: parts[parts.length - 1]!.slice(0, 30) };
}

export function pedidoBody(req: CreateShipmentRequest, now: Date): Record<string, unknown> {
  const name = req.recipient.name?.trim() ?? "";
  if (!name) throw new CarrierError("validation", "Falta el nombre del destinatario.");
  const email = (req.recipient.email ?? "").trim();
  if (!email) throw new CarrierError("validation", "Envíopack exige el email del destinatario.");
  const province = provinceCode(req.destination.province ?? "") ?? provinceCode(req.destination.postal_code);
  return {
    id_externo: idExterno(req.reference),
    ...splitName(name),
    email: email.slice(0, 100),
    ...(req.recipient.phone?.trim() ? { telefono: req.recipient.phone.trim().slice(0, 30) } : {}),
    monto: Math.round(Math.max(0, Number(req.declared_value) || 0) * 100) / 100,
    fecha_alta: fechaAlta(now),
    pagado: true,
    ...(province ? { provincia: province } : {}),
    ...(req.destination.city?.trim() ? { localidad: req.destination.city.trim().slice(0, 50) } : {}),
  };
}

export function envioBody(pedido: number, req: CreateShipmentRequest, cfg: EnviopackConfig): Record<string, unknown> {
  if (!cfg.direccion_envio) {
    throw new CarrierError("missing_config", "Falta el ID del depósito de Envíopack desde donde se despacha (Configuración > Mis depósitos).");
  }
  const sc = parseServiceCode(req.service_code);
  if (!sc) throw new CarrierError("validation", "Cotizá de nuevo y elegí un servicio de Envíopack.");
  const branch = req.service_type === "branch";
  if ((sc.modalidad === "S") !== branch) throw new CarrierError("validation", "El servicio elegido no coincide con el tipo de entrega: cotizá de nuevo.");
  if (req.packages.length === 0) throw new CarrierError("validation", "Cargá el peso y las medidas del paquete.");
  if (!req.recipient.name?.trim()) throw new CarrierError("validation", "Falta el nombre del destinatario.");
  const desc = (req.description ?? "").trim();
  const base: Record<string, unknown> = {
    pedido,
    direccion_envio: Number(cfg.direccion_envio),
    destinatario: req.recipient.name.trim().slice(0, 50),
    ...(desc ? { observaciones: desc.slice(0, 500) } : {}),
    confirmado: true,
    paquetes: req.packages.map((p) => {
      const line = (p.description?.trim() || desc).slice(0, 50);
      return {
        alto: cm(p.height_cm),
        ancho: cm(p.width_cm),
        largo: cm(p.length_cm),
        peso: Math.max(0.01, Math.ceil(Math.round((Number(p.weight_kg) || 0) * 10_000) / 100) / 100),
        ...(line ? { descripcion_primera_linea: line } : {}),
      };
    }),
    despacho: sc.despacho,
    modalidad: sc.modalidad,
    servicio: sc.servicio,
    correo: sc.correo,
  };
  if (branch) {
    const suc = (req.pickup_point_id ?? "").trim();
    if (!NUM_ID.test(suc)) throw new CarrierError("validation", "Elegí la sucursal donde retira el destinatario.");
    return { ...base, sucursal: Number(suc) };
  }
  const d = req.destination;
  const calle = (d.street ?? "").trim();
  const numero = (d.number ?? "").trim();
  const localidad = (d.city ?? "").trim();
  const cp = cp4(d.postal_code);
  if (!calle || !numero || !localidad) throw new CarrierError("validation", "Completá calle, número y localidad del destino.");
  if (numero.length > 5) throw new CarrierError("validation", "Envíopack acepta hasta 5 caracteres en el número de calle.");
  if (!cp) throw new CarrierError("validation", "El código postal de destino no es válido.");
  return {
    ...base,
    calle: calle.slice(0, 50),
    numero,
    ...(d.floor?.trim() ? { piso: d.floor.trim().slice(0, 6) } : {}),
    ...(d.apartment?.trim() ? { depto: d.apartment.trim().slice(0, 4) } : {}),
    ...(d.reference?.trim() ? { referencia_domicilio: d.reference.trim().slice(0, 30) } : {}),
    codigo_postal: Number(cp),
    provincia: provinciaDe(d, "del destino"),
    localidad: localidad.slice(0, 50),
  };
}

/** Tracking unificado → eventos normalizados (fecha ISO sin zona = Argentina). */
export function parseTracking(body: unknown, now: Date): TrackingEvent[] {
  const list = Array.isArray(body) ? (body as Record<string, unknown>[]) : [];
  const out: TrackingEvent[] = [];
  for (const e of list) {
    const msg = String(e.mensaje ?? "").trim();
    if (!msg) continue;
    const raw = typeof e.fecha === "string" ? e.fecha.trim() : "";
    const iso = (/^\d{4}-\d{2}-\d{2}/.test(raw) ? argentinaIso(raw) : null) ?? now.toISOString();
    out.push({
      status: mapEnviopackStatus(msg),
      carrier_status: msg.slice(0, 120),
      occurred_at: iso,
      external_event_id: `enviopack:${raw}|${msg}`.slice(0, 200),
    });
  }
  return out;
}

function sandboxWrite(ctx: CarrierContext, what: string): void {
  if (ctx.sandbox) {
    throw new CarrierError(
      "not_supported",
      `Envíopack no tiene ambiente de prueba documentado: en modo prueba sólo se cotiza. Para ${what}, pasá la conexión a producción.`,
    );
  }
}

interface EnvioRow {
  id?: number | string;
  estado?: string;
  pedido?: number | string;
  tracking_number?: string | null;
}

async function getEnvio(ctx: CarrierContext, id: string): Promise<EnvioRow> {
  if (!NUM_ID.test(id)) throw new CarrierError("not_found", "El envío no tiene un ID de Envíopack válido.");
  const res = await authed(ctx, "GET", `/envios/${id}`, undefined, "Envío de Envíopack");
  return ((await readJson(res)) ?? {}) as EnvioRow;
}

const estadoName = (e: unknown) => {
  const k = String(e ?? "").toUpperCase();
  return ENVIO_ESTADOS[k] ?? (k || "desconocido");
};

// ---------------------------------------------------------------------------
// Adaptador
// ---------------------------------------------------------------------------
export const enviopackAdapter: CarrierAdapter = {
  key: "enviopack",
  name: NAME,
  // Sólo lo documentado: sin ZPL, sin cron de tracking, sin webhook todavía (LOG-04) ni retiro programado.
  capabilities: { quote: true, label: true, points: true, track: false, cancel: true, webhooks: false, pickup: false },
  labelFormats: ["pdf"],

  mapStatus(carrierStatus) {
    return mapEnviopackStatus(carrierStatus);
  },

  async testConnection(ctx) {
    const cfg = enviopackConfig(ctx);
    await token(ctx, true);
    const res = await authed(ctx, "GET", "/correos?filtrar_activos=1", undefined, "Correos de Envíopack");
    const list = await readJson(res);
    const n = Array.isArray(list) ? list.length : 0;
    const extra = cfg.direccion_envio ? "" : " Falta el ID del depósito para crear envíos.";
    return { ok: true, detail: `Cuenta Envíopack válida: ${n} correo${n === 1 ? "" : "s"} activo${n === 1 ? "" : "s"}.${extra}` };
  },

  async quote(ctx, req) {
    const cfg = enviopackConfig(ctx);
    const qs = costoQuery(req, cfg);
    const res = await authed(ctx, "GET", `/cotizar/costo?${qs.toString()}`, undefined, "Cotización de Envíopack");
    return parseCostos(await readJson(res), req.service_type, cfg.despacho);
  },

  async listPoints(ctx, q) {
    const sc = parseServiceCode(q.service_code);
    if (!sc) throw new CarrierError("validation", "Elegí primero una tarifa a sucursal: Envíopack lista las sucursales de cada correo.");
    const qs = new URLSearchParams({ id_correo: sc.correo });
    const res = await authed(ctx, "GET", `/sucursales?${qs.toString()}`, undefined, "Sucursales de Envíopack");
    return parseSucursales(await readJson(res), q.postal_code);
  },

  async create(ctx, req) {
    sandboxWrite(ctx, "crear envíos");
    const cfg = enviopackConfig(ctx);
    const pedidoPayload = pedidoBody(req, ctx.now());
    envioBody(0, req, cfg); // valida todo antes de escribir en Envíopack

    // 1) ¿Ya existe el pedido? (reintento manual de un alta que sí llegó)
    let pedidoId: number | null = null;
    try {
      const r = await authed(ctx, "POST", "/pedidos/obtener-ids", { id_externo: pedidoPayload.id_externo, plataforma: "web" }, "Pedido de Envíopack");
      const b = ((await readJson(r)) ?? {}) as Record<string, unknown>;
      if (NUM_ID.test(String(b.id_pedido ?? ""))) pedidoId = Number(b.id_pedido);
      const envios = Array.isArray(b.envios_asociados) ? (b.envios_asociados as EnvioRow[]) : [];
      const last = envios.find((e) => String(e.id) === String(b.id_ultimo_envio ?? "")) ?? envios[envios.length - 1];
      if (last && present(last.id)) {
        return { external_id: String(last.id), tracking_number: "", status: "created", carrier_status: estadoName(last.estado) };
      }
    } catch (e) {
      // La doc no dice cómo responde si no existe: 404 o 4xx = no existe.
      if (!(e instanceof CarrierError && (e.code === "not_found" || e.code === "validation"))) throw asRead(e);
    }

    // 2) Pedido
    if (pedidoId === null) {
      const r = await authed(ctx, "POST", "/pedidos", pedidoPayload, "Pedido de Envíopack");
      const b = ((await readJson(r)) ?? {}) as Record<string, unknown>;
      if (!NUM_ID.test(String(b.id ?? ""))) {
        throw new CarrierError("unknown", errorMessageFrom(b, "Envíopack respondió sin el ID del pedido."), { uncertain: true });
      }
      pedidoId = Number(b.id);
    }

    // 3) Envío confirmado: queda "En proceso" y Envíopack lo informa al correo.
    const r = await authed(ctx, "POST", "/envios", envioBody(pedidoId, req, cfg), "Alta en Envíopack");
    const b = ((await readJson(r)) ?? {}) as EnvioRow & Record<string, unknown>;
    if (!present(b.id)) {
      throw new CarrierError("unknown", errorMessageFrom(b, "Envíopack respondió sin confirmar el envío."), { uncertain: true });
    }
    return {
      external_id: String(b.id),
      tracking_number: typeof b.tracking_number === "string" ? b.tracking_number : "",
      status: "created",
      carrier_status: estadoName(b.estado ?? "E"),
    };
  },

  async label(ctx, ref, format) {
    if (format && format !== "pdf") throw new CarrierError("not_supported", "Envíopack entrega la etiqueta en PDF (no ZPL).");
    const envio = await getEnvio(ctx, ref.external_id);
    if (String(envio.estado ?? "").toUpperCase() !== "P") {
      throw new CarrierError("not_ready", `La etiqueta estará cuando Envíopack procese el envío (estado: ${estadoName(envio.estado)}).`);
    }
    const res = await authed(ctx, "GET", `/envios/${ref.external_id}/etiqueta?formato=pdf`, undefined, "Etiqueta de Envíopack", "application/pdf");
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length < 5 || String.fromCharCode(...bytes.slice(0, 5)) !== "%PDF-") {
      throw new CarrierError("not_ready", "Envíopack todavía no devolvió la etiqueta en PDF.", { retryable: true });
    }
    return { format: "pdf", size: "10x15", mime: "application/pdf", bytes };
  },

  async track(ctx, ref) {
    if (!NUM_ID.test(ref.external_id)) throw new CarrierError("not_found", "El envío no tiene un ID de Envíopack válido.");
    const res = await authed(ctx, "GET", `/envios/${ref.external_id}/tracking?formato=iso`, undefined, "Seguimiento de Envíopack");
    return parseTracking(await readJson(res), ctx.now());
  },

  async cancel(ctx, ref) {
    sandboxWrite(ctx, "cancelar envíos");
    const envio = await getEnvio(ctx, ref.external_id);
    if (String(envio.estado ?? "").toUpperCase() === "P") {
      throw new CarrierError("not_supported", "Envíopack ya informó el envío al correo: anulalo desde el panel de Envíopack.");
    }
    const pedido = present(envio.pedido) ? String(envio.pedido) : "";
    if (!NUM_ID.test(pedido)) throw new CarrierError("not_found", "Envíopack no devolvió el pedido del envío.");
    await authed(ctx, "DELETE", `/pedidos/${pedido}`, undefined, "Cancelación en Envíopack");
  },
};
