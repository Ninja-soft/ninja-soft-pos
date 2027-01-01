// @vitest-environment node
// Adaptador de Correo Argentino · MiCorreo (LOG-01 · ADR-310) con fixtures de
// los ejemplos del manual público (tests/fixtures/shipping/correoArgentino.ts).
// fetch falso: nunca llama a Correo Argentino.
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MICORREO_DOC_URL,
  clearMiCorreoCache,
  correoArgentinoAdapter,
  dimensionsFor,
  importBody,
  mapCorreoArgentinoStatus,
  parseAgencies,
  parseRates,
  provinceCode,
  ratesBody,
} from "@/supabase/functions/_shared/shipping/correoArgentino";
import { jwtExpMs } from "@/supabase/functions/_shared/shipping/http";
import { ADAPTER_VERIFIED } from "@/supabase/functions/_shared/shipping/registry";
import { SHIPMENT_STATUSES } from "@/supabase/functions/_shared/shipping/status";
import type { CarrierContext, CreateShipmentRequest, QuoteRequest } from "@/supabase/functions/_shared/shipping/types";
import { PROVIDER_GUIDES } from "@/lib/shipping/providers";
import * as F from "../fixtures/shipping/correoArgentino";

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

const QA = "https://apitest.correoargentino.com.ar/micorreo/v1";
// Antes del exp del token del manual (2022-04-27 00:16:20 UTC).
const NOW = new Date("2022-04-26T20:00:00Z");

function ctx(fetchFn: CarrierContext["fetch"], over: Partial<CarrierContext> = {}): CarrierContext {
  return {
    sandbox: true,
    config: {},
    secrets: { api_user: "app", api_password: "app-secret", username: "pyme@mail.com", password: "secret" },
    fetch: fetchFn,
    now: () => NOW,
    ...over,
  };
}

/** Rutas base: token y validate OK; el resto lo decide `rest`. */
function routes(rest: (c: Call) => Response | Promise<Response>) {
  return fakeFetch((c) => {
    if (c.url === `${QA}/token`) return jsonRes(F.TOKEN_OK);
    if (c.url === `${QA}/users/validate`) return jsonRes(F.USER_VALID);
    return rest(c);
  });
}

const body = (c: Call | undefined) => JSON.parse(String(c?.init?.body ?? "null"));
const headers = (c: Call | undefined) => (c?.init?.headers ?? {}) as Record<string, string>;

const QUOTE: QuoteRequest = {
  origin: { postal_code: "1757" },
  destination: { postal_code: "B1704ABC" },
  packages: [{ weight_kg: 2.5, length_cm: 30, width_cm: 20, height_cm: 10 }],
  declared_value: 5000,
};

const REQ: CreateShipmentRequest = {
  reference: "8f2a1c3e-0000-4000-8000-000000000001",
  service_type: "door",
  origin: { street: "Thames", number: "100", city: "CABA", province: "CABA", postal_code: "1414" },
  sender: { name: "Ninja Test", email: "a@b.com", phone: "1144445555" },
  recipient: { name: "Cliente Prueba", email: "cliente@mail.com", phone: "1155556666" },
  destination: { street: "Av Alberdi", number: "3000", floor: "10", apartment: "Dpto B", city: "Buenos Aires", province: "Buenos Aires", postal_code: "1425" },
  packages: [{ weight_kg: 1, length_cm: 40, width_cm: 20, height_cm: 20 }],
  declared_value: 500,
};

beforeEach(() => clearMiCorreoCache());

