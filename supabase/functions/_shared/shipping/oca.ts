// =============================================================================
// _shared/shipping/oca.ts  (ADR-103 · LOG-02 · ADR-323)
//
// Adaptador de OCA e-Pak: web service SOAP/ASMX `Oep_TrackEPak.asmx`.
//
// Fuente: la documentación pública de OCA Developers, sección e-Pak,
//   https://developers.oca.com.ar/epak.html (y su versión en inglés
//   https://developers.oca.com.ar/epakenglish.html), consultada el
//   2027-01-01. La página no publica número de versión; el contrato es el
//   WSDL público del servicio (`?wsdl`), namespace `#Oca_e_Pak`.
//   Producción: https://webservice.oca.com.ar/ePak_tracking/Oep_TrackEPak.asmx
//   Prueba (QA): https://integraciones.ocadev.com.ar/epak_tracking_test/Oep_TrackEPak.asmx
// Métodos que usamos (parámetros de la doc; la forma de las RESPUESTAS no
// está en la doc: se lee la del DataSet .NET tal como la registran los
// clientes comunitarios `oca-epak` (Ruby, ombulabs) y `ocaclient`/`oca-php-api`,
// A CONFIRMAR en LOG-H01):
//   • Tarifar_Envio_Corporativo(PesoTotal, VolumenTotal m³, CodigoPostalOrigen,
//     CodigoPostalDestino, CantidadPaquetes, ValorDeclarado, Cuit, Operativa)
//     → DataSet Table { Tarifador, Precio, idTiposervicio, Ambito,
//     PlazoEntrega, Adicional, Total }.
//   • GetCentrosImposicionConServiciosByCP(CodigoPostal) → CentrosDeImposicion
//     /Centro { IdCentroImposicion, Sucursal, Calle, Numero, Localidad,
//     CodigoPostal, Provincia, Latitud, Longitud, TipoAgencia,
//     HorarioAtencion, Servicios/Servicio { IdTipoServicio, ServicioDesc } }.
//     Sólo los centros con "Entrega de paquetes" (IdTipoServicio 2) pueden
//     ser destino.
//   • IngresoORMultiplesRetiros_v2(usr, psw, xml_Datos, ConfirmarRetiro,
//     ArchivoCliente, ArchivoProceso) con el XML ROWS > cabecera ver 2.0 +
//     origenes > origen > envios > envio > destinatario + paquetes > paquete
//     → DataSet Resultado { Resumen, DetalleIngresos { Operativa,
//     OrdenRetiro, NumeroEnvio, Remito, Estado, sucursalDestino },
//     DetalleRechazos { Operativa, Remito, Motivo } }.
//   • GetPdfDeEtiquetasPorOrdenOrNumeroEnvio (A4) y …ParaEtiquetadora
//     (10x15): idOrdenRetiro, nroEnvio, logisticaInversa → PDF en Base64.
//   • Tracking_Pieza(NroDocumentoCliente, CUIT, Pieza) → DataSet Table
//     { NumeroEnvio, Descripcion_Motivo, Desdcripcion_Estado (sic), SUC, fecha }.
//   • AnularOrdenGenerada(usr, psw, IdOrdenRetiro) → códigos de la doc: 100
//     anulación exitosa, 110 usuario inválido, 120 la orden no es del usuario,
//     130 estado que no permite anular.
// LIMITACIONES (de la doc, no supuestos):
//   • ZPL (ObtenerEtiquetasZPL): la doc no describe la respuesta → not_supported;
//     labelFormats ["pdf"].
//   • Sin webhooks: seguimiento por polling con `shipping_track_schedule`
//     (capabilities.track = true; la doc no limita la consulta).
//   • La doc no ofrece un método público para validar usuario y contraseña ni
//     para buscar una orden por remito: la prueba de conexión tarifa con el
//     CUIT y la operativa, y un alta en duda NO se reintenta sola (se revisa
//     en e-Pak, como Andreani).
//
// NADA VERIFICADO contra OCA (no hay credenciales): `verified: false` en el
// registro, shipping_providers.status sigue 'skeleton' y sólo opera un
// negocio con el flag per_tenant `shipping_oca` (LOG-H01 valida).
//
// Credenciales (shipping_secrets): username / password de e-Pak. Config: cuit,
// account_number (nro de cuenta), operativa_door / operativa_branch,
// cost_center, pickup_slot (franja 1/2/3), origin_branch_id (entregás en una
// sucursal en vez de pedir retiro) y label_size (a4 | 10x15).
// =============================================================================
import { argentinaIso } from "./status.ts";
import { PROVINCE_CODES, cp4, provinceCode } from "./correoArgentino.ts";
import { child, dataSetRows, find, soapCall, textOf, xmlEscape, type SoapFault, type SoapParam, type XmlNode } from "./soap.ts";
import {
  CarrierError,
  type Address,
  type CarrierAdapter,
  type CarrierContext,
  type CreateShipmentRequest,
  type LabelSize,
  type Package,
  type PickupPoint,
  type Quote,
  type QuoteRequest,
  type ServiceType,
  type ShipmentStatus,
  type TrackingEvent,
} from "./types.ts";

