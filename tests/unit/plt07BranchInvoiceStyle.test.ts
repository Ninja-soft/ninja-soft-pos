// PLT-07 (ADR-336): diseño del comprobante por sucursal. Resolver puro:
// override de la sucursal → invoice_style del negocio → default.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyBranchInvoiceStyle,
  BRANCH_INVOICE_FIELDS,
  DEFAULT_INVOICE_STYLE,
  hasBranchInvoiceOverride,
  invoiceStyleNeedsPro,
  normalizeInvoiceStyle,
  resolveInvoiceStyle,
} from "@/lib/invoices/style";
import { A4_MODELS, TICKET_MODELS } from "@/lib/invoices/models";
import { effectiveTicketBrand } from "@/lib/tickets/branchBrand";
import { fieldType, type ConfigOverride } from "@/lib/config/inheritance";
import type { SampleBrand } from "@/lib/tickets/sample";

const PRO = { pro: true, unbranded: true };
const BASIC = { pro: false, unbranded: false };
const NORTE = "00000000-0000-4000-8000-00000000000a";
const CENTRO = "00000000-0000-4000-8000-00000000000b";

const brand: SampleBrand = {
  logo_url: "https://cdn.test/negocio.png",
  legal_name: "Negocio SA",
  accent: "#123456",
  cuit: "30712345678",
  phone: null,
  address: null,
  ticket_footer: null,
  ticket_width: "80",
  ticket_title: null,
  ticket_legend: null,
  ticket_show_qr: true,
  ticket_show_logo: true,
};

const tenantStyle = { a4_model: "moderno", ticket_model: "compacto", accent_mode: "custom", accent_custom: "#aa0000" };

describe("PLT-07 · applyBranchInvoiceStyle", () => {
  it("sin override es el diseño del negocio (compatibilidad)", () => {
    expect(applyBranchInvoiceStyle(tenantStyle, null)).toEqual(normalizeInvoiceStyle(tenantStyle));
    expect(applyBranchInvoiceStyle(tenantStyle, {})).toEqual(normalizeInvoiceStyle(tenantStyle));
    expect(resolveInvoiceStyle(tenantStyle, brand, PRO)).toEqual(
      resolveInvoiceStyle(tenantStyle, { ...brand, invoice_override: null }, PRO),
    );
  });

  it("sin diseño del negocio ni override: default", () => {
    expect(applyBranchInvoiceStyle({}, null)).toEqual(DEFAULT_INVOICE_STYLE);
  });

  it("la sucursal gana sobre el negocio campo por campo; lo demás hereda", () => {
    const s = applyBranchInvoiceStyle(tenantStyle, { invoice_model: "elegante" });
    expect(s.a4_model).toBe("elegante");
    expect(s.ticket_model).toBe("compacto");
    expect(s.accent_custom).toBe("#aa0000");
  });

  it("acento y logo propios pasan a modo custom", () => {
    const s = applyBranchInvoiceStyle({}, { invoice_accent: "#00ff00", invoice_logo_url: " https://cdn.test/norte.png " });
    expect(s.accent_mode).toBe("custom");
    expect(s.accent_custom).toBe("#00ff00");
    expect(s.logo_mode).toBe("custom");
    expect(s.logo_custom_url).toBe("https://cdn.test/norte.png");
    const r = resolveInvoiceStyle({}, { ...brand, invoice_override: { invoice_accent: "#00ff00", invoice_logo_url: "https://cdn.test/norte.png" } }, PRO);
    expect(r.accent).toBe("#00ff00");
    expect(r.logoUrl).toBe("https://cdn.test/norte.png");
  });

  it("valores inválidos o null se ignoran (hereda)", () => {
    const o = { invoice_model: "inventado", ticket_model: null, invoice_accent: "rojo", invoice_logo_url: "http://inseguro" };
    expect(hasBranchInvoiceOverride(o)).toBe(false);
    expect(applyBranchInvoiceStyle(tenantStyle, o)).toEqual(normalizeInvoiceStyle(tenantStyle));
  });

  it("un modelo Pro de la sucursal sin tickets_pro vuelve al default al dibujar", () => {
    const r = resolveInvoiceStyle({}, { ...brand, invoice_override: { invoice_model: "moderno", ticket_model: "destacado" } }, BASIC);
    expect(r.a4Model).toBe("clasico");
    expect(r.ticketModel).toBe("clasico");
    expect(invoiceStyleNeedsPro(applyBranchInvoiceStyle({}, { invoice_model: "moderno" }))).toBe(true);
    expect(invoiceStyleNeedsPro(applyBranchInvoiceStyle({}, { invoice_model: "clasico" }))).toBe(false);
  });
});

