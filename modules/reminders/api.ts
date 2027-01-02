"use client";

// Recordatorios automáticos (PRD-26 motor / PRD-27 pantalla · ADR-337/338).
// Estado y configuración por RPC (reminder_settings_status,
// reminder_settings_save), bitácora por RLS (reminder_log, exige
// customers.view) y baja del cliente con customer_set_reminders_opt_out
// (customers.edit, auditada). Las RPC y tablas no están en types/database.ts:
// se castean. La seguridad la aplica el servidor; la UI sólo muestra.
import { createClient } from "@/lib/supabase/client";
import {
  DEFAULT_SETTINGS,
  DEFAULT_TEMPLATES,
  REMINDER_KINDS,
  type ReminderBrand,
  type ReminderKind,
  type ReminderSettings,
  type ReminderStatus,
  type ReminderTemplate,
  type ReminderTemplates,
} from "@/lib/reminders/templates";

type Err = { message: string } | null;
type Res<T = unknown> = { data: T; error: Err; count?: number | null };
type Query = PromiseLike<Res> & {
  eq: (c: string, v: unknown) => Query;
  in: (c: string, v: unknown[]) => Query;
  order: (c: string, o: { ascending: boolean }) => Query;
  range: (a: number, b: number) => Query;
  limit: (n: number) => Query;
  maybeSingle: () => PromiseLike<Res>;
};
type Loose = {
  rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<Res>;
  from: (t: string) => { select: (cols: string, o?: { count?: "exact" }) => Query };
};
const loose = () => createClient() as unknown as Loose;

export interface ReminderStatusInfo {
  feature: boolean;
  flag: boolean;
  emailConfigured: boolean;
  canEdit: boolean;
  settings: ReminderSettings | null;
  defaults: Record<ReminderKind, ReminderTemplate>;
  brand: ReminderBrand;
}

const num = (v: unknown, d: number) => (v == null || v === "" || Number.isNaN(Number(v)) ? d : Number(v));

function normalizeTemplates(raw: unknown): ReminderTemplates {
  const out: ReminderTemplates = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of REMINDER_KINDS) {
    const t = (raw as Record<string, unknown>)[k] as Record<string, unknown> | undefined;
    if (t && typeof t.subject === "string" && typeof t.body === "string") out[k] = { subject: t.subject, body: t.body };
  }
  return out;
}

export function normalizeSettings(raw: Record<string, unknown> | null | undefined): ReminderSettings | null {
  if (!raw || typeof raw !== "object") return null;
  const d = DEFAULT_SETTINGS;
  return {
    enabled: raw.enabled === true,
    appointments_enabled: raw.appointments_enabled !== false,
    appointment_hours_before: num(raw.appointment_hours_before, d.appointment_hours_before),
    birthdays_enabled: raw.birthdays_enabled !== false,
    send_hour: num(raw.send_hour, d.send_hour),
    winback_enabled: raw.winback_enabled === true,
    winback_days: num(raw.winback_days, d.winback_days),
    daily_cap: num(raw.daily_cap, d.daily_cap),
    templates: normalizeTemplates(raw.templates),
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : null,
  };
}

export function normalizeStatus(raw: unknown): ReminderStatusInfo {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const defs = normalizeTemplates(r.defaults);
  const b = (r.brand && typeof r.brand === "object" ? r.brand : {}) as Record<string, unknown>;
  return {
    feature: r.feature === true,
    flag: r.flag === true,
    emailConfigured: r.email_configured === true,
    canEdit: r.can_edit === true,
    settings: normalizeSettings(r.settings as Record<string, unknown> | null),
    defaults: { ...DEFAULT_TEMPLATES, ...defs },
    brand: {
      name: typeof b.name === "string" ? b.name : "",
      accent: typeof b.accent === "string" ? b.accent : null,
      logo_url: typeof b.logo_url === "string" ? b.logo_url : null,
    },
  };
}

export interface ReminderLogRow {
  id: string;
  customer_id: string;
  customer_name: string | null;
  kind: ReminderKind;
  status: ReminderStatus;
  recipient: string;
  skip_reason: string | null;
  error: string | null;
  created_at: string;
  sent_at: string | null;
}

export interface ReminderLogFilters {
  status?: ReminderStatus | null;
  kind?: ReminderKind | null;
  customerId?: string | null;
  page?: number;
  pageSize?: number;
}

function normalizeLogRow(r: Record<string, unknown>): ReminderLogRow {
  const c = r.customers as { name?: unknown } | { name?: unknown }[] | null | undefined;
  const cust = Array.isArray(c) ? c[0] : c;
  return {
    id: String(r.id),
    customer_id: String(r.customer_id),
    customer_name: cust && typeof cust.name === "string" ? cust.name : null,
    kind: r.kind as ReminderKind,
    status: r.status as ReminderStatus,
    recipient: String(r.recipient ?? ""),
    skip_reason: (r.skip_reason as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    created_at: String(r.created_at),
    sent_at: (r.sent_at as string | null) ?? null,
  };
}

export const remindersApi = {
  status: async (): Promise<ReminderStatusInfo> => {
    const { data, error } = await loose().rpc("reminder_settings_status");
    if (error) throw new Error(error.message);
    return normalizeStatus(data);
  },

  save: async (p: Partial<Omit<ReminderSettings, "templates">> & { templates?: Record<string, ReminderTemplate | null> }) => {
    const { data, error } = await loose().rpc("reminder_settings_save", { p });
    if (error) throw new Error(error.message);
    return normalizeSettings(data as Record<string, unknown>);
  },

  // Bitácora: RLS limita al negocio actual y a quien tiene customers.view.
  log: async (tenantId: string, f: ReminderLogFilters = {}): Promise<{ rows: ReminderLogRow[]; total: number }> => {
    const size = f.pageSize ?? 25;
    const page = Math.max(1, f.page ?? 1);
    let q = loose()
      .from("reminder_log")
      .select("id, customer_id, kind, status, recipient, skip_reason, error, created_at, sent_at, customers(name)", {
        count: "exact",
      })
      .eq("tenant_id", tenantId);
    if (f.status) q = q.eq("status", f.status);
    if (f.kind) q = q.eq("kind", f.kind);
    if (f.customerId) q = q.eq("customer_id", f.customerId);
    const { data, error, count } = await q.order("created_at", { ascending: false }).range((page - 1) * size, page * size - 1);
    if (error) throw new Error(error.message);
    return { rows: ((data as Record<string, unknown>[] | null) ?? []).map(normalizeLogRow), total: count ?? 0 };
  },

  customerOptOut: async (tenantId: string, customerId: string): Promise<{ optOut: boolean; at: string | null }> => {
    const { data, error } = await loose()
      .from("customers")
      .select("reminders_opt_out, reminders_opt_out_at")
      .eq("tenant_id", tenantId)
      .eq("id", customerId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    const r = (data ?? {}) as { reminders_opt_out?: boolean; reminders_opt_out_at?: string | null };
    return { optOut: r.reminders_opt_out === true, at: r.reminders_opt_out_at ?? null };
  },

  setOptOut: async (customerId: string, optOut: boolean): Promise<{ optOut: boolean; at: string | null }> => {
    const { data, error } = await loose().rpc("customer_set_reminders_opt_out", {
      p_customer_id: customerId,
      p_opt_out: optOut,
    });
    if (error) throw new Error(error.message);
    const r = (data ?? {}) as { reminders_opt_out?: boolean; reminders_opt_out_at?: string | null };
    return { optOut: r.reminders_opt_out === true, at: r.reminders_opt_out_at ?? null };
  },
};
