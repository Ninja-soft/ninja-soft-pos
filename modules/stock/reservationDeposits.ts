"use client";

// Seña de venta (PRD-14 · ADR-304). Lectura de reservation_deposits por tabla
// con RLS (negocio + sucursal); toda escritura por RPC SECURITY DEFINER
// (ADR-299): reservar con seña en una transacción, sumar una seña, devolverla
// o darla por perdida. La tabla y las RPC no están en los tipos generados: se
// castean.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import type { ReservationDeposit, ReservationDepositMethod } from "@/lib/stock/reservationDeposits";

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await createClient().rpc(fn as never, args as never);
  if (error) throw error;
  return data as T;
}

const SELECT =
  "id, reservation_id, method, reference, amount, applied_amount, refunded_amount, forfeited_amount, status, " +
  "sale_id, refund_reason, forfeit_reason, created_at";

export interface CreateWithDepositResult {
  reservation_id: string;
  number: number;
  /** Se muestra UNA vez (null en el reintento con la misma clave). */
  pickup_code: string | null;
  expires_at: string;
  deposit: { id: string; amount: number; method: ReservationDepositMethod; status: string };
  replayed: boolean;
}

export interface CreateWithDepositInput {
  storeId: string;
  items: { product_id: string; variant_id: string | null; qty: number }[];
  customerName: string;
  customerId: string | null;
  customerPhone: string;
  customerDoc: string;
  amount: number;
  method: ReservationDepositMethod;
  reference: string;
  expiresAt: string;
  notes: string;
  /** Clave de idempotencia: la misma en el reintento del mismo cobro. */
  clientRequestId: string;
}

export const reservationDepositsApi = {
  list: async (reservationIds: string[]): Promise<ReservationDeposit[]> => {
    if (reservationIds.length === 0) return [];
    const { data, error } = await createClient()
      .from("reservation_deposits" as never)
      .select(SELECT)
      .in("reservation_id", reservationIds)
      .order("created_at");
    if (error) throw error;
    return (data ?? []) as unknown as ReservationDeposit[];
  },

  createWithDeposit: (i: CreateWithDepositInput) =>
    rpc<CreateWithDepositResult>("stock_reservation_create_with_deposit", {
      p_store_id: i.storeId,
      p_items: i.items,
      p_customer_name: i.customerName.trim(),
      p_amount: i.amount,
      p_method: i.method,
      p_client_request_id: i.clientRequestId,
      p_customer_id: i.customerId,
      p_customer_phone: i.customerPhone.trim() || null,
      p_customer_doc: i.customerDoc.replace(/\D/g, "") || null,
      p_expires_at: i.expiresAt,
      p_notes: i.notes.trim() || null,
      p_reference: i.reference.trim() || null,
    }),

  add: (i: {
    reservationId: string;
    amount: number;
    method: ReservationDepositMethod;
    reference: string;
    clientRequestId: string;
  }) =>
    rpc<{ id: string; expires_at: string; replayed: boolean }>("reservation_deposit_create", {
      p_reservation_id: i.reservationId,
      p_amount: i.amount,
      p_method: i.method,
      p_client_request_id: i.clientRequestId,
      p_reference: i.reference.trim() || null,
    }),

  refund: (depositId: string, reason: string) =>
    rpc<{ deposit_id: string; refunded: number; status: string }>("reservation_deposit_refund", {
      p_deposit_id: depositId,
      p_reason: reason.trim(),
    }),

  forfeit: (depositId: string, reason: string) =>
    rpc<{ deposit_id: string; forfeited: number; status: string }>("reservation_deposit_forfeit", {
      p_deposit_id: depositId,
      p_reason: reason.trim(),
    }),
};

export const RESERVATION_DEPOSITS_KEY = ["reservation-deposits"] as const;

/** Señas de una o varias reservas (el POS pide una; Reservas, la lista). */
export function useReservationDeposits(reservationIds: (string | null | undefined)[], enabled = true) {
  const ids = [...new Set(reservationIds.filter((x): x is string => Boolean(x)))].sort();
  return useQuery({
    queryKey: [...RESERVATION_DEPOSITS_KEY, ids.join(",")],
    enabled: enabled && ids.length > 0,
    queryFn: () => reservationDepositsApi.list(ids),
    // El POS calcula el pago 'sena' con esto: se lee fresco al abrir.
    staleTime: 5_000,
  });
}

export function useReservationDepositMutations() {
  const qc = useQueryClient();
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: RESERVATION_DEPOSITS_KEY });
    qc.invalidateQueries({ queryKey: ["stock-reservations"] });
    qc.invalidateQueries({ queryKey: ["stock-reservation"] });
    qc.invalidateQueries({ queryKey: ["stock-reservation-availability"] });
    qc.invalidateQueries({ queryKey: ["commerce-cockpit"] });
  };
  const createWithDeposit = useMutation({ mutationFn: reservationDepositsApi.createWithDeposit, onSettled: invalidate });
  const add = useMutation({ mutationFn: reservationDepositsApi.add, onSettled: invalidate });
  const refund = useMutation({
    mutationFn: (i: { depositId: string; reason: string }) => reservationDepositsApi.refund(i.depositId, i.reason),
    onSettled: invalidate,
  });
  const forfeit = useMutation({
    mutationFn: (i: { depositId: string; reason: string }) => reservationDepositsApi.forfeit(i.depositId, i.reason),
    onSettled: invalidate,
  });
  return { createWithDeposit, add, refund, forfeit };
}
