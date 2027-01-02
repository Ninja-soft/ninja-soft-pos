"use client";

// Paquetes / packs de sesiones (F12 · H41).
//
// - Definición del pack = tabla service_packs (nombre, servicio cubierto, nº de
//   sesiones, precio, vigencia). La gestiona el dueño en Configuración → Paquetes.
// - Saldo del cliente = tabla customer_pack_credits (sesiones otorgadas/usadas +
//   vencimiento). Se acredita al vender el pack (create_sale, extra kind='pack')
//   y se descuenta al consumir una sesión (extra kind='pack_session').
//
// types/database.ts NO se regenera en este PR: las tablas service_packs /
// customer_pack_credits y la RPC customer_pack_credits() aún no están tipadas.
// Tipamos explícito acá y casteamos el nombre de tabla / payload (mismo enfoque
// que modules/agenda/api.ts y modules/sales/api.ts). La DB + RLS validan.

import { createClient } from "@/lib/supabase/client";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";

// ── Tipos ─────────────────────────────────────────────────────────────────────

export interface ServicePack {
  id: string;
  name: string;
  // Servicio/producto que el pack cubre. null = pack genérico (cualquier línea).
  product_id: string | null;
  sessions: number;
  price: number;
  // Vigencia en días desde la compra. null = sin vencimiento.
  validity_days: number | null;
  is_active: boolean;
  sort: number;
  notes: string | null;
  // PRD-29 (ADR-339): membresía = pack con período. null = pack clásico.
  period?: MembershipPeriod | null;
  // Sesiones por período; null = ilimitadas (sólo con period).
  sessions_per_period?: number | null;
  // false = no se vuelve a vender mientras la membresía está vigente.
  renewable?: boolean;
}

export type MembershipPeriod = "month" | "week";
export type MembershipStatus = "active" | "paused" | "expired" | "cancelled";

export interface ServicePackInput {
  name: string;
  product_id: string | null;
  sessions: number;
  price: number;
  validity_days: number | null;
  is_active: boolean;
  notes: string | null;
  // PRD-30: membresía (null en un pack clásico). El trigger
  // service_packs_membership_gate exige la feature membresias.
  period?: MembershipPeriod | null;
  sessions_per_period?: number | null;
  renewable?: boolean;
}

// Saldo de pack de un cliente (lo devuelve la RPC customer_pack_credits).
export interface CustomerPackCredit {
  id: string;
  pack_id: string | null;
  pack_name: string;
  product_id: string | null;
  sessions_total: number;
  sessions_used: number;
  sessions_left: number;
  expires_at: string | null; // ISO
  expired: boolean;
  sale_id: string | null;
  created_at: string;
  // PRD-29: datos de la membresía (null / false en un pack clásico).
  membership_id?: string | null;
  membership_status?: MembershipStatus | null;
  unlimited?: boolean;
  valid_from?: string | null; // ISO; inicio del período
  not_started?: boolean; // renovación anticipada: el período todavía no empezó
}

// Membresía del cliente (tabla customer_memberships, sólo lectura por RLS).
export interface CustomerMembership {
  id: string;
  customer_id: string;
  pack_id: string | null;
  pack_name: string;
  period: MembershipPeriod;
  status: MembershipStatus;
  timezone: string;
  anchor_date: string; // YYYY-MM-DD local
  periods_count: number;
  pause_days: number;
  started_at: string;
  current_period_end: string; // ISO, pagado hasta (exclusivo)
  paused_at: string | null;
  expired_at: string | null;
  cancelled_at: string | null;
  status_reason: string | null;
}

export type MembershipAction = "pause" | "resume" | "cancel";

// PRD-30: fila del listado "por vencer" de Clientes.
export interface DueMembership {
  id: string;
  customer_id: string;
  pack_id: string | null;
  pack_name: string;
  period: MembershipPeriod;
  status: MembershipStatus;
  timezone: string;
  current_period_end: string;
  periods_count: number;
  customer: { id: string; name: string; phone: string | null } | null;
}

// ── Definición de packs ───────────────────────────────────────────────────────

const PACK_COLUMNS =
  "id, name, product_id, sessions, price, validity_days, is_active, sort, notes, period, sessions_per_period, renewable";

