// PAY-19 · Respuestas sintéticas de GET /orders de Ualá Bis (listado paginado
// por last_search_key). Forma según developers.ualabis.com.ar/v2/orders/find
// (ver docs/44-uala-bis.md §2): { orders, last_search_key, has_more_items }.
// Datos inventados, sin datos personales ni PAN (sólo enmascarado).
import { ualaApprovedOrder } from "./processorPayments";

const order = (uuid: string, ref: string, over: Record<string, unknown> = {}) => ({
  ...ualaApprovedOrder,
  uuid,
  external_reference: ref,
  ...over,
});

export const UALA_ORDER_A = "0a1b2c3d-0000-4000-8000-00000000000a";
export const UALA_ORDER_B = "0a1b2c3d-0000-4000-8000-00000000000b";
export const UALA_ORDER_REFUNDED = "0a1b2c3d-0000-4000-8000-00000000000c";
export const UALA_ORDER_PENDING = "0a1b2c3d-0000-4000-8000-00000000000d";
export const UALA_ORDER_PROCESSED = "0a1b2c3d-0000-4000-8000-00000000000e";

export const INTENT_A = "1a1b2c3d-0000-4000-8000-00000000000a";
export const INTENT_B = "1a1b2c3d-0000-4000-8000-00000000000b";

/** Página 1: dos órdenes (una APPROVED, una PENDING) y hay más. */
export const ualaOrdersPage1 = {
  last_search_key: "c2VhcmNoLWtleS0x",
  has_more_items: true,
  orders: [
    order(UALA_ORDER_A, INTENT_A),
    order(UALA_ORDER_PENDING, "1a1b2c3d-0000-4000-8000-00000000000d", {
      status: "PENDING",
      commissions: [],
      taxes: [],
      changelog: [],
    }),
  ],
};

/** Página 2 (última): una APPROVED, una REFUNDED y una PROCESSED. */
export const ualaOrdersPage2 = {
  last_search_key: "c2VhcmNoLWtleS0y",
  has_more_items: false,
  orders: [
    order(UALA_ORDER_B, INTENT_B, {
      amount: "2000",
      commissions: [{ amount: "98", percentage: "4.9", type: "transaction" }],
      taxes: [{ percentage: "21", held_tax: "20.58", type: "IVA" }],
    }),
    order(UALA_ORDER_REFUNDED, "1a1b2c3d-0000-4000-8000-00000000000c", {
      status: "REFUNDED",
      commissions: [],
      taxes: [],
      changelog: [
        { old_status: "PENDING", new_status: "APPROVED", updated_date: "2026-12-29T10:02:00Z" },
        { old_status: "APPROVED", new_status: "REFUNDED", updated_date: "2026-12-30T09:00:00Z" },
      ],
    }),
    order(UALA_ORDER_PROCESSED, "1a1b2c3d-0000-4000-8000-00000000000e", {
      status: "PROCESSED",
      commissions: [],
      taxes: [],
      changelog: [],
    }),
  ],
};

/** Sin órdenes en el período. */
export const ualaOrdersEmpty = { orders: [] };
