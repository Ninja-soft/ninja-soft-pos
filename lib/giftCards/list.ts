// Listado de gift cards (Clientes → Gift cards · PRD-09 · ADR-301). PURO.
import { xlsxDate } from "@/lib/utils/xlsx";
import { giftCardStatus, maskGiftCardCode, GIFT_CARD_STATUS_LABEL, type GiftCardStatus } from "./code";

export interface GiftCardListRow {
  id: string;
  code_last4: string;
  amount: number;
  status: string;
  expires_at: string | null;
  created_at: string;
  redeemed_at: string | null;
  sale_number?: string | null;
  redeemed_by?: string | null;
}

export type GiftCardFilter = "all" | GiftCardStatus;

export interface GiftCardSummary {
  issued: { count: number; amount: number };
  active: { count: number; amount: number };
  redeemed: { count: number; amount: number };
  expired: { count: number; amount: number };
  void: { count: number; amount: number };
}

export function summarizeGiftCards(rows: GiftCardListRow[], now: Date = new Date()): GiftCardSummary {
  const z = () => ({ count: 0, amount: 0 });
  const out: GiftCardSummary = { issued: z(), active: z(), redeemed: z(), expired: z(), void: z() };
  for (const r of rows) {
    const a = Number(r.amount) || 0;
    out.issued.count += 1;
    out.issued.amount += a;
    const s = giftCardStatus(r, now);
    out[s].count += 1;
    out[s].amount += a;
  }
  for (const k of Object.keys(out) as (keyof GiftCardSummary)[]) out[k].amount = Math.round(out[k].amount * 100) / 100;
  return out;
}

export function filterGiftCards(rows: GiftCardListRow[], filter: GiftCardFilter, now: Date = new Date()): GiftCardListRow[] {
  if (filter === "all") return rows;
  return rows.filter((r) => giftCardStatus(r, now) === filter);
}

/** Filas del XLSX: código enmascarado (nunca el código completo). */
export function giftCardXlsxRows(rows: GiftCardListRow[], now: Date = new Date()) {
  return rows.map((r) => ({
    code: maskGiftCardCode(r.code_last4),
    amount: Number(r.amount) || 0,
    status: GIFT_CARD_STATUS_LABEL[giftCardStatus(r, now)],
    created_at: xlsxDate(r.created_at),
    expires_at: xlsxDate(r.expires_at),
    redeemed_at: xlsxDate(r.redeemed_at),
    sale: r.sale_number ?? "",
    redeemed_by: r.redeemed_by ?? "",
  }));
}
