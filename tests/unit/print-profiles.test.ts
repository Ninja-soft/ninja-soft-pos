import { describe, it, expect } from "vitest";
import { resolveEffective, type ConfigOverride } from "@/lib/config/inheritance";
import {
  clampDensity,
  clampPrintCopies,
  coercePaper,
  defaultPrintProfiles,
  defaultProfile,
  normalizePrintProfiles,
  normalizeProfile,
  PRINT_DOC_TYPES,
} from "@/lib/print/profiles";

describe("clampPrintCopies", () => {
  it("acota a 1..20 y trunca", () => {
    expect(clampPrintCopies(0)).toBe(1);
    expect(clampPrintCopies(-5)).toBe(1);
    expect(clampPrintCopies(3.9)).toBe(3);
    expect(clampPrintCopies(99)).toBe(20);
  });
  it("cae a 1 ante valores no numéricos", () => {
    expect(clampPrintCopies("abc")).toBe(1);
    expect(clampPrintCopies(NaN)).toBe(1);
    expect(clampPrintCopies(null)).toBe(1);
  });
});

describe("coercePaper", () => {
  it("respeta un papel válido para el tipo", () => {
    expect(coercePaper("sale", "a4")).toBe("a4");
    expect(coercePaper("product_label", "80")).toBe("80");
  });
  it("cae al papel por default del tipo si el guardado no aplica", () => {
    // La etiqueta no admite A4 → cae a su default (58).
    expect(coercePaper("product_label", "a4")).toBe("58");
    // Un papel basura en el ticket de venta → cae a su default (80).
    expect(coercePaper("sale", "thermal")).toBe("80");
  });
});

describe("defaultProfile / defaultPrintProfiles", () => {
  it("la etiqueta arranca en 58mm/font chica; el resto en 80mm/normal", () => {
    expect(defaultProfile("product_label")).toMatchObject({ paper: "58", font: "sm" });
    expect(defaultProfile("sale")).toMatchObject({ paper: "80", font: "md" });
  });
  it("ningún default imprime en automático (manual por defecto)", () => {
    const all = defaultPrintProfiles();
    for (const t of PRINT_DOC_TYPES) expect(all[t].auto).toBe(false);
  });
});

describe("normalizeProfile", () => {
  it("completa campos faltantes con el default del tipo", () => {
    expect(normalizeProfile("sale", { copies: 2 })).toEqual({
      paper: "80",
      copies: 2,
      auto: false,
      font: "md",
      margin: "normal",
      output: "web",
      density: null,
      cut: "partial",
      openDrawer: false,
    });
  });
  it("ignora basura y mantiene tipos válidos", () => {
    const p = normalizeProfile("sale", { paper: "xx", copies: 999, auto: "yes", font: "huge" });
    expect(p.paper).toBe("80"); // 'xx' inválido → default del tipo
    expect(p.copies).toBe(20); // acotado
    expect(p.auto).toBe(false); // 'yes' no es booleano → default
    expect(p.font).toBe("md"); // 'huge' inválido → default
  });
  it("respeta auto=true cuando es booleano", () => {
    expect(normalizeProfile("sale", { auto: true }).auto).toBe(true);
  });
});

describe("normalizePrintProfiles", () => {
  it("ante null/objeto vacío devuelve los 5 perfiles por default", () => {
    expect(normalizePrintProfiles(null)).toEqual(defaultPrintProfiles());
    expect(normalizePrintProfiles({})).toEqual(defaultPrintProfiles());
  });
  it("mezcla lo guardado con defaults por tipo", () => {
    const out = normalizePrintProfiles({
      sale: { paper: "a4", copies: 2, auto: true },
      product_label: { paper: "a4" }, // A4 no aplica a etiqueta → cae a 58
    });
    expect(out.sale).toMatchObject({ paper: "a4", copies: 2, auto: true });
    expect(out.product_label.paper).toBe("58");
    expect(out.z_close).toEqual(defaultProfile("z_close"));
  });
});

// HW-02: salida web/ESC/POS, densidad, corte y cajón por documento.
describe("campos ESC/POS del perfil (HW-02)", () => {
  it("defaults: salida web en todos los documentos, corte parcial, densidad de la impresora, sin cajón", () => {
    const all = defaultPrintProfiles();
    for (const t of PRINT_DOC_TYPES) {
      expect(all[t]).toMatchObject({ output: "web", density: null, cut: "partial", openDrawer: false });
    }
  });

  it("un perfil viejo sin los campos nuevos se lee igual (retrocompatible)", () => {
    const viejo = { paper: "58", copies: 3, auto: true, font: "lg", margin: "none" };
    expect(normalizeProfile("sale", viejo)).toEqual({ ...viejo, output: "web", density: null, cut: "partial", openDrawer: false });
  });

  it("respeta valores válidos", () => {
    const p = normalizeProfile("sale", { output: "escpos", density: 6, cut: "full", openDrawer: true });
    expect(p).toMatchObject({ output: "escpos", density: 6, cut: "full", openDrawer: true });
    expect(normalizeProfile("kitchen", { output: "escpos", cut: "none" }).cut).toBe("none");
  });

  it("valores fuera de rango o basura caen al default o se acotan", () => {
    const p = normalizeProfile("sale", { output: "bluetooth", density: 99, cut: "half", openDrawer: "si" });
    expect(p.output).toBe("web");
    expect(p.density).toBe(8);
    expect(p.cut).toBe("partial");
    expect(p.openDrawer).toBe(false);
    expect(clampDensity(0)).toBe(1);
    expect(clampDensity(-3)).toBe(1);
    expect(clampDensity(4.6)).toBe(5);
    expect(clampDensity("5")).toBeNull();
    expect(clampDensity(NaN)).toBeNull();
    expect(clampDensity(undefined)).toBeNull();
    expect(clampDensity(null)).toBeNull();
  });

  it("herencia negocio → sucursal → caja: gana el perfil del nivel más cercano, por documento", () => {
    const ov = (scope: ConfigOverride["scope"], id: string, patch: Record<string, unknown>): ConfigOverride => ({
      scope,
      scope_id: id,
      domain: "pos_settings",
      domain_key: "",
      patch,
    });
    const base = {
      print_profiles: normalizePrintProfiles({ sale: { output: "escpos", density: 3, cut: "full" } }) as unknown as Record<
        string,
        unknown
      >,
    };
    const ovs = [
      ov("store", "s1", { print_profiles: { sale: { output: "escpos", density: 5, cut: "partial", openDrawer: true } } }),
      ov("register", "r1", { print_profiles: { z_close: { output: "escpos", cut: "none" } } }),
    ];
    const target = { groupId: null, storeId: "s1", registerId: "r1", multiStore: true, multiRegister: true };
    const eff = normalizePrintProfiles(resolveEffective("pos_settings", "", base, ovs, target).value.print_profiles);
    // sale: la sucursal pisa al negocio.
    expect(eff.sale).toMatchObject({ output: "escpos", density: 5, cut: "partial", openDrawer: true });
    // z_close: la caja lo pisa; los campos que no guardó toman default.
    expect(eff.z_close).toMatchObject({ output: "escpos", density: null, cut: "none", openDrawer: false });
    // return: sin overrides, hereda el default del negocio.
    expect(eff.return.output).toBe("web");
    // Otra caja de la misma sucursal no ve el override de r1.
    const other = normalizePrintProfiles(
      resolveEffective("pos_settings", "", base, ovs, { ...target, registerId: "r2" }).value.print_profiles,
    );
    expect(other.z_close.output).toBe("web");
    expect(other.sale.density).toBe(5);
  });
});
