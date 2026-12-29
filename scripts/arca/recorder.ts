// =============================================================================
// Núcleo del grabador de fixtures SOAP de ARCA (FIS-004 · ADR-233).
//
// Corre los casos contra HOMOLOGACIÓN con el cliente de la Edge
// (_shared/arca/client.ts) y un fetch que guarda cada request y response. Todo
// pasa por el saneador (tests/fixtures/arca/sanitize.ts) y por assertClean()
// antes de escribirse: si algo queda sin sanear, ese archivo no se escribe.
//
// La red, la firma del TRA, el cache de tickets y la escritura se inyectan:
// el CLI (scripts/arca-record-fixtures.mjs) pone los reales y los tests el
// ARCA falso (tests/fixtures/arca/fakeArca.ts). Cualquier URL que no sea de
// homologación corta la grabación antes de salir a la red.
// =============================================================================
import { createWsfeClient, loginCms, postSoap, type FetchLike, type SoapCall } from "../../supabase/functions/_shared/arca/client.ts";
import { DEFAULT_ENDPOINTS } from "../../supabase/functions/_shared/arca/config.ts";
import { arDate, breakdownFromSale, type TaxLine } from "../../supabase/functions/_shared/arca/comprobante.ts";
import { PADRON_ENDPOINTS, PADRON_SERVICE, buildGetPersonaV2, parsePersonaV2 } from "../../supabase/functions/_shared/arca/padron.ts";
import { classifyWsaaFault, ticketUsable, type AccessTicket } from "../../supabase/functions/_shared/arca/wsaa.ts";
import type { CbteDetalle, WsfeAuth } from "../../supabase/functions/_shared/arca/wsfe.ts";
import { createSanitizer } from "../../tests/fixtures/arca/sanitize.ts";

export const HOMO_ENDPOINTS = {
  wsaa: DEFAULT_ENDPOINTS.homologacion.wsaa,
  wsfe: DEFAULT_ENDPOINTS.homologacion.wsfe,
  padron: PADRON_ENDPOINTS.homologacion,
} as const;

/** Hosts de homologación escritos a mano: no salen del mismo config que se quiere vigilar. */
export const HOMO_HOSTS = new Set(["wsaahomo.afip.gov.ar", "wswhomo.afip.gov.ar", "awshomo.afip.gov.ar"]);
for (const u of Object.values(HOMO_ENDPOINTS)) {
  if (!HOMO_HOSTS.has(new URL(u).hostname)) throw new Error(`Endpoint de homologación inesperado: ${u}`);
}

/** Corta si la URL no es de homologación de ARCA. */
export function assertHomologacion(url: string): void {
  let host = "";
  try {
    const u = new URL(url);
    host = u.protocol === "https:" ? u.hostname : "";
  } catch {
    host = "";
  }
  if (!HOMO_HOSTS.has(host)) {
    throw new Error(`El grabador sólo habla con homologación de ARCA; se rechazó ${host || "una URL inválida"}`);
  }
}

export interface Exchange {
  url: string;
  action: string;
  request: string;
  status: number;
  response: string;
}

/** fetch que verifica el host y deja request/response crudos en `log`. */
export function recordingFetch(inner: FetchLike, log: Exchange[]): FetchLike {
  return async (url, init) => {
    assertHomologacion(url);
    const ex: Exchange = { url, action: init.headers.SOAPAction ?? "", request: init.body, status: 0, response: "" };
    log.push(ex);
    const r = await inner(url, init);
    const text = await r.text();
    ex.status = r.status;
    ex.response = text;
    return { status: r.status, text: async () => text };
  };
}

export type Parser =
  | "wsaa"
  | "FEDummy"
  | "FECompUltimoAutorizado"
  | "FECAESolicitar"
  | "FECompConsultar"
  | "FEParamGetPtosVenta"
  | "FEParamGetTiposIva"
  | "FECAEAConsultar"
  | "padron";

export interface ManifestEntry {
  /** Archivo de la response, `<op>-<caso>.xml`. */
  file: string;
  /** Archivo del request, `<op>-<caso>.request.xml`. */
  request: string;
  op: string;
  caso: string;
  parser: Parser;
  status: number;
  /** Datos del caso que el test cruza con otros archivos (números, no secretos). */
  meta?: Record<string, number | string | null>;
}

export interface Manifest {
  version: 1;
  source: "homologacion" | "dry-run";
  entries: ManifestEntry[];
  skipped: { caso: string; reason: string }[];
}

