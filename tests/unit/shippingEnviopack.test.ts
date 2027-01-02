// @vitest-environment node
// Adaptador de Envíopack (LOG-03 · ADR-320) con fixtures de los ejemplos de
// su documentación pública (tests/fixtures/shipping/enviopack.ts).
// fetch falso: nunca llama a Envíopack.
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ENVIOPACK_BASE,
  ENVIOPACK_DOC_URL,
  clearEnviopackCache,
  costoQuery,
  envioBody,
  enviopackAdapter,
  enviopackConfig,
  fechaAlta,
  idExterno,
  mapEnviopackStatus,
  paquetesParam,
  parseCostos,
  parseServiceCode,
  parseSucursales,
  parseTracking,
  pedidoBody,
  pesoTotal,
} from "@/supabase/functions/_shared/shipping/enviopack";
import { ADAPTER_VERIFIED, adapterFor } from "@/supabase/functions/_shared/shipping/registry";
import { SHIPMENT_STATUSES } from "@/supabase/functions/_shared/shipping/status";
import type { CarrierContext, CreateShipmentRequest, QuoteRequest, ShipmentRef } from "@/supabase/functions/_shared/shipping/types";
import { PROVIDER_GUIDES } from "@/lib/shipping/providers";
import * as F from "../fixtures/shipping/enviopack";

type Call = { url: string; init?: RequestInit };

function fakeFetch(routes: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return routes({ url, init });
  };
  return { fn, calls };
}

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const NOW = new Date("2027-01-01T00:00:00Z");
const B = ENVIOPACK_BASE;

function ctx(fetchFn: CarrierContext["fetch"], over: Partial<CarrierContext> = {}): CarrierContext {
  return {
    sandbox: false,
    config: { direccion_envio: "22" },
    secrets: { api_key: "ak-test", secret_key: "sk-test" },
    fetch: fetchFn,
    now: () => NOW,
    ...over,
  };
}

/** path sin el access_token (y con el resto del query string). */
function route(c: Call): string {
  const u = new URL(c.url);
  u.searchParams.delete("access_token");
  const qs = u.searchParams.toString();
  return `${c.init?.method ?? "GET"} ${u.pathname}${qs ? `?${qs}` : ""}`;
}

/** Rutas base: auth OK; el resto lo decide `rest`. */
function routes(rest: (c: Call, r: string) => Response | Promise<Response>) {
  return fakeFetch((c) => {
    if (c.url === `${B}/auth`) return jsonRes(F.AUTH_OK);
    return rest(c, route(c));
  });
}

const body = (c: Call | undefined) => JSON.parse(String(c?.init?.body ?? "null"));

const QUOTE: QuoteRequest = {
  origin: { postal_code: "1414" },
  destination: { postal_code: "C1405ABC", province: "CABA" },
  packages: [{ weight_kg: 1.5, length_cm: 5, width_cm: 3, height_cm: 20 }],
  declared_value: 5000,
};

const REQ: CreateShipmentRequest = {
  reference: "8f2a1c3e-0000-4000-8000-000000000001",
  service_type: "door",
  service_code: "urbano:D:N:D",
  origin: { street: "Thames", number: "100", city: "CABA", province: "CABA", postal_code: "1414" },
  sender: { name: "Ninja Test", email: "a@b.com" },
  recipient: { name: "Juan Perez", email: "juanperez@gmail.com", phone: "011 4965-1453" },
  destination: { street: "Ambrosetti", number: "435", floor: "5", apartment: "C", city: "Caballito", province: "Ciudad Autónoma de Buenos Aires", postal_code: "1405" },
  packages: [
    { weight_kg: 2, length_cm: 3, width_cm: 42, height_cm: 52 },
    { weight_kg: 2.5, length_cm: 4, width_cm: 42, height_cm: 52 },
  ],
  declared_value: 1234.5,
  description: "Timbre 5 - 3 - Campana",
};

const REF: ShipmentRef = { reference: REQ.reference, external_id: "358", tracking_number: "", service_type: "door", created_at: NOW.toISOString() };

beforeEach(() => clearEnviopackCache());

