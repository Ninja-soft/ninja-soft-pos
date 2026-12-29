// PAY-13: resultado unificado de un cobro electrónico (QR / link / Point).
import { describe, expect, it } from "vitest";
import { readEdgeError, toChargeOutcome, type ChargeOutcomeKind } from "@/lib/payments/chargeOutcome";

type Row = {
  provider: string;
  res: Parameters<typeof toChargeOutcome>[1];
  kind: ChargeOutcomeKind;
  canRetry: boolean;
  suggestFallback: boolean;
  message?: RegExp;
};

const TABLE: Row[] = [
  // Estados del poll.
  { provider: "mercadopago", res: { status: "approved" }, kind: "approved", canRetry: false, suggestFallback: false },
  { provider: "mercadopago", res: { status: "pending" }, kind: "pending", canRetry: false, suggestFallback: false },
  { provider: "mercadopago", res: { status: "rejected" }, kind: "rejected", canRetry: true, suggestFallback: true, message: /rechazó el pago/ },
  { provider: "modo", res: { status: "cancelled" }, kind: "rejected", canRetry: true, suggestFallback: true, message: /se canceló/ },
  { provider: "payway", res: { status: "rejected" }, kind: "rejected", canRetry: true, suggestFallback: true },
  { provider: "getnet", res: { status: "expired" }, kind: "rejected", canRetry: true, suggestFallback: true, message: /venció sin que el cliente pagara/ },
  { provider: "nave", res: { status: "rejected" }, kind: "rejected", canRetry: true, suggestFallback: true },
  { provider: "ualabis", res: { status: "cancelled" }, kind: "rejected", canRetry: true, suggestFallback: true },
  { provider: "talo", res: { status: "expired" }, kind: "rejected", canRetry: true, suggestFallback: true },
  { provider: "mp_cupon", res: { status: "cancelled" }, kind: "rejected", canRetry: true, suggestFallback: true },
  { provider: "mercadopago_point", res: { status: "rejected" }, kind: "rejected", canRetry: true, suggestFallback: true, message: /rechazado en el lector/ },
  { provider: "mercadopago_point", res: { status: "expired" }, kind: "rejected", canRetry: true, suggestFallback: true, message: /venció en el lector/ },
  { provider: "nave_point", res: { status: "cancelled", reason: "manual_disabled_by_user" }, kind: "rejected", canRetry: true, suggestFallback: true, message: /canceló desde la terminal/ },
  { provider: "fiserv_point", res: { status: "rejected", reason: "device_busy" }, kind: "rejected", canRetry: true, suggestFallback: true, message: /ocupada/ },
  // Errores al crear: proveedor caído.
  { provider: "mercadopago", res: { error: "mp_error" }, kind: "provider_down", canRetry: true, suggestFallback: true, message: /Mercado Pago devolvió un error/ },
  { provider: "mobbex", res: { error: "mobbex_error" }, kind: "provider_down", canRetry: true, suggestFallback: true },
  { provider: "modo", res: { error: "modo_unreachable" }, kind: "provider_down", canRetry: true, suggestFallback: true, message: /comunicarnos con MODO/ },
  { provider: "nave", res: { error: "nave_unreachable" }, kind: "provider_down", canRetry: true, suggestFallback: true },
  { provider: "getnet", res: { error: "getnet_error", detail: "HTTP 503." }, kind: "provider_down", canRetry: true, suggestFallback: true, message: /Getnet no pudo crear el cobro: HTTP 503/ },
  { provider: "directo", res: { error: "directo_timeout" }, kind: "provider_down", canRetry: true, suggestFallback: true, message: /no respondió a tiempo/ },
  { provider: "dlocalgo", res: { error: "Failed to fetch" }, kind: "provider_down", canRetry: true, suggestFallback: true, message: /comunicarnos con dLocal Go/ },
  { provider: "viumi", res: { error: "", httpStatus: 502 }, kind: "provider_down", canRetry: true, suggestFallback: true },
  // Errores al crear: el proveedor no acepta este cobro.
  { provider: "gocuotas", res: { error: "gocuotas_min_amount" }, kind: "rejected", canRetry: true, suggestFallback: true, message: /desde \$1\.500/ },
  { provider: "ualabis", res: { error: "ualabis_max_amount" }, kind: "rejected", canRetry: true, suggestFallback: true },
  { provider: "mp_cupon", res: { error: "mp_cupon_amount_above_max" }, kind: "rejected", canRetry: true, suggestFallback: true },
  { provider: "directo", res: { error: "directo_rejected" }, kind: "rejected", canRetry: true, suggestFallback: true },
  // Errores de configuración del negocio.
  { provider: "mercadopago", res: { error: "not_connected" }, kind: "config_error", canRetry: false, suggestFallback: false, message: /Conectá Mercado Pago/ },
  { provider: "talo", res: { error: "payment_method_not_allowed" }, kind: "config_error", canRetry: false, suggestFallback: false, message: /Tu plan no incluye Talo/ },
  { provider: "pagos360", res: { error: "payment_method_disabled_in_store" }, kind: "config_error", canRetry: false, suggestFallback: false },
  { provider: "viumi", res: { error: "viumi_auth_failed" }, kind: "config_error", canRetry: false, suggestFallback: false },
  { provider: "getnet", res: { error: "web_checkout_not_connected" }, kind: "config_error", canRetry: false, suggestFallback: false },
  { provider: "mercadopago", res: { error: "qr_pos_not_found" }, kind: "config_error", canRetry: false, suggestFallback: false },
  { provider: "mercadopago_point", res: { error: "not_connected" }, kind: "config_error", canRetry: false, suggestFallback: false, message: /cuenta de Mercado Pago/ },
  { provider: "fiserv_point", res: { error: "not_connected" }, kind: "config_error", canRetry: false, suggestFallback: false, message: /cuenta de Fiserv/ },
  { provider: "mercadopago_point", res: { error: "device_switched_to_pdv" }, kind: "config_error", canRetry: true, suggestFallback: false, message: /modo PDV/ },
  { provider: "nave_point", res: { error: "terminal_wrong_store" }, kind: "config_error", canRetry: true, suggestFallback: false, message: /Configuración → Terminales/ },
];