describe("Correo Argentino · payloads del manual", () => {
  it("rates: CP de 4 dígitos, gramos y cm enteros; sin servicio pide las dos tarifas", () => {
    expect(ratesBody("0090000025", QUOTE)).toEqual({
      customerId: "0090000025",
      postalCodeOrigin: "1757",
      postalCodeDestination: "1704",
      dimensions: { weight: 2500, height: 10, width: 20, length: 30 },
    });
    expect(ratesBody("1", { ...QUOTE, service_type: "branch" }).deliveredType).toBe("S");
    expect(ratesBody("1", { ...QUOTE, service_type: "door" }).deliveredType).toBe("D");
  });

  it("lee la respuesta de tarifas: D → domicilio, S → sucursal, filtra por servicio", () => {
    const q = parseRates(F.RATES_BOTH);
    expect(q).toEqual([
      { provider_key: "correo_argentino", service_type: "door", service_code: "CP", service_name: "Paq.ar Clásico a domicilio", cost: 498.06, currency: "ARS" },
      { provider_key: "correo_argentino", service_type: "branch", service_code: "CP", service_name: "Paq.ar Clásico a sucursal", cost: 398.06, currency: "ARS" },
    ]);
    expect(parseRates(F.RATES_BOTH, "branch").map((x) => x.service_type)).toEqual(["branch"]);
    expect(() => parseRates({ rates: [] })).toThrow(/no devolvió tarifas/);
  });

  it("error de CP: destino u origen sin 4 dígitos no sale a la red", () => {
    expect(() => ratesBody("1", { ...QUOTE, destination: { postal_code: "14" } })).toThrow(/postal de destino no es válido/);
    expect(() => ratesBody("1", { ...QUOTE, origin: { postal_code: "" } })).toThrow(/postal de despacho/);
  });

  it("topes del manual: un bulto, 1 g a 25 kg, medidas hasta 150 cm", () => {
    expect(dimensionsFor([{ weight_kg: 0.0004, length_cm: 1.2, width_cm: 1, height_cm: 1 }])).toEqual({ weight: 1, height: 1, width: 1, length: 2 });
    expect(() => dimensionsFor([{ weight_kg: 26, length_cm: 10, width_cm: 10, height_cm: 10 }])).toThrow(/25 kg/);
    expect(() => dimensionsFor([{ weight_kg: 1, length_cm: 151, width_cm: 10, height_cm: 10 }])).toThrow(/150 cm/);
    const p = { weight_kg: 1, length_cm: 10, width_cm: 10, height_cm: 10 };
    expect(() => dimensionsFor([p, p])).toThrow(/un solo bulto/);
  });

  it("import a domicilio: forma del ejemplo del manual, piso y depto a 3 caracteres", () => {
    const b = importBody("0005000033", REQ) as Record<string, any>;
    expect(b).toMatchObject({ customerId: "0005000033", extOrderId: REQ.reference, orderNumber: "8F2A1C3E" });
    expect(b.recipient).toEqual({ name: "Cliente Prueba", phone: "1155556666", cellPhone: "", email: "cliente@mail.com" });
    expect(b.shipping).toEqual({
      deliveryType: "D",
      agency: null,
      address: { streetName: "Av Alberdi", streetNumber: "3000", floor: "10", apartment: "Dpt", city: "Buenos Aires", provinceCode: "B", postalCode: "1425" },
      weight: 1000,
      declaredValue: 500,
      height: 20,
      length: 40,
      width: 20,
    });
    expect(b.sender.originAddress).toMatchObject({ streetName: "Thames", provinceCode: "C", postalCode: "1414" });
  });

  it("import a sucursal exige la sucursal; email del destinatario obligatorio", () => {
    const b = importBody("1", { ...REQ, service_type: "branch", pickup_point_id: "B0107", destination: { postal_code: "1842" } }) as Record<string, any>;
    expect(b.shipping).toMatchObject({ deliveryType: "S", agency: "B0107" });
    expect(() => importBody("1", { ...REQ, service_type: "branch" })).toThrow(/Elegí la sucursal/);
    expect(() => importBody("1", { ...REQ, recipient: { name: "Sin mail" } })).toThrow(/email del destinatario/);
    expect(() => importBody("1", { ...REQ, destination: { postal_code: "1425" } })).toThrow(/calle, número y localidad/);
  });

  it("provincias: nombres, alias, código y CPA → código del manual", () => {
    expect(provinceCode("Córdoba")).toBe("X");
    expect(provinceCode("CABA")).toBe("C");
    expect(provinceCode("Capital Federal")).toBe("C");
    expect(provinceCode("Buenos Aires")).toBe("B");
    expect(provinceCode("Tierra del Fuego, Antártida e Islas del Atlántico Sur")).toBe("V");
    expect(provinceCode("q")).toBe("Q");
    expect(provinceCode("B1842ZAB")).toBe("B");
    expect(provinceCode("1842")).toBeNull();
    expect(provinceCode("Narnia")).toBeNull();
  });

  it("sucursales: sólo activas con retiro, las más cercanas al CP primero", () => {
    const p = parseAgencies(F.AGENCIES, "1842");
    expect(p.map((x) => x.id)).toEqual(["B0107", "B0200"]);
    expect(p[0]).toMatchObject({
      name: "Monte Grande",
      address: "Vicente Lopez 448",
      city: "Monte Grande",
      postal_code: "B1842ZAB",
      kind: "branch",
      hours: "Lun 09:30-18:00 · Mar 10:00-18:00 · Mié 10:00-18:00 · Jue 10:00-18:00 · Vie 10:00-18:00",
    });
    expect(p[0]!.lat).toBeCloseTo(-34.8194);
  });
});

