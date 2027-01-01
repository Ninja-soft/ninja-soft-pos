// @vitest-environment node
// Adaptador de OCA e-Pak por SOAP (LOG-02 · ADR-323) con fixtures XML
// (tests/fixtures/shipping/oca.ts). fetch falso: nunca llama a OCA.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OCA_DOC_URL,
  OCA_HOSTS,
  OCA_NS,
  fechaRetiro,
  ingresoXml,
  mapOcaStatus,
  normalizeCuit,
  nroRemito,
  ocaAdapter,
  ocaConfig,
  parseCentros,
  parseTracking,
  tarifaParams,
  volumenM3,
} from "@/supabase/functions/_shared/shipping/oca";
import { dataSetRows, parseXml, soapEnvelope, soapFault, xmlDecode } from "@/supabase/functions/_shared/shipping/soap";
import { ADAPTER_VERIFIED, adapterFor } from "@/supabase/functions/_shared/shipping/registry";
import { SHIPMENT_STATUSES } from "@/supabase/functions/_shared/shipping/status";
import type { CarrierContext, CreateShipmentRequest, QuoteRequest, ShipmentRef } from "@/supabase/functions/_shared/shipping/types";
import { PROVIDER_GUIDES } from "@/lib/shipping/providers";
import * as F from "../fixtures/shipping/oca";

type Call = { url: string; init?: RequestInit; method: string; body: string };

/** fetch falso: enruta por el método SOAP (header SOAPAction). */
function soapFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    const action = String((init?.headers as Record<string, string>)?.SOAPAction ?? "").replace(/"/g, "");
    const method = action.split("/").pop() ?? "";
    calls.push({ url, init, method, body: String(init?.body ?? "") });
    const r = routes[method];
    if (!r) throw new Error(`ruta no esperada: ${method}`);
    return r();
  };
  return { fn, calls };
}

const xmlRes = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/xml; charset=utf-8" } });

const NOW = new Date("2027-01-01T15:00:00Z"); // viernes

const CONFIG = { cuit: "30536259194", account_number: "111757/001", operativa_door: "64665", operativa_branch: "62342" };

function ctx(fetchFn: CarrierContext["fetch"], over: Partial<CarrierContext> = {}): CarrierContext {
  return { sandbox: false, config: CONFIG, secrets: { username: "usuario@example.com", password: "clave" }, fetch: fetchFn, now: () => NOW, ...over };
}

/** Valor de un parámetro del sobre SOAP enviado. */
function param(c: Call | undefined, name: string): string | null {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(c?.body ?? "");
  return m ? xmlDecode(m[1]!) : null;
}

const QUOTE: QuoteRequest = {
  origin: { postal_code: "1414" },
  destination: { postal_code: "X5403ABC", province: "Córdoba" },
  packages: [{ weight_kg: 1.5, length_cm: 30, width_cm: 30, height_cm: 30 }],
  declared_value: 5000.4,
};

const REQ: CreateShipmentRequest = {
  reference: "8f2a1c3e-0000-4000-8000-000000000001",
  service_type: "door",
  service_code: "64665",
  origin: { street: "Thames", number: "100", city: "CABA", province: "CABA", postal_code: "1414" },
  sender: { name: "Ninja Test", email: "a@b.com" },
  recipient: { name: "Juan Perez", email: "juan@example.com", phone: "011 4965-1453" },
  destination: { street: "Ambrosetti <&>", number: "435", floor: "5", apartment: "C", city: "Caballito", province: "CABA", postal_code: "1405" },
  packages: [{ weight_kg: 2, length_cm: 21, width_cm: 17, height_cm: 10 }],
  declared_value: 1234.5,
  description: "Fragil",
};

const REF: ShipmentRef = {
  reference: REQ.reference,
  external_id: "35893457",
  tracking_number: "1217400000000082171",
  service_type: "door",
  created_at: NOW.toISOString(),
};