export const OCA_DOC_URL = "https://developers.oca.com.ar/epak.html";
export const OCA_NS = "#Oca_e_Pak";
export const OCA_HOSTS = {
  production: "https://webservice.oca.com.ar/ePak_tracking/Oep_TrackEPak.asmx",
  sandbox: "https://integraciones.ocadev.com.ar/epak_tracking_test/Oep_TrackEPak.asmx",
} as const;

const NAME = "OCA";

export function ocaUrl(ctx: Pick<CarrierContext, "sandbox">): string {
  return ctx.sandbox ? OCA_HOSTS.sandbox : OCA_HOSTS.production;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
export interface OcaConfig {
  cuit?: string;
  account_number?: string;
  operativa_door?: string;
  operativa_branch?: string;
  cost_center: string;
  pickup_slot: "1" | "2" | "3";
  origin_branch_id?: string;
  label_size: LabelSize;
}

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

/** CUIT con guiones (##-########-#), como lo pide la doc. null si no tiene 11 dígitos. */
export function normalizeCuit(raw: string | null | undefined): string | null {
  const d = (raw ?? "").replace(/\D/g, "");
  return d.length === 11 ? `${d.slice(0, 2)}-${d.slice(2, 10)}-${d.slice(10)}` : null;
}

export function ocaConfig(ctx: Pick<CarrierContext, "config">): OcaConfig {
  const c = ctx.config;
  const cuitRaw = str(c.cuit);
  const cuit = cuitRaw ? normalizeCuit(cuitRaw) : null;
  if (cuitRaw && !cuit) throw new CarrierError("missing_config", "El CUIT de OCA tiene que tener 11 dígitos.");
  const op = (k: string) => {
    const v = str(c[k]);
    if (v && !/^\d{1,6}$/.test(v)) throw new CarrierError("missing_config", "La operativa de OCA es un número de hasta 6 dígitos.");
    return v || undefined;
  };
  const account = str(c.account_number);
  if (account && !/^[\d/]{1,10}$/.test(account)) {
    throw new CarrierError("missing_config", "El número de cuenta de OCA tiene hasta 10 caracteres (por ejemplo 111757/001).");
  }
  const cc = str(c.cost_center) || "0";
  if (!/^\d{1,10}$/.test(cc)) throw new CarrierError("missing_config", "El centro de costo de OCA es un número.");
  const slot = str(c.pickup_slot);
  const origin = str(c.origin_branch_id);
  if (origin && !/^\d{1,3}$/.test(origin)) throw new CarrierError("missing_config", "La sucursal OCA de origen es un número de hasta 3 dígitos.");
  return {
    cuit: cuit ?? undefined,
    account_number: account || undefined,
    operativa_door: op("operativa_door"),
    operativa_branch: op("operativa_branch"),
    cost_center: cc,
    pickup_slot: slot === "2" || slot === "3" ? slot : "1",
    origin_branch_id: origin || undefined,
    label_size: str(c.label_size) === "10x15" ? "10x15" : "a4",
  };
}

function credentials(ctx: CarrierContext): { usr: string; psw: string } {
  const usr = (ctx.secrets.username ?? "").trim();
  const psw = ctx.secrets.password ?? "";
  if (!usr || !psw) throw new CarrierError("missing_config", "Faltan el usuario y la contraseña de e-Pak de OCA.");
  return { usr, psw };
}

function requireCuit(cfg: OcaConfig): string {
  if (!cfg.cuit) throw new CarrierError("missing_config", "Falta el CUIT de la cuenta e-Pak de OCA.");
  return cfg.cuit;
}

function operativaFor(cfg: OcaConfig, type: ServiceType): string | undefined {
  return type === "branch" ? cfg.operativa_branch : cfg.operativa_door;
}

// ---------------------------------------------------------------------------
// SOAP
// ---------------------------------------------------------------------------
/** Fault de OCA con mensaje propio: "The document has no pages" = etiqueta todavía no disponible. */
export function ocaFault(f: SoapFault): CarrierError | null {
  if (/document has no pages|no (hay|existen) etiquetas/i.test(f.message)) {
    return new CarrierError("not_ready", "OCA todavía no generó la etiqueta de esa orden.", { retryable: true });
  }
  if (/usuario|password|contrase|login/i.test(f.message) && /inv[aá]lid|incorrect/i.test(f.message)) {
    return new CarrierError("invalid_credentials", `OCA rechazó el usuario o la contraseña de e-Pak: ${f.message}`);
  }
  return null;
}

function call(ctx: CarrierContext, method: string, params: [string, SoapParam][], opts: { write: boolean; what: string; timeoutMs?: number }) {
  return soapCall(ctx.fetch, { url: ocaUrl(ctx), ns: OCA_NS, method, params, mapFault: ocaFault, ...opts });
}

// ---------------------------------------------------------------------------
// Estados
// ---------------------------------------------------------------------------
function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Estado de OCA (texto de Tracking_Pieza, sin la sucursal) → estado
 * normalizado. Los textos de referencia son los de la respuesta registrada
 * ("En proceso de Admision", "En Espera de Retiro por Sucursal", "Entregado");
 * el resto se mapea por texto (A CONFIRMAR en LOG-H01).
 */
export function mapOcaStatus(estado: string | null | undefined): ShipmentStatus | null {
  const s = norm((estado ?? "").replace(/\s+-\s+Suc:.*$/i, ""));
  if (!s) return null;
  if (/anulad|cancelad/.test(s)) return "cancelled";
  if (/devuelto|devolucion|retorno al remitente|en retorno/.test(s)) return "returned";
  if (/no entregad|visita|ausente|domicilio cerrado|sin exito|rechazad|direccion (incorrecta|inexistente)/.test(s)) return "failed_attempt";
  if (/entregad/.test(s)) return "delivered";
  if (/espera de retiro|disponible para retir|para retirar en sucursal/.test(s)) return "ready_for_pickup";
  if (/en distribucion|en reparto|salida a reparto|en camino al domicilio/.test(s)) return "out_for_delivery";
  if (/en proceso de admision|pre ?admision|orden de retiro|pendiente de retiro|ingresad/.test(s)) return "created";
  if (/retirad|admitid|recepcion|recibid/.test(s)) return "picked_up";
  if (/en viaje|transito|transferencia|arribo|despacho|clasificacion|en planta/.test(s)) return "in_transit";
  return null;
}

// ---------------------------------------------------------------------------
// Payloads (exportados para los tests con fixtures)
// ---------------------------------------------------------------------------
function kgTotal(packages: Package[]): number {
  const kg = packages.reduce((a, p) => a + Math.max(0, Number(p.weight_kg) || 0), 0);
  if (packages.length === 0 || kg <= 0) throw new CarrierError("validation", "Cargá el peso y las medidas del paquete.");
  return Math.ceil(Math.round(kg * 10_000) / 100) / 100;
}

/** Volumen total en m³ (la doc: "Volumen Total del envío expresado en metros cúbicos"). */
export function volumenM3(packages: Package[]): number {
  const cm3 = packages.reduce(
    (a, p) => a + Math.max(0, Number(p.length_cm) || 0) * Math.max(0, Number(p.width_cm) || 0) * Math.max(0, Number(p.height_cm) || 0),
    0,
  );
  return Math.max(0.000001, Math.round(cm3) / 1_000_000);
}

export function tarifaParams(req: QuoteRequest, cuit: string, operativa: string): [string, SoapParam][] {
  const from = cp4(req.origin.postal_code);
  const to = cp4(req.destination.postal_code);
  if (!from) throw new CarrierError("validation", "El código postal de origen no es válido.");
  if (!to) throw new CarrierError("validation", "El código postal de destino no es válido.");
  return [
    ["PesoTotal", kgTotal(req.packages).toFixed(2)],
    ["VolumenTotal", volumenM3(req.packages).toFixed(6)],
    ["CodigoPostalOrigen", from],
    ["CodigoPostalDestino", to],
    ["CantidadPaquetes", req.packages.length],
    ["ValorDeclarado", Math.max(0, Math.round(Number(req.declared_value) || 0))],
    ["Cuit", cuit],
    ["Operativa", operativa],
  ];
}

const num = (v: string | undefined) => {
  const n = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : NaN;
};

/** Primera fila de la tarifa → Quote (null si OCA no tarifó: DataSet vacío). */
export function parseTarifa(result: XmlNode | null, type: ServiceType, operativa: string): Quote | null {
  const row = dataSetRows(result, "Table")[0];
  if (!row) return null;
  const total = num(row.Total);
  const precio = num(row.Precio);
  const cost = Number.isFinite(total) && total > 0 ? total : precio;
  if (!Number.isFinite(cost) || cost <= 0) return null;
  const days = Math.round(num(row.PlazoEntrega));
  return {
    provider_key: "oca",
    service_type: type,
    service_code: operativa,
    service_name: `OCA ${type === "branch" ? "a sucursal" : "a domicilio"}${row.Ambito ? ` (${row.Ambito})` : ""}`,
    cost: Math.round(cost * 100) / 100,
    currency: "ARS",
    ...(Number.isFinite(days) && days > 0 ? { eta_days: { min: days, max: days } } : {}),
  };
}

/** Centros de imposición con "Entrega de paquetes" (los únicos que sirven de destino). */
export function parseCentros(result: XmlNode | null, postalCode?: string): PickupPoint[] {
  const list = find(result, "CentrosDeImposicion");
  const want = Number(cp4(postalCode) ?? NaN);
  const out: (PickupPoint & { _d: number })[] = [];
  for (const c of list?.children ?? []) {
    if (c.name.toLowerCase() !== "centro") continue;
    const id = textOf(c, "IdCentroImposicion");
    if (!/^\d{1,6}$/.test(id)) continue;
    const servicios = child(c, "Servicios");
    if (servicios) {
      const entrega = servicios.children.some((s) => textOf(s, "IdTipoServicio") === "2" || /entrega/i.test(textOf(s, "ServicioDesc")));
      if (!entrega) continue;
    }
    const pc = textOf(c, "CodigoPostal") || undefined;
    const lat = num(textOf(c, "Latitud"));
    const lng = num(textOf(c, "Longitud"));
    const hours = textOf(c, "HorarioAtencion");
    const d = Number(cp4(pc) ?? NaN);
    out.push({
      id,
      name: textOf(c, "Sucursal") || `OCA ${id}`,
      address: [textOf(c, "Calle"), textOf(c, "Numero")].filter(Boolean).join(" "),
      city: textOf(c, "Localidad") || undefined,
      province: textOf(c, "Provincia") || undefined,
      postal_code: pc,
      hours: hours && !/^a confirmar$/i.test(hours) ? hours.slice(0, 200) : undefined,
      lat: Number.isFinite(lat) && lat !== 0 ? lat : undefined,
      lng: Number.isFinite(lng) && lng !== 0 ? lng : undefined,
      kind: /sucursal/i.test(textOf(c, "TipoAgencia")) ? "branch" : "point",
      _d: Number.isFinite(want) && Number.isFinite(d) ? Math.abs(d - want) : Number.MAX_SAFE_INTEGER,
    });
  }
  out.sort((x, y) => x._d - y._d || x.name.localeCompare(y.name));
  return out.map(({ _d, ...p }) => p);
}

/** nroremito (máx. 30): el id del envío de NinjaSoft sin guiones, recortado. */
export function nroRemito(reference: string): string {
  return reference.replace(/-/g, "").slice(0, 30);
}

/** Próximo día hábil (lun a vie) en Argentina, AAAAMMDD: fecha del retiro. */
export function fechaRetiro(now: Date): string {
  const ar = new Date(now.getTime() - 3 * 3600_000);
  do ar.setUTCDate(ar.getUTCDate() + 1);
  while (ar.getUTCDay() === 0 || ar.getUTCDay() === 6);
  return ar.toISOString().slice(0, 10).replace(/-/g, "");
}

/** Texto para el XML: la doc pide evitar | & < > (rompen su parser). */
const clean = (v: unknown, max: number) =>
  String(v ?? "")
    .replace(/[|&<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/** Provincia por nombre (máx. 30 en la doc: CABA y PBA van con el nombre corto). */
const OCA_PROVINCE: Record<string, string> = { C: "Capital Federal", B: "Buenos Aires" };

function provinciaName(a: Address): string {
  const code = provinceCode(a.province ?? "") ?? provinceCode(a.postal_code);
  return code ? (OCA_PROVINCE[code] ?? PROVINCE_CODES[code]!) : clean(a.province, 30);
}

const attrs = (o: Record<string, string>) =>
  Object.entries(o)
    .map(([k, v]) => `${k}="${xmlEscape(v)}"`)
    .join(" ");

const dec2 = (v: number) => Math.max(0, Number(v) || 0).toFixed(2);

/** XML_Datos de IngresoORMultiplesRetiros_v2 (estructura de la doc, ver 2.0). */
export function ingresoXml(req: CreateShipmentRequest, cfg: OcaConfig, now: Date): string {
  if (!cfg.account_number) throw new CarrierError("missing_config", "Falta el número de cuenta de OCA (te lo da OCA con la cuenta e-Pak).");
  const operativa = operativaFor(cfg, req.service_type);
  if (!operativa) {
    throw new CarrierError("missing_config", `Falta la operativa de OCA ${req.service_type === "branch" ? "a sucursal" : "a domicilio"}.`);
  }
  if (req.service_code && /^\d{1,6}$/.test(req.service_code) && req.service_code !== operativa) {
    throw new CarrierError("validation", "La tarifa elegida no coincide con la operativa configurada: cotizá de nuevo.");
  }
  kgTotal(req.packages);

  const o = req.origin;
  const oCp = cp4(o.postal_code);
  if (!clean(o.street, 30) || !clean(o.number, 5) || !oCp || !clean(o.city, 30)) {
    throw new CarrierError("validation", "Completá calle, número, CP y localidad de despacho (Configuración > Envíos > OCA).");
  }
  const branchOrigin = Boolean(cfg.origin_branch_id);
  const email = clean(req.sender.email, 100);
  if (!branchOrigin && !email) throw new CarrierError("validation", "OCA exige un email de contacto para el retiro: cargalo en la sucursal.");

  const name = clean(req.recipient.name, 60);
  if (!name) throw new CarrierError("validation", "Falta el nombre del destinatario.");
  const parts = name.split(" ");
  const apellido = parts.length > 1 ? parts[parts.length - 1]! : name;
  const nombre = parts.length > 1 ? parts.slice(0, -1).join(" ") : name;

  const d = req.destination;
  const dCp = cp4(d.postal_code);
  if (!dCp) throw new CarrierError("validation", "El código postal de destino no es válido.");
  const branch = req.service_type === "branch";
  const idci = branch ? (req.pickup_point_id ?? "").trim() : "0";
  if (branch && !/^\d{1,3}$/.test(idci)) throw new CarrierError("validation", "Elegí la sucursal OCA donde retira el destinatario.");
  if (!branch && (!clean(d.street, 30) || !clean(d.number, 5) || !clean(d.city, 30))) {
    throw new CarrierError("validation", "Completá calle, número y localidad del destino.");
  }
  const desc = clean(req.description, 100);

  const origen = attrs({
    calle: clean(o.street, 30),
    nro: clean(o.number, 5),
    piso: clean(o.floor, 2),
    depto: clean(o.apartment, 4),
    cp: oCp,
    localidad: clean(o.city, 30),
    provincia: clean(provinciaName(o), 30),
    contacto: clean(req.sender.name, 30),
    email,
    solicitante: clean(req.sender.name, 30),
    observaciones: desc || "Envio NinjaSoft",
    centrocosto: cfg.cost_center,
    idfranjahoraria: cfg.pickup_slot,
    idcentroimposicionorigen: cfg.origin_branch_id ?? "0",
    fecha: fechaRetiro(now),
  });
  const dest = attrs({
    apellido: clean(apellido, 30),
    nombre: clean(nombre, 30),
    calle: clean(d.street, 30),
    nro: clean(d.number, 5),
    piso: clean(d.floor, 6),
    depto: clean(d.apartment, 4),
    localidad: clean(d.city, 30),
    provincia: clean(provinciaName(d), 30),
    cp: dCp,
    telefono: clean(req.recipient.phone, 30),
    email: clean(req.recipient.email, 100),
    idci,
    celular: clean(req.recipient.phone, 15),
    observaciones: clean(d.reference, 100),
  });
  const paquetes = req.packages
    .map(
      (p) =>
        `<paquete ${attrs({
          alto: dec2(p.height_cm),
          ancho: dec2(p.width_cm),
          largo: dec2(p.length_cm),
          peso: dec2(Math.max(0.01, Number(p.weight_kg) || 0)),
          // "valor" sólo con seguro de OCA; si no, 0 (doc).
          valor: "0",
          cant: "1",
        })} />`,
    )
    .join("");
  return (
    `<?xml version="1.0" encoding="iso-8859-1" standalone="yes"?>` +
    `<ROWS><cabecera ${attrs({ ver: "2.0", nrocuenta: cfg.account_number })} />` +
    `<origenes><origen ${origen}><envios>` +
    `<envio ${attrs({ idoperativa: operativa, nroremito: nroRemito(req.reference) })}>` +
    `<destinatario ${dest} /><paquetes>${paquetes}</paquetes></envio>` +
    `</envios></origen></origenes></ROWS>`
  );
}

export interface IngresoResult {
  orden_retiro: string;
  numero_envio: string;
  estado?: string;
}

/** Resultado del alta: rechazos → validation; sin orden → en duda. */
export function parseIngreso(result: XmlNode | null): IngresoResult {
  const rechazos = dataSetRows(result, "DetalleRechazos");
  if (rechazos.length > 0) {
    const motivos = rechazos
      .map((r) => r.Motivo)
      .filter(Boolean)
      .join(" · ");
    throw new CarrierError("validation", `OCA rechazó el envío: ${motivos || "sin motivo"}`.slice(0, 300));
  }
  const ok = dataSetRows(result, "DetalleIngresos")[0];
  if (!ok || !/^\d{1,12}$/.test(ok.OrdenRetiro ?? "")) {
    throw new CarrierError("unknown", "OCA respondió sin la orden de retiro: revisá en e-Pak si se creó antes de reintentar.", { uncertain: true });
  }
  return { orden_retiro: ok.OrdenRetiro!, numero_envio: (ok.NumeroEnvio ?? "").trim(), estado: ok.Estado || undefined };
}

/** Tracking_Pieza → eventos normalizados (fecha sin zona = Argentina). */
export function parseTracking(result: XmlNode | null, now: Date): TrackingEvent[] {
  const out: TrackingEvent[] = [];
  for (const r of dataSetRows(result, "Table")) {
    const estado = (r.Desdcripcion_Estado ?? r.Descripcion_Estado ?? "").trim();
    if (!estado) continue;
    const motivo = (r.Descripcion_Motivo ?? "").trim();
    const suc = (r.SUC ?? "").replace(/^Suc:\s*/i, "").trim();
    const raw = (r.fecha ?? "").trim();
    out.push({
      status: mapOcaStatus(estado),
      carrier_status: estado.slice(0, 120),
      ...(motivo && !/^sin motivo$/i.test(motivo) ? { description: motivo.slice(0, 200) } : {}),
      ...(suc ? { location: suc.slice(0, 120) } : {}),
      occurred_at: argentinaIso(raw) ?? now.toISOString(),
      external_event_id: `oca:${raw}|${estado}`.slice(0, 200),
    });
  }
  return out;
}

/** Base64 → bytes (atob existe en Deno y en Node 16+). */
function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const ORDER_ID = /^\d{1,12}$/;

// ---------------------------------------------------------------------------
// Adaptador
// ---------------------------------------------------------------------------
export const ocaAdapter: CarrierAdapter = {
  key: "oca",
  name: NAME,
  // Lo documentado: el alta agenda el retiro (pickup); sin webhooks ni ZPL con respuesta documentada.
  capabilities: { quote: true, label: true, points: true, track: true, cancel: true, webhooks: false, pickup: true },
  labelFormats: ["pdf"],

  mapStatus(carrierStatus) {
    return mapOcaStatus(carrierStatus);
  },

  async testConnection(ctx) {
    const cfg = ocaConfig(ctx);
    credentials(ctx);
    const cuit = requireCuit(cfg);
    if (!cfg.account_number) throw new CarrierError("missing_config", "Falta el número de cuenta de OCA.");
    const ops = (["door", "branch"] as const).filter((t) => operativaFor(cfg, t));
    if (ops.length === 0) throw new CarrierError("missing_config", "Cargá al menos una operativa de OCA (a domicilio o a sucursal).");
    const cp = cp4(str(ctx.config.origin_postal_code)) ?? "1000";
    for (const t of ops) {
      const op = operativaFor(cfg, t)!;
      const sample: QuoteRequest = {
        origin: { postal_code: cp },
        destination: { postal_code: cp },
        packages: [{ weight_kg: 1, length_cm: 10, width_cm: 10, height_cm: 10 }],
        declared_value: 0,
      };
      const r = await call(ctx, "Tarifar_Envio_Corporativo", tarifaParams(sample, cuit, op), { write: false, what: "Prueba de OCA" });
      if (!parseTarifa(r, t, op)) {
        throw new CarrierError("invalid_credentials", `OCA no tarifa la operativa ${op} con el CUIT ${cuit}: revisá los datos con tu ejecutivo.`);
      }
    }
    return {
      ok: true,
      detail: `OCA tarifa ${ops.length === 2 ? "las dos operativas" : "la operativa"} con tu CUIT. El usuario y la contraseña de e-Pak se validan al crear el primer envío.`,
    };
  },

  async quote(ctx, req) {
    const cfg = ocaConfig(ctx);
    const cuit = requireCuit(cfg);
    const types = (req.service_type ? [req.service_type] : (["door", "branch"] as ServiceType[])).filter((t) => operativaFor(cfg, t));
    if (types.length === 0) throw new CarrierError("missing_config", "Falta la operativa de OCA para ese tipo de entrega.");
    const out: Quote[] = [];
    for (const t of types) {
      const op = operativaFor(cfg, t)!;
      const r = await call(ctx, "Tarifar_Envio_Corporativo", tarifaParams(req, cuit, op), { write: false, what: "Cotización de OCA" });
      const q = parseTarifa(r, t, op);
      if (q) out.push(q);
    }
    if (out.length === 0) throw new CarrierError("validation", "OCA no devolvió tarifa para ese destino con tu CUIT y operativa.");
    return out.sort((a, b) => a.cost - b.cost);
  },

  async listPoints(ctx, q) {
    const cp = cp4(q.postal_code);
    if (!cp) throw new CarrierError("validation", "El código postal no es válido.");
    const r = await call(ctx, "GetCentrosImposicionConServiciosByCP", [["CodigoPostal", cp]], { write: false, what: "Sucursales de OCA" });
    return parseCentros(r, cp);
  },

  async create(ctx, req) {
    const cfg = ocaConfig(ctx);
    const { usr, psw } = credentials(ctx);
    const xml = ingresoXml(req, cfg, ctx.now()); // valida todo antes de escribir
    const r = await call(
      ctx,
      "IngresoORMultiplesRetiros_v2",
      [
        ["usr", usr],
        ["psw", psw],
        ["xml_Datos", xml],
        ["ConfirmarRetiro", true],
        ["ArchivoCliente", ""],
        ["ArchivoProceso", ""],
      ],
      { write: true, what: "Alta en OCA", timeoutMs: 30_000 },
    );
    const ing = parseIngreso(r);
    return {
      external_id: ing.orden_retiro,
      tracking_number: ing.numero_envio,
      status: "created",
      carrier_status: ing.estado ?? "Orden de retiro ingresada",
    };
  },

  async label(ctx, ref, format) {
    if (format && format !== "pdf") throw new CarrierError("not_supported", "OCA no documenta la respuesta de la etiqueta ZPL: se entrega en PDF.");
    if (!ORDER_ID.test(ref.external_id)) throw new CarrierError("not_found", "El envío no tiene una orden de retiro de OCA válida.");
    const cfg = ocaConfig(ctx);
    const method = cfg.label_size === "10x15" ? "GetPdfDeEtiquetasPorOrdenOrNumeroEnvioParaEtiquetadora" : "GetPdfDeEtiquetasPorOrdenOrNumeroEnvio";
    const nro = /^\d{19}$/.test(ref.tracking_number) ? ref.tracking_number : null;
    const r = await call(
      ctx,
      method,
      [
        ["idOrdenRetiro", ref.external_id],
        ["nroEnvio", nro],
        ["logisticaInversa", false],
      ],
      { write: false, what: "Etiqueta de OCA", timeoutMs: 30_000 },
    );
    let bytes: Uint8Array;
    try {
      bytes = fromBase64(r.text.trim());
    } catch {
      bytes = new Uint8Array();
    }
    if (bytes.length < 5 || String.fromCharCode(...bytes.slice(0, 5)) !== "%PDF-") {
      throw new CarrierError("not_ready", "OCA todavía no devolvió la etiqueta en PDF.", { retryable: true });
    }
    return { format: "pdf", size: cfg.label_size, mime: "application/pdf", bytes };
  },

  async track(ctx, ref) {
    const pieza = (ref.tracking_number ?? "").trim();
    if (!/^\d{19}$/.test(pieza)) throw new CarrierError("not_ready", "OCA todavía no asignó el número de envío.");
    const cfg = ocaConfig(ctx);
    const r = await call(
      ctx,
      "Tracking_Pieza",
      [
        ["CUIT", cfg.cuit ?? null],
        ["Pieza", pieza],
      ],
      { write: false, what: "Seguimiento de OCA" },
    );
    return parseTracking(r, ctx.now());
  },

  async cancel(ctx, ref) {
    if (!ORDER_ID.test(ref.external_id)) throw new CarrierError("not_found", "El envío no tiene una orden de retiro de OCA válida.");
    const { usr, psw } = credentials(ctx);
    const r = await call(
      ctx,
      "AnularOrdenGenerada",
      [
        ["usr", usr],
        ["psw", psw],
        ["IdOrdenRetiro", ref.external_id],
      ],
      { write: true, what: "Anulación en OCA" },
    );
    const row = dataSetRows(r)[0] ?? {};
    const code = (row.IdResult ?? row.Id ?? row.Codigo ?? row.CodigoResultado ?? "").trim();
    const msg = (row.Mensaje ?? row.Descripcion ?? "").trim();
    if (code === "100") return;
    if (code === "110") throw new CarrierError("invalid_credentials", msg || "OCA: usuario inválido.");
    if (code === "120") throw new CarrierError("not_found", msg || "OCA: la orden no fue generada por este usuario.");
    if (code === "130") throw new CarrierError("not_supported", `OCA ya no permite anular la orden (${msg || "estado incorrecto"}): gestionalo desde e-Pak.`);
    throw new CarrierError("unknown", `OCA no confirmó la anulación${msg ? `: ${msg}` : ""}. Revisá la orden en e-Pak.`);
  },
};