export interface TicketCache {
  get(service: string): AccessTicket | null;
  set(service: string, ticket: AccessTicket): void;
}

export interface RecorderDeps {
  /** fetch real (o el falso); el grabador lo envuelve con recordingFetch. */
  fetch: FetchLike;
  source: Manifest["source"];
  /** CUIT del certificado (representada). */
  cuit: string;
  /** CMS del TRA firmado para un servicio; null si no hay certificado. */
  signTra(service: string): string | null;
  tickets: TicketCache;
  /** Punto de venta de homologación (por defecto 1). */
  pv?: number;
  /** CUIT del receptor de la Factura A (por defecto, la del emisor). */
  receptorCuitA?: string;
  /** CUIT a consultar en el padrón A5 (por defecto, la del emisor); null = no grabar padrón. */
  padronCuit?: string | null;
  /** Valores que no pueden quedar en ningún archivo (CN del certificado, etc.). */
  secrets?: string[];
  now?: Date;
  /** Borra lo grabado antes (los *.xml y el manifest). */
  clear(): void;
  write(name: string, content: string): void;
  log?(line: string): void;
}

const WSFE_SERVICE = "wsfe";

export async function recordFixtures(deps: RecorderDeps): Promise<Manifest> {
  const now = deps.now ?? new Date();
  const log = deps.log ?? (() => {});
  const pv = deps.pv ?? 1;
  const cuit = deps.cuit.replace(/\D/g, "");
  const sanitizer = createSanitizer({ emitterCuit: cuit, recordedAt: now, secrets: deps.secrets });
  const exchanges: Exchange[] = [];
  const fetcher = recordingFetch(deps.fetch, exchanges);
  const ws = createWsfeClient({ fetch: fetcher, endpoints: HOMO_ENDPOINTS, queryTimeoutMs: 20_000, emitTimeoutMs: 40_000 });
  const manifest: Manifest = { version: 1, source: deps.source, entries: [], skipped: [] };
  const files = new Map<string, string>();

  const skip = (caso: string, reason: string) => {
    manifest.skipped.push({ caso, reason });
    log(`  --   ${caso}: ${reason}`);
  };

  /** Sanea y guarda la última llamada (en memoria: se escribe todo al final). */
  const save = (op: string, caso: string, parser: Parser, meta?: ManifestEntry["meta"]) => {
    const ex = exchanges[exchanges.length - 1];
    if (!ex || !ex.response) return skip(`${op}-${caso}`, "sin respuesta");
    const req = sanitizer.sanitize(ex.request);
    const res = sanitizer.sanitize(ex.response);
    sanitizer.assertClean(req);
    sanitizer.assertClean(res);
    const file = `${op}-${caso}.xml`;
    const request = `${op}-${caso}.request.xml`;
    files.set(file, res);
    files.set(request, req);
    manifest.entries.push({ file, request, op, caso, parser, status: ex.status, ...(meta ? { meta } : {}) });
    log(`  OK   ${file}`);
  };

  const isTransport = (c: SoapCall<unknown>) => c.transport || !c.parsed;

  // --- FEDummy (sin certificado) -------------------------------------------------
  const d = await ws.dummy();
  if (isTransport(d)) skip("FEDummy-ok", `sin respuesta (${d.error})`);
  else save("FEDummy", "ok", "FEDummy");

  // --- WSAA ------------------------------------------------------------------------
  const ticketFor = async (service: string, caso: string): Promise<AccessTicket | null> => {
    const cached = deps.tickets.get(service);
    if (cached && ticketUsable(cached.expirationTime)) {
      skip(`loginCms-${caso}`, "ticket guardado vigente: no hubo loginCms que grabar");
      return cached;
    }
    const cms = deps.signTra(service);
    if (!cms) {
      skip(`loginCms-${caso}`, "sin certificado");
      return null;
    }
    sanitizer.addSecret(cms);
    const r = await loginCms(fetcher, HOMO_ENDPOINTS.wsaa, cms, 30_000);
    if (r.transport || !r.result) {
      skip(`loginCms-${caso}`, `sin respuesta (${r.error})`);
      return null;
    }
    if (r.result.ok) {
      sanitizer.addSecret(r.result.ticket.token, r.result.ticket.sign);
      save("loginCms", caso, "wsaa");
      deps.tickets.set(service, r.result.ticket);
      return r.result.ticket;
    }
    const already = classifyWsaaFault(r.result.code) === "already";
    save("loginCms", already ? `${caso}-already` : `${caso}-fault`, "wsaa");
    return null;
  };

  const wsfeTicket = await ticketFor(WSFE_SERVICE, "wsfe");
  if (wsfeTicket) {
    sanitizer.addSecret(wsfeTicket.token, wsfeTicket.sign);
    const auth: WsfeAuth = { token: wsfeTicket.token, sign: wsfeTicket.sign, cuit };
    await recordWsfe(auth);
  } else {
    skip("wsfe", "sin ticket de WSAA para wsfe: no se graban los casos de WSFEv1 con autenticación");
  }

  async function recordWsfe(auth: WsfeAuth) {
    const fch = arDate(now);
    const det = (letter: "A" | "B", nro: number, lines: TaxLine[], total: number, doc: { tipo: number; nro: string; cond: number }): CbteDetalle => ({
      ...breakdownFromSale(letter, { total }, lines),
      Concepto: 1,
      DocTipo: doc.tipo,
      DocNro: doc.nro,
      CbteDesde: nro,
      CbteHasta: nro,
      CbteFch: fch,
      MonId: "PES",
      MonCotiz: 1,
      CondicionIVAReceptorId: doc.cond,
    });
    const iva = (rate: number, base: number, id: number): TaxLine => ({
      kind: "iva",
      tax: "iva",
      rate_code: String(rate),
      rate,
      base,
      amount: Math.round(base * rate) / 100,
      arca_id: id,
    });
    const codes = (c: { errors: { code: string }[]; observaciones?: { code: string }[] }) =>
      [...c.errors, ...(c.observaciones ?? [])].map((e) => e.code).join(", ") || "sin códigos";
    const why = (c: SoapCall<{ errors: { code: string }[] }>) => c.error ?? (c.parsed ? codes(c.parsed) : "respuesta ilegible");

    // Factura B a consumidor final.
    const uB = await ws.ultimo(auth, pv, 6);
    if (isTransport(uB) || uB.parsed!.errors.length || uB.parsed!.nro == null) {
      return skip("FECompUltimoAutorizado-b", `sin número (${why(uB)})`);
    }
    save("FECompUltimoAutorizado", "b", "FECompUltimoAutorizado", { pv, tipo: 6 });
    const nroB = uB.parsed!.nro + 1;
    const cf = { tipo: 99, nro: "0", cond: 5 };
    const sB = await ws.solicitar(auth, pv, 6, det("B", nroB, [iva(21, 100, 5)], 121, cf));
    let aprobadoB = false;
    if (isTransport(sB)) skip("FECAESolicitar-b-aprobado", `sin respuesta (${sB.error}): revisá FECompUltimoAutorizado antes de volver a grabar`);
    else if (sB.parsed!.resultado === "A" && sB.parsed!.cae) {
      aprobadoB = true;
      save("FECAESolicitar", "b-aprobado", "FECAESolicitar", { pv, tipo: 6, nro: nroB });
    } else skip("FECAESolicitar-b-aprobado", `ARCA no lo aprobó (${codes(sB.parsed!)}): queda el sintético`);

    if (aprobadoB) {
      const c = await ws.consultar(auth, pv, 6, nroB);
      if (!isTransport(c) && c.parsed!.found) save("FECompConsultar", "b", "FECompConsultar", { pv, tipo: 6, nro: nroB });
      else skip("FECompConsultar-b", "no devolvió el comprobante");
    }

    // Rechazo 10016: un número que saltea uno.
    const ultimoB = aprobadoB ? nroB : nroB - 1;
    const sSkip = await ws.solicitar(auth, pv, 6, det("B", ultimoB + 2, [iva(21, 100, 5)], 121, cf));
    if (isTransport(sSkip)) skip("FECAESolicitar-rechazo-10016", `sin respuesta (${sSkip.error})`);
    else if ([...sSkip.parsed!.errors, ...sSkip.parsed!.observaciones].some((e) => e.code === "10016")) {
      save("FECAESolicitar", "rechazo-10016", "FECAESolicitar", { pv, tipo: 6, nro: ultimoB + 2 });
    } else skip("FECAESolicitar-rechazo-10016", `ARCA no devolvió 10016 (${sSkip.parsed!.resultado ?? "?"}: ${codes(sSkip.parsed!)})`);

    // Factura A a un responsable inscripto con 21 % y 10,5 %.
    const uA = await ws.ultimo(auth, pv, 1);
    if (isTransport(uA) || uA.parsed!.errors.length || uA.parsed!.nro == null) {
      skip("FECompUltimoAutorizado-a", `sin número (${why(uA)})`);
    } else {
      save("FECompUltimoAutorizado", "a", "FECompUltimoAutorizado", { pv, tipo: 1 });
      const receptor = (deps.receptorCuitA ?? cuit).replace(/\D/g, "");
      const sA = await ws.solicitar(auth, pv, 1, det("A", uA.parsed!.nro + 1, [iva(21, 100, 5), iva(10.5, 100, 4)], 231.5, { tipo: 80, nro: receptor, cond: 1 }));
      if (isTransport(sA)) skip("FECAESolicitar-a-observaciones", `sin respuesta (${sA.error})`);
      else {
        const p = sA.parsed!;
        const caso = p.observaciones.length ? "a-observaciones" : p.resultado === "A" ? "a-aprobado" : "a-rechazado";
        if (caso !== "a-observaciones") skip("FECAESolicitar-a-observaciones", `ARCA no devolvió observaciones; se graba como ${caso}`);
        save("FECAESolicitar", caso, "FECAESolicitar", { pv, tipo: 1, nro: uA.parsed!.nro + 1 });
      }
    }

    skip("FECAESolicitar-error-501", "no se puede provocar en homologación: queda el sintético CAE_TRANSITORIO");

    // Parámetros.
    const ptos = await ws.param(auth, "ptos_venta");
    if (isTransport(ptos)) skip("FEParamGetPtosVenta-lista", `sin respuesta (${ptos.error})`);
    else save("FEParamGetPtosVenta", "lista", "FEParamGetPtosVenta");
    const tiposIva = await ws.param(auth, "tipos_iva");
    if (isTransport(tiposIva)) skip("FEParamGetTiposIva-lista", `sin respuesta (${tiposIva.error})`);
    else save("FEParamGetTiposIva", "lista", "FEParamGetTiposIva");

    // CAEA de la quincena en curso (sólo consulta: no se pide uno nuevo).
    const periodo = Number(fch.slice(0, 6));
    const orden = Number(fch.slice(6, 8)) <= 15 ? 1 : 2;
    const caea = await ws.caeaConsultar(auth, periodo, orden);
    if (isTransport(caea)) skip("FECAEAConsultar-quincena", `sin respuesta (${caea.error})`);
    else save("FECAEAConsultar", "quincena", "FECAEAConsultar", { orden });
  }

  // --- Padrón A5 ---------------------------------------------------------------------
  const padronCuit = deps.padronCuit === undefined ? cuit : deps.padronCuit;
  if (padronCuit) {
    const t = await ticketFor(PADRON_SERVICE, "padron");
    if (t) {
      sanitizer.addSecret(t.token, t.sign);
      const r = await postSoap(fetcher, HOMO_ENDPOINTS.padron, buildGetPersonaV2({ token: t.token, sign: t.sign, cuitRepresentada: cuit }, padronCuit), "", 15_000);
      if (r.transport) skip("getPersona_v2", `sin respuesta (${r.error})`);
      else {
        const p = parsePersonaV2(r.text, padronCuit);
        save("getPersona_v2", p.status === "ok" ? "persona" : p.status === "no_encontrado" ? "no-encontrado" : "error", "padron");
      }
    } else skip("getPersona_v2", "sin ticket de WSAA para el padrón (¿el certificado tiene ws_sr_constancia_inscripcion?)");
  } else skip("getPersona_v2", "padrón desactivado");

  // --- escritura ---------------------------------------------------------------------
  // Sin nada grabado (ARCA caído, sin ticket) no se toca lo que ya está en el repo.
  if (manifest.entries.length === 0) {
    log("  --   no se grabó ningún caso: no se tocan los fixtures existentes");
    return manifest;
  }
  // Los motivos pueden traer texto de ARCA: el manifest también pasa por el saneador.
  const manifestJson = sanitizer.sanitize(`${JSON.stringify(manifest, null, 2)}\n`);
  sanitizer.assertClean(manifestJson);
  deps.clear();
  for (const [name, content] of files) deps.write(name, content);
  deps.write("manifest.json", manifestJson);
  return JSON.parse(manifestJson) as Manifest;
}
