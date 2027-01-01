// @vitest-environment node
// PRD-09 (ADR-301): helpers puros de gift cards (código, estado, listado) y
// guard estático de la migración de consulta por código. Lo dinámico (rol,
// tope, auditoría contra la base) corre en
// tests/integration/rls-gift-card-lookup.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GIFT_CARD_FISCAL_NOTICE,
  giftCardAmountError,
  giftCardErrorMessage,
  giftCardExpiry,
  giftCardStatus,
  looksLikeGiftCard,
  maskGiftCardCode,
  normalizeGiftCardCode,
  setPendingDedication,
  takePendingDedication,
} from "@/lib/giftCards/code";
import { filterGiftCards, giftCardXlsxRows, summarizeGiftCards, type GiftCardListRow } from "@/lib/giftCards/list";
import { RPC_ROLE_MANIFEST } from "../fixtures/rpcRoleManifest";

const ROOT = join(__dirname, "..", "..");
const MIG = "20270212170000_prd09_gift_card_lookup.sql";
const sql = readFileSync(join(ROOT, "supabase", "migrations", MIG), "utf8").replace(/\r\n/g, "\n");
const body = sql.replace(/--.*$/gm, "");

describe("PRD-09 · código de gift card", () => {
  it("normaliza minúsculas, espacios y sin guiones al formato GC-XXXX-XXXX-XXXX-XXXX", () => {
    expect(normalizeGiftCardCode("gc-abcd-efgh-jkln-pq23")).toBe("GC-ABCD-EFGH-JKLN-PQ23");
    expect(normalizeGiftCardCode(" GCABCDEFGHJKLNPQ23 ")).toBe("GC-ABCD-EFGH-JKLN-PQ23");
    expect(normalizeGiftCardCode("GC ABCD EFGH JKLN PQ23")).toBe("GC-ABCD-EFGH-JKLN-PQ23");
  });

  it("rechaza lo que no es una gift card (vale VAL-, símbolos ambiguos, largo)", () => {
    expect(normalizeGiftCardCode("VAL-ABCDEFGH")).toBeNull();
    expect(normalizeGiftCardCode("GC-ABCD-EFGH-JKLN-PQ2")).toBeNull();
    expect(normalizeGiftCardCode("GC-ABCD-EFGH-JKLN-PQ230")).toBeNull();
    // I, O, 0 y 1 no están en el alfabeto (ADR-296).
    expect(normalizeGiftCardCode("GC-ABCD-EFGH-JKLN-PQ01")).toBeNull();
    expect(normalizeGiftCardCode("GC-IOAB-EFGH-JKLN-PQ23")).toBeNull();
    expect(normalizeGiftCardCode("")).toBeNull();
    expect(normalizeGiftCardCode(null)).toBeNull();
  });

  it("enmascara con los últimos 4 y detecta el prefijo", () => {
    expect(maskGiftCardCode("pq23")).toBe("GC-····-····-····-PQ23");
    expect(maskGiftCardCode(null)).toBe("GC-····-····-····-····");
    expect(looksLikeGiftCard("gc-ab")).toBe(true);
    expect(looksLikeGiftCard("VAL-AB")).toBe(false);
  });

  it("estado efectivo: activa vencida = vencida", () => {
    const now = new Date("2027-06-01T12:00:00Z");
    expect(giftCardStatus({ status: "active", expires_at: "2027-05-31T00:00:00Z" }, now)).toBe("expired");
    expect(giftCardStatus({ status: "active", expires_at: "2027-07-01T00:00:00Z" }, now)).toBe("active");
    expect(giftCardStatus({ status: "active", expires_at: null }, now)).toBe("active");
    expect(giftCardStatus({ status: "redeemed", expires_at: "2027-05-31T00:00:00Z" }, now)).toBe("redeemed");
    expect(giftCardStatus({ status: "void", expires_at: null }, now)).toBe("void");
    expect(giftCardExpiry(null)).toBe("Sin vencimiento");
  });

  it("errores en castellano", () => {
    expect(giftCardErrorMessage(new Error("rate_limited"))).toMatch(/Esperá un minuto/);
    expect(giftCardErrorMessage({ message: "voucher_already_redeemed" })).toBe("La gift card ya fue usada");
    expect(giftCardErrorMessage(new Error("gift_card_invalid_code"))).toMatch(/GC-XXXX/);
    expect(giftCardErrorMessage(new Error("otra cosa"))).toMatch(/No se pudo/);
  });

  it("la dedicatoria se consume una sola vez y se recorta", () => {
    setPendingDedication({ to: "  Ana  ", message: "x".repeat(300) });
    const d = takePendingDedication();
    expect(d?.to).toBe("Ana");
    expect(d?.message).toHaveLength(140);
    expect(takePendingDedication()).toBeNull();
    setPendingDedication({ to: " ", message: "" });
    expect(takePendingDedication()).toBeNull();
  });

  it("el aviso fiscal sugiere venta no fiscal o no gravado (ADR-296, pregunta 1)", () => {
    expect(GIFT_CARD_FISCAL_NOTICE).toMatch(/doble facturación/);
    expect(GIFT_CARD_FISCAL_NOTICE).toMatch(/Sólo ticket/);
    expect(GIFT_CARD_FISCAL_NOTICE).toMatch(/No gravado/);
  });
});

