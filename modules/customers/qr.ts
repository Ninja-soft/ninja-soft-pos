"use client";

// Credencial QR del cliente (HW-07 · ADR-327). El QR lleva un token aleatorio
// de customer_qr_credentials, no el id del cliente. Todo pasa por RPC
// SECURITY DEFINER (negocio activo + rol); la tabla no tiene acceso directo.
// Las RPC no están en types/database.ts: se castean.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";

type Loose = {
  rpc: (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
};
const loose = () => createClient() as unknown as Loose;

export interface CustomerQrCredential {
  token: string;
  created_at: string;
  rotated_at: string | null;
}

async function issue(customerId: string, rotate: boolean): Promise<CustomerQrCredential> {
  const { data, error } = await loose().rpc("customer_qr_issue", { p_customer_id: customerId, p_rotate: rotate });
  if (error) throw new Error(error.message);
  return data as CustomerQrCredential;
}

/**
 * Token escaneado → cliente del negocio activo. null si no existe, fue
 * revocado o rotado, o es de otro negocio (el servidor no distingue).
 */
export async function resolveCustomerQr(token: string): Promise<{ id: string; name: string } | null> {
  const { data, error } = await loose().rpc("customer_qr_resolve", { p_token: token });
  if (error) throw new Error(error.message);
  const row = data as { id?: unknown; name?: unknown } | null;
  if (!row || typeof row.id !== "string") return null;
  return { id: row.id, name: typeof row.name === "string" ? row.name : "" };
}

/**
 * Credencial vigente del cliente (la crea la primera vez que se abre). Tras
 * revocar, quien la usa cierra la tarjeta: abrirla de nuevo emite otra.
 */
export function useCustomerQr(customerId: string | null, enabled: boolean) {
  const qc = useQueryClient();
  const key = ["customers", "qr", customerId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => issue(customerId!, false),
    enabled: enabled && Boolean(customerId),
    // Sin caché entre aperturas: al cerrar la tarjeta (o revocar) se descarta.
    gcTime: 0,
    retry: false,
  });
  const rotate = useMutation({
    mutationFn: () => issue(customerId!, true),
    onSuccess: (cred) => qc.setQueryData(key, cred),
  });
  const revoke = useMutation({
    mutationFn: async () => {
      const { error } = await loose().rpc("customer_qr_revoke", { p_customer_id: customerId });
      if (error) throw new Error(error.message);
    },
  });
  return { query, rotate, revoke };
}