describe("Correo Argentino · estados", () => {
  it.each([
    ["Importado en MiCorreo", "created"],
    ["PREIMPOSICION", "created"],
    ["IMPOSICION", "picked_up"],
    ["Admitido", "picked_up"],
    ["EN TRÁNSITO", "in_transit"],
    ["En proceso de clasificación", "in_transit"],
    ["EN ESPERA EN SUCURSAL", "ready_for_pickup"],
    ["En poder del distribuidor", "out_for_delivery"],
    ["EN DISTRIBUCIÓN", "out_for_delivery"],
    ["ENTREGADO", "delivered"],
    ["NO ENTREGADO - Ausente", "failed_attempt"],
    ["DEVUELTO AL REMITENTE", "returned"],
    ["Cancelado", "cancelled"],
    ["Algo nuevo", null],
    ["", null],
  ])("%s → %s", (estado, want) => {
    expect(mapCorreoArgentinoStatus(estado)).toBe(want);
    expect(correoArgentinoAdapter.mapStatus(estado)).toBe(want);
  });

  it("todo estado mapeado es un estado normalizado de status.ts", () => {
    for (const s of ["ENTREGADO", "EN TRÁNSITO", "IMPOSICION", "Cancelado"]) {
      expect(SHIPMENT_STATUSES).toContain(mapCorreoArgentinoStatus(s));
    }
  });
});