describe("PLT-07 · effectiveTicketBrand", () => {
  const overrides: ConfigOverride[] = [
    { scope: "store", scope_id: NORTE, domain: "ticket", domain_key: "", patch: { invoice_model: "ejecutivo", invoice_accent: "#0000ff" } },
    // A nivel grupo no aplica (sólo sucursal).
    { scope: "store_group", scope_id: "g1", domain: "ticket", domain_key: "", patch: { ticket_model: "minimal" } },
  ];
  const target = (storeId: string) => ({ storeId, groupId: "g1", multiStore: true, multiRegister: true });

  it("Norte pisa el modelo y Centro hereda", () => {
    const norte = effectiveTicketBrand(brand, overrides, target(NORTE), null);
    expect(norte?.invoice_override).toMatchObject({ invoice_model: "ejecutivo", invoice_accent: "#0000ff" });
    expect(resolveInvoiceStyle(tenantStyle, norte, PRO).a4Model).toBe("ejecutivo");
    const centro = effectiveTicketBrand(brand, overrides, target(CENTRO), null);
    expect(centro?.invoice_override).toBeNull();
    expect(resolveInvoiceStyle(tenantStyle, centro, PRO).a4Model).toBe("moderno");
    expect(resolveInvoiceStyle(tenantStyle, centro, PRO).ticketModel).toBe("compacto");
  });

  it("sin multi_sucursal el override de la sucursal no aplica", () => {
    const b = effectiveTicketBrand(brand, overrides, { storeId: NORTE, multiStore: false, multiRegister: false }, null);
    expect(b?.invoice_override).toBeNull();
  });

  it("los campos sólo se pisan por sucursal (espejo de config_field_type)", () => {
    for (const f of BRANCH_INVOICE_FIELDS) {
      expect(fieldType("ticket", "store", f)).toBe("text");
      expect(fieldType("ticket", "store_group", f)).toBeNull();
      expect(fieldType("ticket", "register", f)).toBeNull();
    }
  });
});

describe("PLT-07 · migración", () => {
  const sql = readFileSync(join(process.cwd(), "supabase/migrations/20270219110000_plt07_diseno_sucursal.sql"), "utf8");

  it("valida contra la misma lista de modelos que el cliente", () => {
    for (const m of A4_MODELS) expect(sql).toContain(`'${m.key}'`);
    const ticketList = sql.match(/p_field = 'ticket_model' and \(p_value #>> '\{\}'\) not in\s*\(([^)]*)\)/)?.[1] ?? "";
    expect(ticketList.split(",").map((x) => x.trim().replace(/'/g, "")).sort()).toEqual(TICKET_MODELS.map((m) => m.key).sort());
    const a4List = sql.match(/p_field = 'invoice_model' and \(p_value #>> '\{\}'\) not in\s*\(([^)]*)\)/)?.[1] ?? "";
    expect(a4List.split(",").map((x) => x.trim().replace(/'/g, "")).sort()).toEqual(A4_MODELS.map((m) => m.key).sort());
  });

  it("gating con invoice_style_needs_pro → tickets_pro y trigger en config_overrides", () => {
    expect(sql).toMatch(/invoice_style_needs_pro\(v_style\)/);
    expect(sql).toMatch(/tenant_has_feature_for\(new\.tenant_id, 'tickets_pro'\)/);
    expect(sql).toMatch(/before insert or update on config_overrides/);
    expect(sql).not.toMatch(/or is_internal\(\)/i);
  });
});
