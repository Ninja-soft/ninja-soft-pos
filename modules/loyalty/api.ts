"use client";

// Fidelización (PRD-06/07 · ADR-294/298): saldo de puntos, programa, canje a
// saldo a favor y libro del cliente. Las RPC no están en types/database.ts: se
// castean. La seguridad (negocio, rol, feature `fidelizacion`) la aplica el
// servidor; la UI sólo muestra.
import { createClient } from "@/lib/supabase/client";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";
import type { LedgerKind, LoyaltyProgramDraft, LoyaltyRounding, LoyaltyTier } from "@/lib/loyalty/points";

type RpcRes = { data: unknown; error: { message: string } | null };
type Loose = {
  rpc: (fn: string, args?: Record<string, unknown>) => Promise<RpcRes>;
  from: (t: string) => {
    select: (cols: string) => {
      eq: (c: string, v: string) => {
        eq: (c: string, v: string) => {
          order: (c: string, o: { ascending: boolean }) => {
            limit: (n: number) => Promise<{ data: unknown; error: { message: string } | null }>;
          };
        };
        is: (c: string, v: null) => {
          maybeSingle: () => Promise<{ data: unknown; error: { message: string } | null }>;
        };
      };
    };
  };
};
const loose = () => createClient() as unknown as Loose;

export interface PointsBalance {
  customer_id: string;
  balance: number;
  available: number;
  earned: number;
  redeemed: number;
  expired: number;
  reversed: number;
  adjusted: number;
  tier_points: number;
  tier: LoyaltyTier | null;
  next_tier: LoyaltyTier | null;
  enabled: boolean;
  program: {
    is_active: boolean;
    amount_per_point: number;
    points_per_step: number;
    point_value: number;
    expiry_days: number | null;
    min_redeem_points: number;
  } | null;
}

export interface LoyaltyProgram extends LoyaltyProgramDraft {
  id: string;
  tenant_id: string;
  updated_at: string;
}

export interface RedeemResult {
  id: string;
  points: number;
  amount: number;
  balance: number;
  store_credit: number;
  store_credit_movement_id: string | null;
  replayed: boolean;
}

export interface LedgerEntry {
  id: string;
  kind: LedgerKind;
  points: number;
  amount: number | null;
  reason: string | null;
  sale_id: string | null;
  expires_at: string | null;
  created_at: string;
}

const n = (v: unknown, d = 0) => (v == null || v === "" || Number.isNaN(Number(v)) ? d : Number(v));

export function normalizeBalance(raw: Partial<PointsBalance> | null | undefined): PointsBalance {
  const r = raw ?? {};
  const p = r.program ?? null;
  return {
    customer_id: String(r.customer_id ?? ""),
    balance: n(r.balance),
    available: n(r.available, n(r.balance)),
    earned: n(r.earned),
    redeemed: n(r.redeemed),
    expired: n(r.expired),
    reversed: n(r.reversed),
    adjusted: n(r.adjusted),
    tier_points: n(r.tier_points, n(r.earned) - n(r.reversed)),
    tier: r.tier ? { name: String(r.tier.name), min_points: n(r.tier.min_points) } : null,
    next_tier: r.next_tier ? { name: String(r.next_tier.name), min_points: n(r.next_tier.min_points) } : null,
    enabled: Boolean(r.enabled),
    program: p
      ? {
          is_active: Boolean(p.is_active),
          amount_per_point: n(p.amount_per_point, 100),
          points_per_step: n(p.points_per_step, 1),
          point_value: n(p.point_value, 1),
          expiry_days: p.expiry_days == null ? null : n(p.expiry_days),
          min_redeem_points: n(p.min_redeem_points, 1),
        }
      : null,
  };
}

export function normalizeProgram(raw: Record<string, unknown> | null): LoyaltyProgram | null {
  if (!raw) return null;
  return {
    id: String(raw.id),
    tenant_id: String(raw.tenant_id),
    updated_at: String(raw.updated_at ?? ""),
    is_active: Boolean(raw.is_active),
    amount_per_point: n(raw.amount_per_point, 100),
    points_per_step: n(raw.points_per_step, 1),
    rounding: (raw.rounding as LoyaltyRounding) ?? "floor",
    expiry_days: raw.expiry_days == null ? null : n(raw.expiry_days),
    point_value: n(raw.point_value, 1),
    min_redeem_points: n(raw.min_redeem_points, 1),
    tiers: Array.isArray(raw.tiers)
      ? (raw.tiers as LoyaltyTier[]).map((t) => ({ name: String(t.name), min_points: n(t.min_points) }))
      : [],
  };
}

export const loyaltyApi = {
  balance: async (customerId: string): Promise<PointsBalance> => {
    const { data, error } = await loose().rpc("customer_points_balance", { p_customer: customerId });
    if (error) throw new Error(error.message);
    return normalizeBalance(data as Partial<PointsBalance>);
  },

  program: async (): Promise<LoyaltyProgram | null> => {
    const tenantId = await getCurrentTenantId();
    if (!tenantId) return null;
    const { data, error } = await loose()
      .from("loyalty_programs")
      .select("id, tenant_id, updated_at, is_active, amount_per_point, points_per_step, rounding, expiry_days, point_value, min_redeem_points, tiers")
      .eq("tenant_id", tenantId)
      .is("deleted_at", null)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return normalizeProgram(data as Record<string, unknown> | null);
  },

  saveProgram: async (draft: LoyaltyProgramDraft): Promise<LoyaltyProgram> => {
    const { data, error } = await loose().rpc("loyalty_program_save", {
      p_program: {
        ...draft,
        tiers: [...draft.tiers]
          .map((t) => ({ name: t.name.trim(), min_points: t.min_points }))
          .sort((a, b) => a.min_points - b.min_points),
      },
    });
    if (error) throw new Error(error.message);
    return normalizeProgram(data as Record<string, unknown>)!;
  },

  redeem: async (customerId: string, points: number, clientRequestId: string): Promise<RedeemResult> => {
    const { data, error } = await loose().rpc("loyalty_redeem", {
      p_customer: customerId,
      p_points: points,
      p_client_request_id: clientRequestId,
    });
    if (error) throw new Error(error.message);
    const r = data as Record<string, unknown>;
    return {
      id: String(r.id),
      points: n(r.points),
      amount: n(r.amount),
      balance: n(r.balance),
      store_credit: n(r.store_credit),
      store_credit_movement_id: (r.store_credit_movement_id as string | null) ?? null,
      replayed: Boolean(r.replayed),
    };
  },

  ledger: async (customerId: string, limit = 50): Promise<LedgerEntry[]> => {
    const tenantId = await getCurrentTenantId();
    if (!tenantId) return [];
    const { data, error } = await loose()
      .from("customer_points_ledger")
      .select("id, kind, points, amount, reason, sale_id, expires_at, created_at")
      .eq("tenant_id", tenantId)
      .eq("customer_id", customerId)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) throw new Error(error.message);
    return ((data ?? []) as LedgerEntry[]).map((r) => ({
      ...r,
      points: n(r.points),
      amount: r.amount == null ? null : n(r.amount),
    }));
  },
};