describe("Correo Argentino · adaptador con fetch falso", () => {
  it("token por Basic una vez, luego Bearer; customerId por /users/validate", async () => {
    const f = routes(() => jsonRes(F.RATES_BOTH));
    const c = ctx(f.fn);
    await correoArgentinoAdapter.quote(c, QUOTE);
    await correoArgentinoAdapter.quote(c, QUOTE);
    expect(f.calls.filter((x) => x.url.endsWith("/token"))).toHaveLength(1);
    expect(f.calls.filter((x) => x.url.endsWith("/users/validate"))).toHaveLength(1);
    expect(f.calls[0]!.init?.method).toBe("POST");
    expect(headers(f.calls[0]).Authorization).toBe(`Basic ${btoa("app:app-secret")}`);
    expect(body(f.calls[1])).toEqual({ email: "pyme@mail.com", password: "secret" });
    const rate = f.calls.find((x) => x.url === `${QA}/rates`);
    expect(headers(rate).Authorization).toBe(`Bearer ${F.TOKEN_OK.token}`);
    expect(body(rate).customerId).toBe("0090000025");
  });

  it("cotizar devuelve domicilio y sucursal; con customer_id en config no valida el usuario", async () => {
    const f = routes(() => jsonRes(F.RATES_BOTH));
    const q = await correoArgentinoAdapter.quote(ctx(f.fn, { config: { customer_id: "0000550997" } }), QUOTE);
    expect(q.map((x) => [x.service_type, x.cost])).toEqual([
      ["door", 498.06],
      ["branch", 398.06],
    ]);
    expect(f.calls.some((x) => x.url.endsWith("/users/validate"))).toBe(false);
  });

  it("producción usa api.correoargentino.com.ar", async () => {
    const f = fakeFetch((c) => (c.url.endsWith("/token") ? jsonRes(F.TOKEN_OK) : jsonRes(F.USER_VALID)));
    const r = await correoArgentinoAdapter.testConnection(ctx(f.fn, { sandbox: false }));
    expect(f.calls[0]!.url).toBe("https://api.correoargentino.com.ar/micorreo/v1/token");
    expect(r).toEqual({ ok: true, detail: "Cuenta MiCorreo válida (cliente 0090000025) en producción." });
  });

  it("401 en el token: credencial inválida, sin reintento", async () => {
    const f = fakeFetch(() => jsonRes(F.UNAUTHORIZED, 401));
    await expect(correoArgentinoAdapter.testConnection(ctx(f.fn))).rejects.toMatchObject({ code: "invalid_credentials", retryable: false });
    expect(f.calls).toHaveLength(1);
  });

  it("401 en una llamada renueva el token una vez", async () => {
    let first = true;
    const f = routes(() => {
      if (first) {
        first = false;
        return jsonRes(F.UNAUTHORIZED, 401);
      }
      return jsonRes(F.RATES_BOTH);
    });
    await expect(correoArgentinoAdapter.quote(ctx(f.fn, { config: { customer_id: "1" } }), QUOTE)).resolves.toHaveLength(2);
    expect(f.calls.filter((x) => x.url.endsWith("/token"))).toHaveLength(2);
  });

  it("usuario MiCorreo inexistente (404 del manual) → credenciales inválidas", async () => {
    const f = fakeFetch((c) => (c.url.endsWith("/token") ? jsonRes(F.TOKEN_OK) : jsonRes(F.USER_INVALID, 404)));
    await expect(correoArgentinoAdapter.testConnection(ctx(f.fn))).rejects.toMatchObject({
      code: "invalid_credentials",
      message: "MiCorreo no reconoce el email o la contraseña de la cuenta.",
    });
  });

  it("faltan credenciales: missing_config sin salir a la red", async () => {
    const f = fakeFetch(() => jsonRes({}));
    await expect(correoArgentinoAdapter.quote(ctx(f.fn, { secrets: {} }), QUOTE)).rejects.toMatchObject({ code: "missing_config" });
    await expect(correoArgentinoAdapter.quote(ctx(f.fn, { secrets: { api_user: "a", api_password: "b" } }), QUOTE)).rejects.toMatchObject({
      code: "missing_config",
    });
    expect(f.calls.filter((x) => !x.url.endsWith("/token"))).toHaveLength(0);
  });

  it("cotizar con 402 del manual: validación con el mensaje de Correo", async () => {
    const f = routes(() => jsonRes(F.RATES_BAD_CUSTOMER, 402));
    await expect(correoArgentinoAdapter.quote(ctx(f.fn), QUOTE)).rejects.toMatchObject({
      code: "validation",
      message: "Cliente FAP no identificado 0000000000",
      retryable: false,
    });
  });

  it("cotizar con 5xx se puede reintentar (no escribe)", async () => {
    const f = routes(() => new Response("x", { status: 503 }));
    await expect(correoArgentinoAdapter.quote(ctx(f.fn), QUOTE)).rejects.toMatchObject({ code: "carrier_unavailable", retryable: true, uncertain: false });
  });

  it("importar OK: external_id = id del envío, sin seguimiento (lo asigna MiCorreo)", async () => {
    const f = routes((c) => {
      expect(c.url).toBe(`${QA}/shipping/import`);
      return jsonRes(F.IMPORT_OK);
    });
    const r = await correoArgentinoAdapter.create(ctx(f.fn), REQ);
    expect(r).toEqual({ external_id: REQ.reference, tracking_number: "", status: "created", carrier_status: "Importado en MiCorreo" });
    const imp = f.calls.find((x) => x.url.endsWith("/shipping/import"));
    expect(body(imp).extOrderId).toBe(REQ.reference);
  });

  it("importar otra vez (\"ya fue importada\") se toma como hecho, no como error", async () => {
    const f = routes(() => jsonRes(F.IMPORT_DUPLICATE, 402));
    await expect(correoArgentinoAdapter.create(ctx(f.fn), REQ)).resolves.toMatchObject({ external_id: REQ.reference, status: "created" });
  });

  it("importar con sucursal inválida: validación, ni reintento ni duda", async () => {
    const f = routes(() => jsonRes(F.IMPORT_BAD_BRANCH, 402));
    await expect(
      correoArgentinoAdapter.create(ctx(f.fn), { ...REQ, service_type: "branch", pickup_point_id: "X0000", destination: { postal_code: "1425" } }),
    ).rejects.toMatchObject({ code: "validation", retryable: false, uncertain: false, message: "Verifique la sucursal de destino" });
  });

  it("importar con 5xx, corte o 2xx sin confirmar: queda EN DUDA", async () => {
    const f5 = routes(() => new Response("boom", { status: 502 }));
    await expect(correoArgentinoAdapter.create(ctx(f5.fn), REQ)).rejects.toMatchObject({ uncertain: true, retryable: false });
    const net = routes(() => {
      throw new TypeError("network down");
    });
    await expect(correoArgentinoAdapter.create(ctx(net.fn), REQ)).rejects.toMatchObject({ uncertain: true });
    const empty = routes(() => jsonRes({}));
    await expect(correoArgentinoAdapter.create(ctx(empty.fn), REQ)).rejects.toMatchObject({ uncertain: true });
  });

  it("sucursales por provincia (de la consulta o del CPA); sin provincia pide completarla", async () => {
    const f = routes(() => jsonRes(F.AGENCIES));
    const p = await correoArgentinoAdapter.listPoints(ctx(f.fn), { postal_code: "1842", province: "Buenos Aires" });
    expect(p[0]!.id).toBe("B0107");
    const ag = f.calls.find((x) => x.url.includes("/agencies"))!;
    expect(ag.init?.method).toBe("GET");
    expect(ag.url).toBe(`${QA}/agencies?customerId=0090000025&provinceCode=B`);
    await expect(correoArgentinoAdapter.listPoints(ctx(f.fn), { postal_code: "1842" })).rejects.toMatchObject({ code: "validation" });
  });

  it("sin etiqueta, seguimiento ni cancelación por API (se termina en la web)", async () => {
    const c = ctx(fakeFetch(() => jsonRes({})).fn);
    const ref = { reference: "r", external_id: "e", tracking_number: "", service_type: "door" as const, created_at: "" };
    await expect(correoArgentinoAdapter.label(c, ref)).rejects.toMatchObject({ code: "not_supported", message: /web de MiCorreo/ });
    await expect(correoArgentinoAdapter.track(c, ref)).rejects.toMatchObject({ code: "not_supported" });
    await expect(correoArgentinoAdapter.cancel(c, ref)).rejects.toMatchObject({ code: "not_supported" });
    expect(correoArgentinoAdapter.capabilities).toMatchObject({ quote: true, points: true, label: false, track: false, cancel: false });
  });

  it("PAQ.AR queda fuera", async () => {
    await expect(correoArgentinoAdapter.quote(ctx(fakeFetch(() => jsonRes({})).fn, { config: { api: "paqar" } }), QUOTE)).rejects.toMatchObject({
      code: "not_supported",
    });
  });
});

