// Gift cards en el POS (PRD-09 · ADR-301). La emisión la hace el trigger de
// sale_items (ADR-296); acá se consulta, se lista y se arman las tarjetas a
// imprimir. El código completo sólo se pide para imprimir la tarjeta de una
// venta (`forSale`); los listados traen los últimos 4.
//
// store_credit_vouchers y la RPC nueva no están en types/database.ts (no se
// regenera en este PR): cliente sin tipar para esas llamadas. La DB valida.
import { createClient } from "@/lib/supabase/client";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";
import { normalizeGiftCardCode, type GiftCardStatus } from "@/lib/giftCards/code";

type Res = { data: unknown; error: unknown };
interface Query extends PromiseLike<Res> {
  eq: (col: string, v: unknown) => Query;
  is: (col: string, v: unknown) => Query;
  order: (col: string, opts?: { ascending?: boolean }) => Query;
  limit: (n: number) => Query;
  maybeSingle: () => PromiseLike<Res>;
}
interface Loose {
  rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<Res>;
  from: (table: string) => {
    select: (cols: string) => Query;
    upsert: (row: Record<string, unknown>, opts?: { onConflict?: string }) => PromiseLike<Res>;
  };
}
const loose = () => createClient() as unknown as Loose;

async function tenantOrThrow(): Promise<string> {
  const t = await getCurrentTenantId();
  if (!t) throw new Error("no_tenant");
  return t;
}

/** Resultado de gift_card_lookup (sin el código). */
export interface GiftCardLookup {
  id: string;
  code_last4: string;
  amount: number;
  status: GiftCardStatus;
  expires_at: string | null;
  sold_at: string;
  redeemed_at: string | null;
  voided_at: string | null;
  sale_id: string | null;
}

/** Gift card de una venta, con el código: SÓLO para la tarjeta imprimible. */
export interface PrintableGiftCard {
  id: string;
  code: string;
  amount: number;
  status: string;
  expires_at: string | null;
  unit_index: number;
}

/** Fila del listado (Clientes → Gift cards): sin el código. */
export interface GiftCardRow {
  id: string;
  code_last4: string;
  amount: number;
  status: string;
  expires_at: string | null;
  created_at: string;
  redeemed_at: string | null;
  voided_at: string | null;
  void_reason: string | null;
  sale_id: string | null;
  redeemed_customer_id: string | null;
  sales: { number: number | null } | null;
  customers: { name: string | null } | null;
}

/** Producto gift card para el botón del POS. */
export interface GiftCardProduct {
  id: string;
  name: string;
  sku: string | null;
  price: number;
  unit: string | null;
  category_id: string | null;
  price_mode: "fixed" | "open" | null;
  open_price_min: number | null;
  open_price_max: number | null;
}

export const giftCardsApi = {
  /** Consulta por código (dueño, encargado o cajero; 20 por minuto). */
  lookup: async (code: string): Promise<GiftCardLookup | null> => {
    const norm = normalizeGiftCardCode(code);
    if (!norm) throw new Error("gift_card_invalid_code");
    const { data, error } = await loose().rpc("gift_card_lookup", { p_code: norm });
    if (error) throw error;
    const d = data as GiftCardLookup | null;
    return d ? { ...d, amount: Number(d.amount) || 0 } : null;
  },

  /** Gift cards emitidas por una venta, con su código (para imprimirlas). */
  forSale: async (saleId: string): Promise<PrintableGiftCard[]> => {
    const tenantId = await tenantOrThrow();
    const { data, error } = await loose()
      .from("store_credit_vouchers")
      .select("id, code, amount, status, expires_at, unit_index")
      .eq("tenant_id", tenantId)
      .eq("sale_id", saleId)
      .eq("origin", "gift_card")
      .order("created_at", { ascending: true });
    if (error) throw error;
    return ((data ?? []) as PrintableGiftCard[]).map((r) => ({ ...r, amount: Number(r.amount) || 0 }));
  },

  /** ¿Cuántas gift cards emitió la venta? (sin traer los códigos). */
  countForSale: async (saleId: string): Promise<number> => {
    const tenantId = await tenantOrThrow();
    const { data, error } = await loose()
      .from("store_credit_vouchers")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("sale_id", saleId)
      .eq("origin", "gift_card");
    if (error) throw error;
    return ((data ?? []) as unknown[]).length;
  },

  /** Listado de gift cards del negocio (más recientes primero). */
  list: async (limit = 500): Promise<GiftCardRow[]> => {
    const tenantId = await tenantOrThrow();
    const { data, error } = await loose()
      .from("store_credit_vouchers")
      .select(
        "id, code_last4, amount, status, expires_at, created_at, redeemed_at, voided_at, void_reason, sale_id, redeemed_customer_id, sales:sales!store_credit_vouchers_sale_id_fkey(number), customers:customers!store_credit_vouchers_redeemed_customer_id_fkey(name)",
      )
      .eq("tenant_id", tenantId)
      .eq("origin", "gift_card")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) throw error;
    return ((data ?? []) as GiftCardRow[]).map((r) => ({ ...r, amount: Number(r.amount) || 0 }));
  },

  /** Productos marcados como gift card (activos). */
  products: async (): Promise<GiftCardProduct[]> => {
    const tenantId = await tenantOrThrow();
    const { data, error } = await loose()
      .from("products")
      .select("id, name, sku, price, unit, category_id, price_mode, open_price_min, open_price_max")
      .eq("tenant_id", tenantId)
      .eq("is_gift_card", true)
      .eq("is_active", true)
      .is("deleted_at", null)
      .order("price", { ascending: true });
    if (error) throw error;
    return ((data ?? []) as GiftCardProduct[]).map((p) => ({
      ...p,
      price: Number(p.price) || 0,
      open_price_min: p.open_price_min == null ? null : Number(p.open_price_min),
      open_price_max: p.open_price_max == null ? null : Number(p.open_price_max),
    }));
  },

  /** Días de validez de una gift card nueva (null = sin vencimiento). */
  getValidityDays: async (): Promise<number | null> => {
    const tenantId = await tenantOrThrow();
    const { data, error } = await loose()
      .from("pos_settings")
      .select("gift_card_validity_days")
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (error) throw error;
    // Sin fila de pos_settings: 365 (lo mismo que hace la emisión).
    if (!data) return 365;
    const v = (data as { gift_card_validity_days: number | null }).gift_card_validity_days;
    return v == null ? null : Number(v);
  },

  saveValidityDays: async (days: number | null): Promise<void> => {
    const tenantId = await tenantOrThrow();
    const { error } = await loose()
      .from("pos_settings")
      .upsert({ tenant_id: tenantId, gift_card_validity_days: days }, { onConflict: "tenant_id" });
    if (error) throw error;
  },
};