describe("toChargeOutcome (PAY-13)", () => {
  it.each(TABLE)("$provider · $res → $kind", ({ provider, res, kind, canRetry, suggestFallback, message }) => {
    const o = toChargeOutcome(provider, res);
    expect(o.kind).toBe(kind);
    expect(o.canRetry).toBe(canRetry);
    expect(o.suggestFallback).toBe(suggestFallback);
    expect(o.message.length).toBeGreaterThan(0);
    if (message) expect(o.message).toMatch(message);
  });

  it("nunca muestra el código crudo de la Edge", () => {
    for (const { provider, res } of TABLE) {
      const code = res?.error;
      if (!code || code === "Failed to fetch") continue;
      expect(toChargeOutcome(provider, res).message).not.toContain(code);
    }
    const unknown = toChargeOutcome("payway", { error: "payway_weird_internal_code" });
    expect(unknown.kind).toBe("provider_down");
    expect(unknown.message).not.toContain("payway_weird_internal_code");
  });

  it("usa el nombre que ve el cajero y el texto propio de la terminal", () => {
    expect(toChargeOutcome("mobbex", { error: "mobbex_error" }, { providerName: "Mobbex QR" }).message).toMatch(/^Mobbex QR/);
    const o = toChargeOutcome("nave_point", { error: "nave_error" }, { fallbackMessage: "¿Está encendida?" });
    expect(o.message).toBe("¿Está encendida?");
    expect(o.kind).toBe("provider_down");
  });

  it("sin respuesta es un proveedor caído (nunca aprobado)", () => {
    expect(toChargeOutcome("mercadopago", null).kind).toBe("provider_down");
    expect(toChargeOutcome("mercadopago", {}).kind).toBe("provider_down");
  });
});

describe("readEdgeError", () => {
  it("lee el código de un Error(code)", async () => {
    expect(await readEdgeError(new Error("not_connected"))).toEqual({ error: "not_connected" });
  });

  it("lee el cuerpo y el HTTP de un FunctionsHttpError", async () => {
    const e = Object.assign(new Error("Edge Function returned a non-2xx status code"), {
      context: new Response(JSON.stringify({ error: "getnet_error", detail: "HTTP 503." }), { status: 502 }),
    });
    expect(await readEdgeError(e)).toEqual({ error: "getnet_error", detail: "HTTP 503.", httpStatus: 502 });
  });
});