describe("OCA · fuente, registro, guía y migración", () => {
  it("cita la doc pública, usa QA en modo prueba, sigue sin verificar y está en el registro", async () => {
    expect(OCA_DOC_URL).toBe("https://developers.oca.com.ar/epak.html");
    expect(OCA_NS).toBe("#Oca_e_Pak");
    expect(ADAPTER_VERIFIED.oca).toBe(false);
    expect(adapterFor("oca")).toBe(ocaAdapter);
    expect(ocaAdapter.labelFormats).toEqual(["pdf"]);
    expect(ocaAdapter.capabilities).toEqual({ quote: true, label: true, points: true, track: true, cancel: true, webhooks: false, pickup: true });
    const f = soapFetch({ GetCentrosImposicionConServiciosByCP: () => xmlRes(F.CENTROS) });
    await ocaAdapter.listPoints(ctx(f.fn, { sandbox: true }), { postal_code: "1838" });
    await ocaAdapter.listPoints(ctx(f.fn), { postal_code: "1838" });
    expect(f.calls.map((c) => c.url)).toEqual([OCA_HOSTS.sandbox, OCA_HOSTS.production]);
    expect(f.calls.every((c) => c.url.startsWith("https://"))).toBe(true);
  });

  it("la guía pide usuario y contraseña como secretos y el resto como config, con 'Próximamente'", () => {
    const g = PROVIDER_GUIDES.oca!;
    expect(g.fields.filter((x) => x.secret).map((x) => x.key)).toEqual(["username", "password"]);
    for (const k of ["cuit", "account_number", "operativa_door", "operativa_branch", "pickup_slot", "label_size"]) {
      expect(g.fields.find((x) => x.key === k)?.secret, k).toBeFalsy();
    }
    expect(g.warning).toMatch(/Próximamente/);
    expect(g.sandboxLabel).toMatch(/QA de OCA/);
  });

  it("la migración siembra el flag per_tenant apagado, reafirma capacidades y no redefine funciones", () => {
    const sql = fs.readFileSync(path.join(process.cwd(), "supabase", "migrations", "20270216170000_log02_oca_epak.sql"), "utf8");
    expect(sql).toMatch(/\('shipping_oca', '\[per_tenant\][^']*', false\)\s*on conflict \(key\) do nothing;/);
    expect(sql).toMatch(/"track":true,"cancel":true,"webhooks":false,"pickup":true\}'::jsonb,\s*label_formats = array\['pdf'\]\s+where key = 'oca'/);
    expect(sql).not.toMatch(/create or replace function/i);
  });
});

describe("OCA · SOAP y XML", () => {
  it("arma el sobre SOAP 1.1 con SOAPAction, namespace y valores escapados", async () => {
    const env = soapEnvelope(OCA_NS, "Tracking_Pieza", [
      ["CUIT", "30-53625919-4"],
      ["Pieza", "<1&2>"],
      ["Omitido", null],
    ]);
    expect(env).toContain(`<Tracking_Pieza xmlns="#Oca_e_Pak"><CUIT>30-53625919-4</CUIT><Pieza>&lt;1&amp;2&gt;</Pieza></Tracking_Pieza>`);
    expect(env).not.toContain("Omitido");
    const f = soapFetch({ Tracking_Pieza: () => xmlRes(F.TRACKING) });
    await ocaAdapter.track(ctx(f.fn), REF);
    const h = f.calls[0]!.init!.headers as Record<string, string>;
    expect(h.SOAPAction).toBe('"#Oca_e_Pak/Tracking_Pieza"');
    expect(h["Content-Type"]).toBe("text/xml; charset=utf-8");
    expect(f.calls[0]!.init!.method).toBe("POST");
  });

  it("el parser lee el DataSet .NET, decodifica entidades y rechaza DTD y XML roto", () => {
    const doc = parseXml(F.TARIFA_OK);
    expect(doc.name).toBe("Envelope");
    const rows = dataSetRows(doc, "Table");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ Precio: "396.6900", Total: "396.6900", PlazoEntrega: "9", XML: '<row Tarifador="1" Precio="396.6900"/>' });
    expect(() => parseXml('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>')).toThrow(/DTD/);
    expect(() => parseXml("<a><b></a>")).toThrow(/XML inválido/);
    expect(() => parseXml("<a>sin cerrar")).toThrow();
  });

  it("un SOAP Fault se convierte en un mensaje legible, sin el prefijo ni la traza de .NET", async () => {
    expect(soapFault(parseXml(F.FAULT_SERVIDOR))).toEqual({ code: "Server", message: "Timeout expired & reintente." });
    const f = soapFetch({ Tarifar_Envio_Corporativo: () => xmlRes(F.FAULT_SERVIDOR, 500) });
    const err = await ocaAdapter.quote(ctx(f.fn), QUOTE).catch((e) => e);
    expect(err).toMatchObject({ name: "CarrierError", code: "carrier_unavailable", retryable: true, uncertain: false, httpStatus: 500 });
    expect(err.message).toBe("Cotización de OCA: Timeout expired & reintente.");
    const c = soapFetch({ Tarifar_Envio_Corporativo: () => xmlRes(F.FAULT_CLIENTE, 500) });
    await expect(ocaAdapter.quote(ctx(c.fn), QUOTE)).rejects.toMatchObject({
      code: "validation",
      retryable: false,
      message: "Cotización de OCA: There is an error in XML document (1, 350).",
    });
  });

  it("un corte en una consulta se reintenta; en el alta queda en duda; HTML en vez de SOAP tampoco pasa", async () => {
    const boom = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(ocaAdapter.quote(ctx(boom), QUOTE)).rejects.toMatchObject({ code: "network", retryable: true, uncertain: false });
    await expect(ocaAdapter.create(ctx(boom), REQ)).rejects.toMatchObject({ code: "network", retryable: false, uncertain: true });
    const html = soapFetch({ IngresoORMultiplesRetiros_v2: () => new Response("<html><body>502</body></html>", { status: 200 }) });
    await expect(ocaAdapter.create(ctx(html.fn), REQ)).rejects.toMatchObject({ code: "carrier_unavailable", uncertain: true });
    const gw = soapFetch({ Tracking_Pieza: () => new Response("Bad gateway", { status: 502 }) });
    await expect(ocaAdapter.track(ctx(gw.fn), REF)).rejects.toMatchObject({ code: "carrier_unavailable", retryable: true });
  });
});