describe("PRD-09 · monto de la gift card en el POS", () => {
  const fixed = { id: "p", name: "GC", sku: null, price: 5000, unit: "un", category_id: null, price_mode: null, open_price_min: null, open_price_max: null };
  const open = { ...fixed, price_mode: "open" as const, open_price_min: 1000, open_price_max: 50000 };
  it("valida el rango del precio libre", () => {
    expect(giftCardAmountError(fixed, 5000)).toBeNull();
    expect(giftCardAmountError(open, 500)).toMatch(/mínimo/);
    expect(giftCardAmountError(open, 60000)).toMatch(/máximo/);
    expect(giftCardAmountError(open, 0)).toMatch(/mayor a \$0/);
    expect(giftCardAmountError(null, 100)).toMatch(/Elegí/);
  });
});

describe("PRD-09 · listado", () => {
  const now = new Date("2027-06-01T12:00:00Z");
  const rows: GiftCardListRow[] = [
    { id: "1", code_last4: "AAAA", amount: 5000, status: "active", expires_at: "2028-01-01T00:00:00Z", created_at: "2027-01-01T00:00:00Z", redeemed_at: null },
    { id: "2", code_last4: "BBBB", amount: 3000, status: "redeemed", expires_at: null, created_at: "2027-01-02T00:00:00Z", redeemed_at: "2027-02-01T00:00:00Z", redeemed_by: "Ana" },
    { id: "3", code_last4: "CCCC", amount: 2000, status: "active", expires_at: "2027-03-01T00:00:00Z", created_at: "2026-03-01T00:00:00Z", redeemed_at: null },
    { id: "4", code_last4: "DDDD", amount: 1000, status: "void", expires_at: null, created_at: "2027-01-03T00:00:00Z", redeemed_at: null },
  ];
  it("resume emitidas, disponibles, usadas, vencidas y anuladas", () => {
    const s = summarizeGiftCards(rows, now);
    expect(s.issued).toEqual({ count: 4, amount: 11000 });
    expect(s.active).toEqual({ count: 1, amount: 5000 });
    expect(s.redeemed).toEqual({ count: 1, amount: 3000 });
    expect(s.expired).toEqual({ count: 1, amount: 2000 });
    expect(s.void).toEqual({ count: 1, amount: 1000 });
    expect(filterGiftCards(rows, "expired", now).map((r) => r.id)).toEqual(["3"]);
    expect(filterGiftCards(rows, "all", now)).toHaveLength(4);
  });
  it("el XLSX lleva el código enmascarado, nunca el completo", () => {
    const x = giftCardXlsxRows(rows, now);
    expect(x[0]!.code).toBe("GC-····-····-····-AAAA");
    expect(x[1]).toMatchObject({ status: "Usada", redeemed_by: "Ana" });
    expect(x[2]!.status).toBe("Vencida");
  });
});

describe("PRD-09 · migración gift_card_lookup", () => {
  it("SECURITY DEFINER con search_path fijo y grants sólo a authenticated", () => {
    expect(body).toMatch(/create or replace function gift_card_lookup\(p_code text\)/);
    expect(body).toMatch(/security definer\s+set search_path = public, extensions, pg_temp/);
    expect(body).toMatch(/revoke all on function gift_card_lookup\(text\) from public, anon;/);
    expect(body).toMatch(/grant execute on function gift_card_lookup\(text\) to authenticated;/);
  });

  it("corta el rol (dueño, encargado o cajero; no repartidor) antes de buscar", () => {
    const guard = body.indexOf("not in ('owner', 'manager', 'cashier')");
    const driver = body.indexOf("is_driver_member()");
    const select = body.indexOf("from store_credit_vouchers");
    expect(guard).toBeGreaterThan(-1);
    expect(driver).toBeGreaterThan(guard);
    expect(select).toBeGreaterThan(driver);
  });

  it("busca por el código exacto de una gift card del negocio (sin enumerar)", () => {
    expect(body).toMatch(/v\.tenant_id = v_tenant/);
    expect(body).toMatch(/v\.origin = 'gift_card'/);
    expect(body).toMatch(/v\.code = v_code/);
    expect(body).not.toMatch(/\blike\b|\bilike\b/i);
    expect(body).toContain("gift_card_invalid_code");
  });

  it("tope de 20 por minuto con lock por usuario, contado sobre la auditoría", () => {
    expect(body).toContain("pg_advisory_xact_lock");
    expect(body).toMatch(/v_hits >= 20/);
    expect(body).toContain("interval '1 minute'");
    expect(body).toContain("'rate_limited'");
  });

  it("audita hash + últimos 4 y no devuelve ni audita el código en claro", () => {
    const audit = body.slice(body.indexOf("insert into audit_logs"), body.indexOf("if v_v.id is null"));
    expect(audit).toContain("'gift_card_lookup'");
    expect(audit).toContain("digest(v_code, 'sha256')");
    expect(audit).not.toMatch(/'code',/);
    const ret = body.slice(body.lastIndexOf("return jsonb_build_object"));
    expect(ret).not.toMatch(/'code'\s*,/);
    expect(ret).toContain("'code_last4'");
  });

  it("no toca create_sale ni objetos de fidelización o seña", () => {
    expect(body).not.toMatch(/function create_sale/);
    expect(body).not.toMatch(/loyalty|points|deposit|sena|seña/i);
  });

  it("figura en grants.expected.json y en el manifiesto de roles", () => {
    const grants = JSON.parse(readFileSync(join(ROOT, "supabase", "security", "grants.expected.json"), "utf8")) as {
      functions: { sig: string; anon: boolean; authenticated: boolean; secdef: boolean; config: string }[];
    };
    const g = grants.functions.find((f) => f.sig === "gift_card_lookup(p_code text)");
    expect(g).toMatchObject({ anon: false, authenticated: true, secdef: true, config: "search_path=public, extensions, pg_temp" });
    expect(RPC_ROLE_MANIFEST["gift_card_lookup(p_code text)"]?.min).toBe("cashier");
  });
});