describe("Correo Argentino · registro, guía y migración", () => {
  it("marcado sin verificar y con la advertencia Próximamente hasta LOG-H01", () => {
    expect(ADAPTER_VERIFIED.correo_argentino).toBe(false);
    expect(ADAPTER_VERIFIED.andreani).toBe(true);
    const g = PROVIDER_GUIDES.correo_argentino!;
    expect(g.warning).toMatch(/^Próximamente/);
    expect(g.warning).toMatch(/web/);
    expect(g.fields.filter((x) => x.secret).map((x) => x.key)).toEqual(["api_user", "api_password", "username", "password"]);
  });

  it("el token del manual vence según su JWT", () => {
    expect(jwtExpMs(F.TOKEN_OK.token, 0)).toBe(F.TOKEN_EXP_SECONDS * 1000);
  });

  it("migración: flag per_tenant apagado, esqueleto sólo con piloto y capacidades del manual", () => {
    const sql = fs.readFileSync(path.join(process.cwd(), "supabase", "migrations", "20270214120000_log01_correo_argentino.sql"), "utf8");
    expect(sql).toMatch(
      /insert into feature_flags \(key, description, default_enabled\)\s*values \('shipping_correo_argentino', '\[per_tenant\][^']*', false\)\s*on conflict \(key\) do nothing;/,
    );
    expect(sql).toContain("and not shipping_pilot_flag_on(p_tenant, p_provider) then");
    expect(sql).toMatch(/create or replace function shipping_pilot_flag_on[\s\S]*?security definer\s*set search_path = public, pg_temp/);
    expect(sql).toContain("revoke all on function shipping_pilot_flag_on(uuid, text) from public, anon, authenticated;");
    expect(sql).toContain('"track":false');
    expect(sql).toContain(MICORREO_DOC_URL);
  });
});