export const servicePacksApi = {
  list: async (activeOnly = false): Promise<ServicePack[]> => {
    const supabase = createClient();
    let q = supabase
      .from("service_packs" as never)
      .select(PACK_COLUMNS)
      .is("deleted_at", null)
      .order("sort")
      .order("name");
    if (activeOnly) q = (q as unknown as { eq: (c: string, v: unknown) => typeof q }).eq("is_active", true);
    const { data, error } = await q;
    if (error) throw error;
    return (data ?? []) as unknown as ServicePack[];
  },

  create: async (input: ServicePackInput): Promise<ServicePack> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("service_packs" as never)
      .insert({
        name: input.name,
        product_id: input.product_id,
        sessions: input.sessions,
        price: input.price,
        validity_days: input.validity_days,
        is_active: input.is_active,
        notes: input.notes,
        period: input.period ?? null,
        sessions_per_period: input.period ? (input.sessions_per_period ?? null) : null,
        renewable: input.renewable ?? true,
      } as never)
      .select(PACK_COLUMNS)
      .single();
    if (error) throw error;
    return data as unknown as ServicePack;
  },

  update: async (id: string, input: Partial<ServicePackInput>): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase
      .from("service_packs" as never)
      .update(input as never)
      .eq("id", id);
    if (error) throw error;
  },

  // Baja lógica (deleted_at). Los saldos ya acreditados sobreviven (snapshot).
  softDelete: async (id: string): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase
      .from("service_packs" as never)
      .update({ deleted_at: new Date().toISOString(), is_active: false } as never)
      .eq("id", id);
    if (error) throw error;
  },
};

// ── Saldo de sesiones del cliente ──────────────────────────────────────────────

export const customerPackCreditsApi = {
  // Saldos de packs de un cliente. onlyAvailable=true → sólo con saldo y no
  // vencidos (para ofrecer "usar sesión" en el POS). false → todos (historial).
  list: async (
    customerId: string,
    onlyAvailable = false,
  ): Promise<CustomerPackCredit[]> => {
    const supabase = createClient();
    const { data, error } = await supabase.rpc("customer_pack_credits" as never, {
      p_customer_id: customerId,
      p_only_available: onlyAvailable,
    } as never);
    if (error) throw error;
    return (data ?? []) as unknown as CustomerPackCredit[];
  },
};

// ── Membresías (PRD-29 · ADR-339) ─────────────────────────────────────────────
// Se crean y renuevan vendiendo el pack con período (create_sale, extra
// kind=pack); la UI es PRD-30 (chip y "Renovar" en el POS, ficha del cliente,
// por vencer en Clientes). Pausar / reanudar / cancelar: RPC
// membership_set_status (customers.edit + feature membresias, auditada).

export const membershipsApi = {
  listByCustomer: async (customerId: string): Promise<CustomerMembership[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("customer_memberships" as never)
      .select(
        "id, customer_id, pack_id, pack_name, period, status, timezone, anchor_date, periods_count, pause_days, started_at, current_period_end, paused_at, expired_at, cancelled_at, status_reason",
      )
      .eq("customer_id", customerId)
      .is("deleted_at", null)
      .order("started_at", { ascending: false });
    if (error) throw error;
    return (data ?? []) as unknown as CustomerMembership[];
  },

  // PRD-30: membresías activas que vencen en los próximos `days` días (también
  // las ya terminadas que el cron todavía no pasó a vencidas). RLS:
  // customers.view del negocio actual; el embed de customers respeta su RLS.
  listDue: async (days: number, limit = 200): Promise<DueMembership[]> => {
    const supabase = createClient();
    // Lista del panel: también por el negocio actual (el staff interno con
    // internal_scope() no mezcla negocios; CLAUDE.md §3.1).
    const tenantId = await getCurrentTenantId();
    if (!tenantId) return [];
    const until = new Date(Date.now() + days * 86_400_000).toISOString();
    const { data, error } = await supabase
      .from("customer_memberships" as never)
      .select(
        "id, customer_id, pack_id, pack_name, period, status, timezone, current_period_end, periods_count, customer:customers(id, name, phone)",
      )
      .eq("tenant_id", tenantId)
      .eq("status", "active")
      .is("deleted_at", null)
      .lt("current_period_end", until)
      .order("current_period_end", { ascending: true })
      .limit(limit);
    if (error) throw error;
    return (data ?? []) as unknown as DueMembership[];
  },

  setStatus: async (
    membershipId: string,
    action: MembershipAction,
    reason?: string,
  ): Promise<{ changed: boolean; shifted_days?: number; membership: CustomerMembership }> => {
    const supabase = createClient();
    const { data, error } = await supabase.rpc("membership_set_status" as never, {
      p_membership_id: membershipId,
      p_action: action,
      p_reason: reason ?? null,
    } as never);
    if (error) throw error;
    return data as unknown as { changed: boolean; shifted_days?: number; membership: CustomerMembership };
  },
};
