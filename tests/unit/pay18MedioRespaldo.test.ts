// PAY-18 · Medio de respaldo sugerido cuando el proveedor falla. El respaldo
// vive en tenant_payment_methods.config.fallback de la conexión; la hoja lo
// pone primero sólo si está habilitado, conectado y con el plan confirmado.
import { describe, expect, it } from "vitest";
import {
  checkoutSections,
  fallbackOptions,
  fallbackOwnerKey,
  readFallbackConfig,
  resolveFallbackTender,
  resolveTenders,
  tenderFullLabel,
  TENDER_BY_ID,
  type ProviderStatus,
  type TenderContext,
} from "@/lib/pos/tenders";

const row = (provider_key: string, over: Partial<ProviderStatus> = {}): ProviderStatus => ({
  provider_key,
  enabled: true,
  connected: true,
  ...over,
});

const ALL_FEATURES = { mercado_pago: true, mercadopago_point: true, modo: true, nave: true, nave_point: true };

const ctx = (over: Partial<TenderContext> = {}): TenderContext => ({
  providers: [row("cash"), row("transfer"), row("mercadopago", { fallback: "modo:qr" }), row("modo")],
  features: ALL_FEATURES,
  hasCustomer: false,
  storeCreditBalance: 0,
  ...over,
});

const byId = (c: TenderContext) => new Map(resolveTenders(c).map((t) => [t.id, t]));

describe("readFallbackConfig", () => {
  it("lee config.fallback como string no vacío", () => {
    expect(readFallbackConfig({ fallback: " cash " })).toBe("cash");
    expect(readFallbackConfig({ fallback: "" })).toBeNull();
    expect(readFallbackConfig({ fallback: 3 })).toBeNull();
    expect(readFallbackConfig(null)).toBeNull();
  });
});

describe("resolveTenders · fallbackTenderId", () => {
  it("el QR y el link de la conexión heredan el respaldo configurado", () => {
    const m = byId(ctx());
    expect(m.get("mercadopago:qr")?.fallbackTenderId).toBe("modo:qr");
    expect(m.get("mercadopago:link")?.fallbackTenderId).toBe("modo:qr");
  });

  it("el Point cuelga de la conexión de su marca", () => {
    const m = byId(
      ctx({ providers: [row("cash"), row("mercadopago", { fallback: "cash" }), row("mercadopago_point")] }),
    );
    expect(fallbackOwnerKey(TENDER_BY_ID["mercadopago:point"]!)).toBe("mercadopago");
    expect(m.get("mercadopago:point")?.fallbackTenderId).toBe("cash");
  });

  it("sin respaldo configurado → null", () => {
    const m = byId(ctx({ providers: [row("cash"), row("mercadopago")] }));
    expect(m.get("mercadopago:qr")?.fallbackTenderId).toBeNull();
  });

  it("respaldo apagado → no se ofrece", () => {
    const m = byId(
      ctx({ providers: [row("cash"), row("mercadopago", { fallback: "modo:qr" }), row("modo", { enabled: false })] }),
    );
    expect(m.get("mercadopago:qr")?.fallbackTenderId).toBeNull();
  });

  it("respaldo sin plan → no se ofrece", () => {
    const m = byId(ctx({ features: { ...ALL_FEATURES, modo: false } }));
    expect(m.get("mercadopago:qr")?.fallbackTenderId).toBeNull();
  });

  it("plan cargando → no se sugiere un medio gateado (estricto)", () => {
    const m = byId(ctx({ features: undefined }));
    expect(m.get("mercadopago:qr")?.fallbackTenderId).toBeNull();
  });

  it("respaldo de la misma conexión → no sirve (cae con el proveedor)", () => {
    const m = byId(ctx({ providers: [row("cash"), row("mercadopago", { fallback: "mercadopago:link" })] }));
    expect(m.get("mercadopago:qr")?.fallbackTenderId).toBeNull();
  });

  it("acepta una payment_providers.key: primer tender usable del proveedor", () => {
    const m = byId(ctx({ providers: [row("cash"), row("mercadopago", { fallback: "cash" })] }));
    expect(m.get("mercadopago:qr")?.fallbackTenderId).toBe("cash");
  });

  it("los medios manuales no llevan respaldo", () => {
    const m = byId(ctx({ providers: [row("cash", { fallback: "transfer" }), row("transfer")] }));
    expect(m.get("cash")?.fallbackTenderId).toBeNull();
  });
});

describe("resolveFallbackTender", () => {
  it("valor vacío → null", () => {
    expect(resolveFallbackTender(null, "mercadopago", resolveTenders(ctx()), ALL_FEATURES)).toBeNull();
  });
});

describe("fallbackOptions (selector de Configuración)", () => {
  it("lista sólo medios usables de otra conexión con plan", () => {
    const opts = fallbackOptions("mercadopago", ctx().providers, ALL_FEATURES).map((t) => t.id);
    expect(opts).toContain("cash");
    expect(opts).toContain("transfer");
    expect(opts).toContain("modo:qr");
    expect(opts.some((id) => id.startsWith("mercadopago"))).toBe(false);
  });

  it("sin plan el medio no aparece", () => {
    const opts = fallbackOptions("mercadopago", ctx().providers, { ...ALL_FEATURES, modo: false }).map((t) => t.id);
    expect(opts).not.toContain("modo:qr");
  });

  it("no ofrece medios que dependen del cliente", () => {
    const opts = fallbackOptions("mercadopago", ctx().providers, { ...ALL_FEATURES, cuenta_corriente: true });
    expect(opts.some((t) => t.group === "customer")).toBe(false);
  });
});

describe("checkoutSections · respaldo sugerido", () => {
  const all = resolveTenders(ctx());

  it("va primero, en su sección, y no se repite abajo", () => {
    const s = checkoutSections(all, {}, { suggested: "modo:qr", favorites: ["cash"] });
    expect(s[0]?.key).toBe("suggested");
    expect(s[0]?.tenders.map((t) => t.id)).toEqual(["modo:qr"]);
    expect(s[1]?.key).toBe("favorites");
    const rest = s.slice(1).flatMap((x) => x.tenders.map((t) => t.id));
    expect(rest).not.toContain("modo:qr");
  });

  it("un favorito sugerido no se duplica", () => {
    const s = checkoutSections(all, {}, { suggested: "cash", favorites: ["cash"] });
    expect(s.flatMap((x) => x.tenders.map((t) => t.id)).filter((id) => id === "cash")).toHaveLength(1);
    expect(s[0]?.key).toBe("suggested");
  });

  it("un tender oculto o inexistente no se sugiere", () => {
    expect(checkoutSections(all, { hidden: ["modo:qr"] }, { suggested: "modo:qr" })[0]?.key).not.toBe("suggested");
    expect(checkoutSections(all, {}, { suggested: "nada" })[0]?.key).not.toBe("suggested");
  });
});

describe("tenderFullLabel", () => {
  it("manuales con su rótulo; el resto con la marca", () => {
    expect(tenderFullLabel(TENDER_BY_ID["cash"]!)).toBe("Efectivo");
    expect(tenderFullLabel(TENDER_BY_ID["mercadopago:qr"]!)).toBe("Mercado Pago QR");
    expect(tenderFullLabel(TENDER_BY_ID["cheque"]!)).toBe("Cheque");
  });
});