describe("Envíopack · fuente, registro y guía", () => {
  it("cita la doc pública, sigue sin verificar y está en el registro", () => {
    expect(ENVIOPACK_DOC_URL).toBe("https://developers.enviopack.com.ar/");
    expect(ENVIOPACK_BASE).toBe("https://api.enviopack.com");
    expect(ADAPTER_VERIFIED.enviopack).toBe(false);
    expect(adapterFor("enviopack")).toBe(enviopackAdapter);
    expect(enviopackAdapter.labelFormats).toEqual(["pdf"]);
    expect(enviopackAdapter.capabilities).toMatchObject({ quote: true, label: true, points: true, track: false, cancel: true, webhooks: false, pickup: false });
  });

  it("la guía pide API key y secret key como secretos y el depósito como config", () => {
    const g = PROVIDER_GUIDES.enviopack!;
    const secrets = g.fields.filter((f) => f.secret).map((f) => f.key);
    expect(secrets).toEqual(["api_key", "secret_key"]);
    expect(g.fields.find((f) => f.key === "direccion_envio")?.secret).toBeFalsy();
    expect(g.warning).toMatch(/Próximamente/);
    expect(g.sandboxLabel).toMatch(/Sólo cotizar/);
  });

  it("la migración siembra el flag per_tenant apagado y corrige las capacidades", () => {
    const sql = fs.readFileSync(path.join(process.cwd(), "supabase", "migrations", "20270216140000_log03_enviopack.sql"), "utf8");
    expect(sql).toMatch(/\('shipping_enviopack', '\[per_tenant\][^']*', false\)/);
    expect(sql).toMatch(/"track":false[^']*"webhooks":false,"pickup":false\}'::jsonb,\s*label_formats = array\['pdf'\]\s+where key = 'enviopack'/);
    expect(sql).not.toMatch(/create or replace function _shipping_feature_check/);
    expect(sql).toMatch(/LOG-03 >>>[\s\S]*shipping_pilot_flag_on\(v_tenant, sp\.key\)[\s\S]*<<< LOG-03/);
  });
});

describe("Envíopack · payloads", () => {
  it("cotización: provincia ISO, CP de 4, peso total y paquetes alto x ancho x largo", () => {
    const qs = costoQuery(QUOTE, enviopackConfig({ config: { direccion_envio: "22" } }));
    expect(Object.fromEntries(qs)).toEqual({
      provincia: "C",
      codigo_postal: "1405",
      peso: "1.50",
      paquetes: "20x3x5",
      despacho: "D",
      direccion_envio: "22",
    });
    const branch = costoQuery({ ...QUOTE, service_type: "branch" }, enviopackConfig({ config: { despacho: "s" } }));
    expect(branch.get("modalidad")).toBe("S");
    expect(branch.get("despacho")).toBe("S");
    expect(branch.has("direccion_envio")).toBe(false);
    expect(paquetesParam(REQ.packages)).toBe("52x42x3,52x42x4");
    expect(pesoTotal(REQ.packages)).toBe(4.5);
    expect(pesoTotal([{ weight_kg: 0.333, length_cm: 1, width_cm: 1, height_cm: 1 }])).toBe(0.34);
  });

  it("cotización inválida: CP, provincia y peso", () => {
    const cfg = enviopackConfig({ config: {} });
    expect(() => costoQuery({ ...QUOTE, destination: { postal_code: "14" } }, cfg)).toThrow(/código postal/);
    expect(() => costoQuery({ ...QUOTE, destination: { postal_code: "1405", province: "Narnia" } }, cfg)).toThrow(/provincia/);
    expect(() => costoQuery({ ...QUOTE, packages: [] }, cfg)).toThrow(/peso/);
    expect(() => enviopackConfig({ config: { direccion_envio: "abc" } })).toThrow(/número/);
  });

  it("parseCostos: todos los correos, filtra despacho, ordena por costo y arma el service_code", () => {
    const q = parseCostos(F.COSTOS, undefined, "D");
    expect(q.map((x) => [x.service_code, x.cost])).toEqual([
      ["oca:S:N:D", 44.85],
      ["urbano:D:N:D", 47.39],
      ["fastmail:D:N:D", 55.66],
    ]);
    expect(q[0]).toMatchObject({ provider_key: "enviopack", service_type: "branch", service_name: "OCA Estándar a sucursal", eta_days: { min: 3, max: 3 }, currency: "ARS" });
    expect(parseCostos(F.COSTOS, undefined, "S").map((x) => x.service_code)).toEqual(["oca:S:N:S"]);
    expect(parseCostos(F.COSTOS, "door", "D").every((x) => x.service_type === "door")).toBe(true);
    expect(() => parseCostos([], undefined, "D")).toThrow(/no devolvió tarifas/);
  });

  it("service_code ida y vuelta", () => {
    expect(parseServiceCode("oca:S:N:D")).toEqual({ correo: "oca", modalidad: "S", servicio: "N", despacho: "D" });
    expect(parseServiceCode("400")).toBeNull();
    expect(parseServiceCode(undefined)).toBeNull();
  });

  it("pedido: id_externo de 30, nombre y apellido, fecha en hora de Argentina", () => {
    const p = pedidoBody(REQ, NOW);
    expect(p).toEqual({
      id_externo: "8f2a1c3e0000400080000000000000",
      nombre: "Juan",
      apellido: "Perez",
      email: "juanperez@gmail.com",
      telefono: "011 4965-1453",
      monto: 1234.5,
      fecha_alta: "2026-12-31 21:00:00",
      pagado: true,
      provincia: "C",
      localidad: "Caballito",
    });
    expect(idExterno(REQ.reference)).toHaveLength(30);
    expect(fechaAlta(new Date("2027-01-01T15:30:00Z"))).toBe("2027-01-01 12:30:00");
    expect(() => pedidoBody({ ...REQ, recipient: { name: "Ana" } }, NOW)).toThrow(/email/);
  });

  it("envío a domicilio: confirmado, paquetes, correo y servicio del service_code", () => {
    const e = envioBody(352, REQ, enviopackConfig({ config: { direccion_envio: "1" } }));
    expect(e).toEqual({
      pedido: 352,
      direccion_envio: 1,
      destinatario: "Juan Perez",
      observaciones: "Timbre 5 - 3 - Campana",
      confirmado: true,
      paquetes: [
        { alto: 52, ancho: 42, largo: 3, peso: 2, descripcion_primera_linea: "Timbre 5 - 3 - Campana" },
        { alto: 52, ancho: 42, largo: 4, peso: 2.5, descripcion_primera_linea: "Timbre 5 - 3 - Campana" },
      ],
      despacho: "D",
      modalidad: "D",
      servicio: "N",
      correo: "urbano",
      calle: "Ambrosetti",
      numero: "435",
      piso: "5",
      depto: "C",
      codigo_postal: 1405,
      provincia: "C",
      localidad: "Caballito",
    });
  });

  it("envío a sucursal y validaciones", () => {
    const cfg = enviopackConfig({ config: { direccion_envio: "1" } });
    const br = { ...REQ, service_type: "branch" as const, service_code: "andreani:S:N:D", pickup_point_id: "598", destination: { postal_code: "1043" } };
    const e = envioBody(352, br, cfg);
    expect(e).toMatchObject({ modalidad: "S", correo: "andreani", sucursal: 598 });
    expect(e).not.toHaveProperty("calle");
    expect(() => envioBody(352, { ...br, pickup_point_id: undefined }, cfg)).toThrow(/sucursal/);
    expect(() => envioBody(352, { ...REQ, service_code: "andreani:S:N:D" }, cfg)).toThrow(/no coincide/);
    expect(() => envioBody(352, { ...REQ, service_code: undefined }, cfg)).toThrow(/Cotizá de nuevo/);
    expect(() => envioBody(352, REQ, enviopackConfig({ config: {} }))).toThrow(/ID del depósito/);
    expect(() => envioBody(352, { ...REQ, destination: { ...REQ.destination, number: "123456" } }, cfg)).toThrow(/5 caracteres/);
    expect(() => envioBody(352, { ...REQ, destination: { postal_code: "1405" } }, cfg)).toThrow(/calle, número y localidad/);
  });

  it("sucursales: las del CP más cercano primero, con horario y coordenadas", () => {
    const p = parseSucursales(F.SUCURSALES, "1043");
    expect(p.map((x) => x.id)).toEqual(["598", "139"]);
    expect(p[0]).toMatchObject({ name: "Microcentro", address: "Av. Corrientes 455", city: "Centro", postal_code: "1043", kind: "branch", lat: -34.602921 });
    expect(parseSucursales(null)).toEqual([]);
  });

  it("tracking: fecha ISO en hora de Argentina y estados mapeados", () => {
    const ev = parseTracking(F.TRACKING_ISO, NOW);
    expect(ev).toHaveLength(5);
    expect(ev[0]).toMatchObject({ status: "created", carrier_status: "Pre-ingreso", occurred_at: "2016-04-06T03:00:00.000Z" });
    expect(ev.map((e) => e.status)).toEqual(["created", "created", "in_transit", "in_transit", null]);
    expect(new Set(ev.map((e) => e.external_event_id)).size).toBe(5);
    // Formato por defecto "DD/MM HH:MM" (sin año): cae en la hora de consulta.
    expect(parseTracking(F.TRACKING_DEFAULT, NOW)[0]!.occurred_at).toBe(NOW.toISOString());
  });

  it("estados: textos conocidos a estados válidos", () => {
    const cases: [string, string | null][] = [
      ["Entregado", "delivered"],
      ["Visita sin éxito - ausente", "failed_attempt"],
      ["Devuelto al remitente", "returned"],
      ["En distribución", "out_for_delivery"],
      ["Disponible para retirar en sucursal", "ready_for_pickup"],
      ["Anulado", "cancelled"],
      ["Retirado por el correo", "picked_up"],
      ["Manifiesto", null],
      ["", null],
    ];
    for (const [txt, want] of cases) expect(mapEnviopackStatus(txt), txt).toBe(want);
    for (const [txt] of cases) {
      const s = mapEnviopackStatus(txt);
      if (s) expect(SHIPMENT_STATUSES).toContain(s);
    }
    expect(enviopackAdapter.mapStatus("Entregado")).toBe("delivered");
  });
});

describe("Envíopack · adaptador con fetch falso", () => {
  it("token: form-urlencoded con api-key y secret-key, va en la URL y se cachea", async () => {
    const f = routes((_c, r) => (r === "GET /correos?filtrar_activos=1" ? jsonRes(F.CORREOS) : jsonRes({}, 404)));
    const out = await enviopackAdapter.testConnection(ctx(f.fn));
    expect(out.detail).toMatch(/4 correos activos/);
    const auth = f.calls[0]!;
    expect(auth.init?.method).toBe("POST");
    expect((auth.init?.headers as Record<string, string>)["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(String(auth.init?.body)).toBe("api-key=ak-test&secret-key=sk-test");
    expect(new URL(f.calls[1]!.url).searchParams.get("access_token")).toBe(F.AUTH_OK.access_token);
    // La llamada siguiente reutiliza el token cacheado.
    const f2 = routes(() => jsonRes(F.COSTOS));
    await enviopackAdapter.quote(ctx(f2.fn), QUOTE);
    expect(f2.calls.filter((c) => c.url === `${B}/auth`)).toHaveLength(0);
  });

  it("test_connection avisa si falta el depósito", async () => {
    const f = routes(() => jsonRes(F.CORREOS));
    const out = await enviopackAdapter.testConnection(ctx(f.fn, { config: {} }));
    expect(out.detail).toMatch(/Falta el ID del depósito/);
  });

  it("credenciales faltantes o rechazadas", async () => {
    await expect(enviopackAdapter.testConnection(ctx(async () => jsonRes({}), { secrets: {} }))).rejects.toMatchObject({ code: "missing_config" });
    const bad = fakeFetch(() => jsonRes({ message: "Unauthorized" }, 401));
    await expect(enviopackAdapter.testConnection(ctx(bad.fn))).rejects.toMatchObject({ code: "invalid_credentials" });
  });

  it("un 401 renueva el token una vez", async () => {
    let n = 0;
    const f = routes(() => (n++ === 0 ? jsonRes({ message: "expired" }, 401) : jsonRes(F.COSTOS)));
    const q = await enviopackAdapter.quote(ctx(f.fn), QUOTE);
    expect(q).toHaveLength(3);
    expect(f.calls.filter((c) => c.url === `${B}/auth`)).toHaveLength(2);
  });

  it("cotizar: GET /cotizar/costo con los parámetros documentados", async () => {
    const f = routes(() => jsonRes(F.COSTOS));
    const q = await enviopackAdapter.quote(ctx(f.fn), QUOTE);
    expect(route(f.calls[1]!)).toBe("GET /cotizar/costo?provincia=C&codigo_postal=1405&peso=1.50&paquetes=20x3x5&despacho=D&direccion_envio=22");
    expect(q.map((x) => x.cost)).toEqual([44.85, 47.39, 55.66]);
  });

  it("cotizar con 429 se puede reintentar; 5xx de lectura también", async () => {
    await expect(enviopackAdapter.quote(ctx(routes(() => jsonRes({}, 429)).fn), QUOTE)).rejects.toMatchObject({ code: "rate_limited", retryable: true });
    clearEnviopackCache();
    await expect(enviopackAdapter.quote(ctx(routes(() => jsonRes({}, 503)).fn), QUOTE)).rejects.toMatchObject({ code: "carrier_unavailable", retryable: true });
  });

  it("sucursales: por el correo del servicio elegido", async () => {
    const f = routes(() => jsonRes(F.SUCURSALES));
    const p = await enviopackAdapter.listPoints(ctx(f.fn), { postal_code: "1013", service_code: "andreani:S:N:D" });
    expect(route(f.calls[1]!)).toBe("GET /sucursales?id_correo=andreani");
    expect(p[0]!.id).toBe("139");
    await expect(enviopackAdapter.listPoints(ctx(f.fn), { postal_code: "1013" })).rejects.toMatchObject({ code: "validation" });
  });

  it("alta: busca el pedido, crea pedido y envío confirmado", async () => {
    const f = routes((_c, r) => {
      if (r === "POST /pedidos/obtener-ids") return jsonRes({ message: "Pedido inexistente" }, 404);
      if (r === "POST /pedidos") return jsonRes(F.PEDIDO_OK);
      if (r === "POST /envios") return jsonRes(F.ENVIO_OK);
      return jsonRes({}, 500);
    });
    const out = await enviopackAdapter.create(ctx(f.fn), REQ);
    expect(out).toEqual({ external_id: "358", tracking_number: "", status: "created", carrier_status: "En proceso" });
    const rs = f.calls.map(route);
    expect(rs).toEqual(["POST /auth", "POST /pedidos/obtener-ids", "POST /pedidos", "POST /envios"]);
    expect(body(f.calls[1])).toEqual({ id_externo: "8f2a1c3e0000400080000000000000", plataforma: "web" });
    expect(body(f.calls[3])).toMatchObject({ pedido: 352, confirmado: true, correo: "urbano", servicio: "N", modalidad: "D" });
  });

  it("alta repetida: si el pedido ya tiene envío, no crea otro", async () => {
    const f = routes((_c, r) => (r === "POST /pedidos/obtener-ids" ? jsonRes(F.OBTENER_IDS) : jsonRes({}, 500)));
    const out = await enviopackAdapter.create(ctx(f.fn), REQ);
    expect(out).toMatchObject({ external_id: "78910", carrier_status: "Por confirmar" });
    expect(f.calls.map(route)).toEqual(["POST /auth", "POST /pedidos/obtener-ids"]);
  });

  it("alta con pedido existente sin envío: sólo crea el envío", async () => {
    const f = routes((_c, r) => {
      if (r === "POST /pedidos/obtener-ids") return jsonRes({ id_pedido: 352, id_ultimo_envio: null, envios_asociados: [] });
      if (r === "POST /envios") return jsonRes(F.ENVIO_OK);
      return jsonRes({}, 500);
    });
    await enviopackAdapter.create(ctx(f.fn), REQ);
    expect(f.calls.map(route)).toEqual(["POST /auth", "POST /pedidos/obtener-ids", "POST /envios"]);
    expect(body(f.calls[2]).pedido).toBe(352);
  });

  it("alta: 5xx o respuesta sin id queda en duda; validación no escribe nada", async () => {
    const f5 = routes((_c, r) => {
      if (r === "POST /pedidos/obtener-ids") return jsonRes({}, 404);
      if (r === "POST /pedidos") return jsonRes(F.PEDIDO_OK);
      return jsonRes({ message: "boom" }, 502);
    });
    await expect(enviopackAdapter.create(ctx(f5.fn), REQ)).rejects.toMatchObject({ uncertain: true });
    clearEnviopackCache();
    const fNoId = routes((_c, r) => (r === "POST /pedidos/obtener-ids" ? jsonRes({}, 404) : r === "POST /pedidos" ? jsonRes(F.PEDIDO_OK) : jsonRes({ message: "sin id" })));
    await expect(enviopackAdapter.create(ctx(fNoId.fn), REQ)).rejects.toMatchObject({ code: "unknown", uncertain: true });
    const never = fakeFetch(() => jsonRes({}, 500));
    await expect(enviopackAdapter.create(ctx(never.fn, { config: {} }), REQ)).rejects.toMatchObject({ code: "missing_config" });
    expect(never.calls).toHaveLength(0);
  });

  it("alta y cancelación en modo prueba: not_supported sin llamar a Envíopack", async () => {
    const never = fakeFetch(() => jsonRes({}, 500));
    await expect(enviopackAdapter.create(ctx(never.fn, { sandbox: true }), REQ)).rejects.toMatchObject({ code: "not_supported" });
    await expect(enviopackAdapter.cancel(ctx(never.fn, { sandbox: true }), REF)).rejects.toMatchObject({ code: "not_supported" });
    expect(never.calls).toHaveLength(0);
  });

  it("etiqueta: not_ready hasta que el envío está procesado; después PDF", async () => {
    const wait = routes((_c, r) => (r === "GET /envios/358" ? jsonRes(F.ENVIO_EN_PROCESO) : jsonRes({}, 500)));
    await expect(enviopackAdapter.label(ctx(wait.fn), REF, "pdf")).rejects.toMatchObject({ code: "not_ready" });
    const ok = routes((_c, r) =>
      r === "GET /envios/358" ? jsonRes(F.ENVIO_PROCESADO) : r === "GET /envios/358/etiqueta?formato=pdf" ? new Response(F.PDF_BYTES, { status: 200 }) : jsonRes({}, 500),
    );
    const file = await enviopackAdapter.label(ctx(ok.fn), REF, "pdf");
    expect(file).toMatchObject({ format: "pdf", mime: "application/pdf" });
    expect(new TextDecoder().decode(file.bytes.slice(0, 5))).toBe("%PDF-");
    await expect(enviopackAdapter.label(ctx(ok.fn), REF, "zpl")).rejects.toMatchObject({ code: "not_supported" });
  });

  it("seguimiento a pedido: GET /envios/:id/tracking?formato=iso", async () => {
    const f = routes(() => jsonRes(F.TRACKING_ISO));
    const ev = await enviopackAdapter.track(ctx(f.fn), REF);
    expect(route(f.calls[1]!)).toBe("GET /envios/358/tracking?formato=iso");
    expect(ev).toHaveLength(5);
    await expect(enviopackAdapter.track(ctx(f.fn), { ...REF, external_id: "../x" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("cancelar: borra el pedido si no fue procesado; procesado → not_supported", async () => {
    const f = routes((_c, r) => (r === "GET /envios/358" ? jsonRes(F.ENVIO_EN_PROCESO) : r === "DELETE /pedidos/352" ? new Response(null, { status: 204 }) : jsonRes({}, 500)));
    await enviopackAdapter.cancel(ctx(f.fn), REF);
    expect(f.calls.map(route)).toEqual(["POST /auth", "GET /envios/358", "DELETE /pedidos/352"]);
    const p = routes(() => jsonRes(F.ENVIO_PROCESADO));
    await expect(enviopackAdapter.cancel(ctx(p.fn), REF)).rejects.toMatchObject({ code: "not_supported" });
  });
});