describe("OCA · payloads", () => {
  it("config: CUIT con guiones, operativas numéricas, defaults y errores legibles", () => {
    expect(normalizeCuit("30536259194")).toBe("30-53625919-4");
    expect(normalizeCuit("30-5362")).toBeNull();
    expect(ocaConfig({ config: CONFIG })).toMatchObject({ cuit: "30-53625919-4", cost_center: "0", pickup_slot: "1", label_size: "a4" });
    expect(ocaConfig({ config: { pickup_slot: "3", label_size: "10x15" } })).toMatchObject({ pickup_slot: "3", label_size: "10x15" });
    expect(() => ocaConfig({ config: { cuit: "123" } })).toThrow(/11 dígitos/);
    expect(() => ocaConfig({ config: { operativa_door: "abc" } })).toThrow(/operativa/);
  });

  it("tarifa: peso total, volumen en m³, CP de 4 dígitos, valor entero, CUIT y operativa", () => {
    expect(volumenM3(QUOTE.packages)).toBe(0.027);
    expect(Object.fromEntries(tarifaParams(QUOTE, "30-53625919-4", "64665"))).toEqual({
      PesoTotal: "1.50",
      VolumenTotal: "0.027000",
      CodigoPostalOrigen: "1414",
      CodigoPostalDestino: "5403",
      CantidadPaquetes: 1,
      ValorDeclarado: 5000,
      Cuit: "30-53625919-4",
      Operativa: "64665",
    });
    expect(() => tarifaParams({ ...QUOTE, packages: [] }, "30-53625919-4", "1")).toThrow(/peso/);
    expect(() => tarifaParams({ ...QUOTE, destination: { postal_code: "12" } }, "30-53625919-4", "1")).toThrow(/destino/);
  });

  it("alta: XML_Datos ver 2.0 con origen, envío, destinatario y paquete, texto saneado", () => {
    const xml = ingresoXml(REQ, ocaConfig({ config: CONFIG }), NOW);
    expect(xml.startsWith('<?xml version="1.0" encoding="iso-8859-1" standalone="yes"?><ROWS><cabecera ver="2.0" nrocuenta="111757/001" />')).toBe(true);
    const doc = parseXml(xml);
    const origen = doc.children[1]!.children[0]!;
    expect(origen.name).toBe("origen");
    expect(origen.attrs).toMatchObject({
      calle: "Thames",
      nro: "100",
      cp: "1414",
      provincia: "Capital Federal",
      email: "a@b.com",
      centrocosto: "0",
      idfranjahoraria: "1",
      idcentroimposicionorigen: "0",
      fecha: "20270104", // viernes 1/1 → lunes 4/1
    });
    const envio = origen.children[0]!.children[0]!;
    expect(envio.attrs).toEqual({ idoperativa: "64665", nroremito: nroRemito(REQ.reference) });
    expect(nroRemito(REQ.reference)).toHaveLength(30);
    const dest = envio.children[0]!;
    expect(dest.attrs).toMatchObject({ apellido: "Perez", nombre: "Juan", calle: "Ambrosetti", nro: "435", cp: "1405", idci: "0", celular: "011 4965-1453" });
    expect(envio.children[1]!.children[0]!.attrs).toEqual({ alto: "10.00", ancho: "17.00", largo: "21.00", peso: "2.00", valor: "0", cant: "1" });
    expect(fechaRetiro(new Date("2027-01-05T15:00:00Z"))).toBe("20270106");
  });

  it("alta: valida cuenta, operativa, sucursal y email antes de llamar a OCA", async () => {
    const cfg = ocaConfig({ config: CONFIG });
    expect(() => ingresoXml(REQ, { ...cfg, account_number: undefined }, NOW)).toThrow(/número de cuenta/);
    expect(() => ingresoXml({ ...REQ, service_code: "99999" }, cfg, NOW)).toThrow(/operativa/);
    expect(() => ingresoXml({ ...REQ, service_type: "branch", service_code: "62342" }, cfg, NOW)).toThrow(/sucursal OCA/);
    expect(() => ingresoXml({ ...REQ, sender: { name: "X" } }, cfg, NOW)).toThrow(/email/);
    // Con sucursal de origen no hace falta el email del retiro.
    expect(ingresoXml({ ...REQ, sender: { name: "X" } }, { ...cfg, origin_branch_id: "2" }, NOW)).toContain('idcentroimposicionorigen="2"');
    const branch = ingresoXml({ ...REQ, service_type: "branch", service_code: "62342", pickup_point_id: "2" }, cfg, NOW);
    expect(branch).toContain('idoperativa="62342"');
    expect(branch).toContain('idci="2"');
    const f = soapFetch({});
    await expect(ocaAdapter.create(ctx(f.fn, { secrets: {} }), REQ)).rejects.toMatchObject({ code: "missing_config" });
    expect(f.calls).toHaveLength(0);
  });

  it("estados: textos de OCA → estado normalizado válido", () => {
    expect(mapOcaStatus("En proceso de Admision - Suc: ZAPALA")).toBe("created");
    expect(mapOcaStatus("En Espera de Retiro por Sucursal - Suc: PLANTA VELEZ SARSFIELD")).toBe("ready_for_pickup");
    expect(mapOcaStatus("Entregado - Suc: PLANTA VELEZ SARSFIELD")).toBe("delivered");
    expect(mapOcaStatus("No entregado - Visita")).toBe("failed_attempt");
    expect(mapOcaStatus("En viaje")).toBe("in_transit");
    expect(mapOcaStatus("En distribución")).toBe("out_for_delivery");
    expect(mapOcaStatus("Devuelto al remitente")).toBe("returned");
    expect(mapOcaStatus("Orden anulada")).toBe("cancelled");
    expect(mapOcaStatus("Algo nuevo")).toBeNull();
    for (const s of ["created", "ready_for_pickup", "delivered"]) expect(SHIPMENT_STATUSES).toContain(s);
  });
});

