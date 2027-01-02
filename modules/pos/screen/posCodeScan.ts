// Escaneo del QR interno de cobro en el POS (HW-06 · ADR-315). El lector (o la
// Caja rápida) entrega el texto; si es `NSP1:pc:<uuid>` abre ese cobro en
// espera y si es `NSP1:ps:<uuid>` retoma esa venta pausada. La búsqueda va
// siempre con la RLS del negocio activo y el `tenant_id` explícito (las
// funciones `get*` que recibe): un QR de otro negocio no se encuentra.
//
// HW-07 (ADR-327): `NSP1:cu:<token>` es la credencial QR de un cliente. Se
// resuelve con la RPC customer_qr_resolve (negocio activo, miembro) y asocia
// el cliente al carrito, igual que elegirlo en el buscador. Token inexistente,
// revocado o de otro negocio: el mismo "Cliente no encontrado", sin datos.

import { looksLikePosCode, parsePosCode } from "@/lib/barcode/posCodes";
import type { PendingCharge } from "@/modules/pending-charges/logic";
import type { PausedSale } from "@/modules/paused-sales/logic";

export interface PosCodeScanDeps {
  /** Sucursal del POS (null = todavía sin caja elegida). */
  storeId: string | null;
  offline: boolean;
  /** Pausadas ya cargadas en el POS (incluye las guardadas en este equipo). */
  pausedList: PausedSale[];
  getPendingCharge: (id: string) => Promise<PendingCharge | null>;
  getPausedSale: (id: string) => Promise<PausedSale | null>;
  openPendingCharge: (id: string) => void;
  resumePaused: (sale: PausedSale) => void;
  notify: (title: string, variant: "error" | "info") => void;
  /** HW-07: token de la credencial → cliente del negocio activo (o null). */
  resolveCustomerQr?: (token: string) => Promise<{ id: string; name: string } | null>;
  /** HW-07: asocia el cliente al carrito (misma acción que elegirlo). */
  attachCustomer?: (customer: { id: string; name: string }) => void;
}

export const POS_CODE_COPY = {
  invalid: "Ese QR no es un comprobante de cobro válido",
  offline: "Sin conexión no se puede abrir un cobro escaneado",
  chargeMissing: "Ese cobro en espera no existe o no es de este negocio",
  chargeOtherStore: "Ese cobro en espera es de otra sucursal",
  pausedMissing: "Esa venta pausada ya se cobró, se descartó o no es de este negocio",
  pausedOtherStore: "Esa venta está pausada en otra sucursal",
  failed: "No se pudo abrir el comprobante escaneado",
  customerMissing: "Cliente no encontrado",
  customerOffline: "Sin conexión no se puede leer la credencial del cliente",
  customerAttached: "Cliente asociado a la venta",
  customerFailed: "No se pudo leer la credencial del cliente",
} as const;

/**
 * Intenta resolver un código escaneado como QR interno. Devuelve true si el
 * código era (o parecía) un QR interno y ya se manejó; false si hay que
 * seguir con la búsqueda de producto de siempre.
 */
export async function handlePosCodeScan(code: string, deps: PosCodeScanDeps): Promise<boolean> {
  const parsed = parsePosCode(code);
  if (!parsed) {
    if (looksLikePosCode(code)) {
      deps.notify(POS_CODE_COPY.invalid, "error");
      return true;
    }
    return false;
  }
  try {
    if (parsed.kind === "customer") {
      if (deps.offline) {
        deps.notify(POS_CODE_COPY.customerOffline, "error");
        return true;
      }
      const found = deps.resolveCustomerQr ? await deps.resolveCustomerQr(parsed.id) : null;
      if (!found || !deps.attachCustomer) {
        deps.notify(POS_CODE_COPY.customerMissing, "error");
        return true;
      }
      deps.attachCustomer(found);
      deps.notify(`${POS_CODE_COPY.customerAttached}: ${found.name}`, "info");
      return true;
    }
    if (parsed.kind === "paused_sale") {
      // Primero lo que ya está en el POS (también las pausadas sin conexión).
      const local = deps.pausedList.find((s) => s.id === parsed.id) ?? null;
      if (!local && deps.offline) {
        deps.notify(POS_CODE_COPY.offline, "error");
        return true;
      }
      const sale = local ?? (await deps.getPausedSale(parsed.id));
      if (!sale) {
        deps.notify(POS_CODE_COPY.pausedMissing, "error");
        return true;
      }
      if (deps.storeId && sale.store_id && sale.store_id !== deps.storeId) {
        deps.notify(POS_CODE_COPY.pausedOtherStore, "error");
        return true;
      }
      deps.resumePaused(sale);
      return true;
    }
    if (deps.offline) {
      deps.notify(POS_CODE_COPY.offline, "error");
      return true;
    }
    const charge = await deps.getPendingCharge(parsed.id);
    if (!charge) {
      deps.notify(POS_CODE_COPY.chargeMissing, "error");
      return true;
    }
    if (deps.storeId && charge.store_id && charge.store_id !== deps.storeId) {
      deps.notify(POS_CODE_COPY.chargeOtherStore, "error");
      return true;
    }
    deps.openPendingCharge(charge.id);
    return true;
  } catch {
    deps.notify(parsed.kind === "customer" ? POS_CODE_COPY.customerFailed : POS_CODE_COPY.failed, "error");
    return true;
  }
}