describe("OCA · operaciones con fetch falso", () => {
  it("prueba de conexión: tarifa cada operativa con el CUIT; DataSet vacío = datos inválidos", async () => {
    const f = soapFetch({ Tarifar_Envio_Corporativo: () => xmlRes(F.TARIFA_OK) });
    await expect(ocaAdapter.testConnection(ctx(f.fn))).resolves.toMatchObject({ ok: true, detail: expect.stringMatching(/las dos operativas/) });
    expect(f.calls.map((c) => param(c, "Operativa"))).toEqual(["64665", "62342"]);
    const v = soapFetch({ Tarifar_Envio_Corporativo: () => xmlRes(F.TARIFA_VACIA) });
    await expect(ocaAdapter.testConnection(ctx(v.fn))).rejects.toMatchObject({ code: "invalid_credentials", message: expect.stringMatching(/64665/) });
    await expect(ocaAdapter.testConnection(ctx(v.fn, { config: { cuit: "30536259194", account_number: "1" } }))).rejects.toMatchObject({
      code: "missing_config",
    });
  });

  it("cotiza domicilio y sucursal, de menor a mayor, con plazo y service_code = operativa", async () => {
    const f = soapFetch({
      Tarifar_Envio_Corporativo: () => xmlRes(f.calls.length === 1 ? F.TARIFA_OK : F.TARIFA_SUCURSAL),
    });
    const quotes = await ocaAdapter.quote(ctx(f.fn), QUOTE);
    expect(quotes).toEqual([
      {
        provider_key: "oca",
        service_type: "branch",
        service_code: "62342",
        service_name: "OCA a sucursal (Nacional 1)",
        cost: 260.5,
        currency: "ARS",
        eta_days: { min: 7, max: 7 },
      },
      {
        provider_key: "oca",
        service_type: "door",
        service_code: "64665",
        service_name: "OCA a domicilio (Nacional 1)",
        cost: 396.69,
        currency: "ARS",
        eta_days: { min: 9, max: 9 },
      },
    ]);
    const only = soapFetch({ Tarifar_Envio_Corporativo: () => xmlRes(F.TARIFA_VACIA) });
    await expect(ocaAdapter.quote(ctx(only.fn), { ...QUOTE, service_type: "door" })).rejects.toMatchObject({ code: "validation" });
    expect(only.calls).toHaveLength(1);
  });

  it("centros por CP: sólo los que entregan paquetes, recortados y el del CP primero", () => {
    const pts = parseCentros(parseXml(F.CENTROS), "1838");
    expect(pts.map((p) => p.id)).toEqual(["2", "262"]);
    expect(pts[0]).toEqual({
      id: "2",
      name: "LUIS GUILLON",
      address: "BOULEVARD BS. AS. 1459",
      city: "LUIS GUILLON",
      province: "BUENOS AIRES",
      postal_code: "1838",
      hours: "Lun a Vie 8:30 a 18 hs.",
      lat: -34.80982941,
      lng: -58.44765759,
      kind: "branch",
    });
    expect(pts[1]).toMatchObject({ kind: "point", hours: undefined });
  });

  it("alta: manda usuario, contraseña y el XML escapado, confirma el retiro y devuelve orden y número de envío", async () => {
    const f = soapFetch({ IngresoORMultiplesRetiros_v2: () => xmlRes(F.INGRESO_OK) });
    const out = await ocaAdapter.create(ctx(f.fn), REQ);
    expect(out).toEqual({ external_id: "35893457", tracking_number: "1217400000000082171", status: "created", carrier_status: "Ingresado" });
    const c = f.calls[0]!;
    expect(param(c, "usr")).toBe("usuario@example.com");
    expect(param(c, "psw")).toBe("clave");
    expect(param(c, "ConfirmarRetiro")).toBe("true");
    expect(c.body).toContain("<xml_Datos>&lt;?xml version=");
    expect(parseXml(param(c, "xml_Datos")!).name).toBe("ROWS");
  });

  it("alta: un rechazo es validation con el motivo; sin detalle queda en duda", async () => {
    const r = soapFetch({ IngresoORMultiplesRetiros_v2: () => xmlRes(F.INGRESO_RECHAZO) });
    await expect(ocaAdapter.create(ctx(r.fn), REQ)).rejects.toMatchObject({
      code: "validation",
      uncertain: false,
      message: "OCA rechazó el envío: El Codigo Postal de destino no es valido",
    });
    const d = soapFetch({ IngresoORMultiplesRetiros_v2: () => xmlRes(F.INGRESO_SIN_DETALLE) });
    await expect(ocaAdapter.create(ctx(d.fn), REQ)).rejects.toMatchObject({ code: "unknown", uncertain: true });
  });

  it("etiqueta: PDF en Base64 (A4 o 10x15); 'no pages' = todavía no; ZPL no soportado", async () => {
    const f = soapFetch({ GetPdfDeEtiquetasPorOrdenOrNumeroEnvio: () => xmlRes(F.ETIQUETA_OK) });
    const file = await ocaAdapter.label(ctx(f.fn), REF);
    expect(file).toMatchObject({ format: "pdf", size: "a4", mime: "application/pdf" });
    expect(new TextDecoder().decode(file.bytes.slice(0, 5))).toBe("%PDF-");
    expect(param(f.calls[0], "idOrdenRetiro")).toBe("35893457");
    expect(param(f.calls[0], "nroEnvio")).toBe("1217400000000082171");
    expect(param(f.calls[0], "logisticaInversa")).toBe("false");

    const z = soapFetch({ GetPdfDeEtiquetasPorOrdenOrNumeroEnvioParaEtiquetadora: () => xmlRes(F.ETIQUETA_10X15) });
    await expect(ocaAdapter.label(ctx(z.fn, { config: { ...CONFIG, label_size: "10x15" } }), REF)).resolves.toMatchObject({ size: "10x15" });

    const np = soapFetch({ GetPdfDeEtiquetasPorOrdenOrNumeroEnvio: () => xmlRes(F.FAULT_SIN_PAGINAS, 500) });
    await expect(ocaAdapter.label(ctx(np.fn), REF)).rejects.toMatchObject({ code: "not_ready", retryable: true });
    await expect(ocaAdapter.label(ctx(np.fn), REF, "zpl")).rejects.toMatchObject({ code: "not_supported" });
  });

  it("seguimiento por pieza: eventos con sucursal, fecha con zona y estado; sin número = not_ready", async () => {
    const f = soapFetch({ Tracking_Pieza: () => xmlRes(F.TRACKING) });
    const ev = await ocaAdapter.track(ctx(f.fn), REF);
    expect(param(f.calls[0], "Pieza")).toBe("1217400000000082171");
    expect(param(f.calls[0], "CUIT")).toBe("30-53625919-4");
    expect(ev.map((e) => e.status)).toEqual(["created", "ready_for_pickup", "delivered"]);
    expect(ev[0]).toEqual({
      status: "created",
      carrier_status: "En proceso de Admision - Suc: ZAPALA",
      location: "ZAPALA",
      occurred_at: "2016-12-13T03:00:00.000Z",
      external_event_id: "oca:2016-12-13T00:00:00-03:00|En proceso de Admision - Suc: ZAPALA",
    });
    expect(parseTracking(parseXml(F.TARIFA_VACIA), NOW)).toEqual([]);
    await expect(ocaAdapter.track(ctx(f.fn), { ...REF, tracking_number: "" })).rejects.toMatchObject({ code: "not_ready" });
  });

  it("anulación: 100 ok, 130 not_supported, 110 credenciales", async () => {
    const ok = soapFetch({ AnularOrdenGenerada: () => xmlRes(F.ANULAR_OK) });
    await expect(ocaAdapter.cancel(ctx(ok.fn), REF)).resolves.toBeUndefined();
    expect(param(ok.calls[0], "IdOrdenRetiro")).toBe("35893457");
    const st = soapFetch({ AnularOrdenGenerada: () => xmlRes(F.ANULAR_ESTADO) });
    await expect(ocaAdapter.cancel(ctx(st.fn), REF)).rejects.toMatchObject({ code: "not_supported", message: expect.stringMatching(/e-Pak/) });
    const us = soapFetch({ AnularOrdenGenerada: () => xmlRes(F.ANULAR_USUARIO) });
    await expect(ocaAdapter.cancel(ctx(us.fn), REF)).rejects.toMatchObject({ code: "invalid_credentials" });
    await expect(ocaAdapter.cancel(ctx(us.fn), { ...REF, external_id: "abc" })).rejects.toMatchObject({ code: "not_found" });
  });
});
