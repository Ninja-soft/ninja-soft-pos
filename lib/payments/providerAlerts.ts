// PAY-17 (ADR-293): alarma de proveedor de cobro caído.
//
// Espejo de payment_provider_alert_rules() y de la regla de
// payment_provider_alerts_collect() (migración
// 20270211160000_pay17_alarma_proveedor). La paridad de umbrales la prueba
// tests/unit/providerAlerts.test.ts; el comportamiento en la base,
// tests/integration/pay17-alarma-proveedor.test.ts. Puro, sin Supabase.

export const PROVIDER_ALERT_RULES = {
  /** Ventana de conteo y de "sin errores" para resolver por silencio. */
  windowMinutes: 30,
  /** Errores de webhook del mismo negocio y proveedor que abren la alarma. */
  webhookErrors: 5,
  /** Intentos de tarjeta con outcome 'gateway' (provider_down) que la abren. */
  gatewayFailures: 3,
  /** Minutos sin errores que pide la resolución por recuperación. */
  recoveredQuietMinutes: 10,
  /** Negocios con alarma abierta del mismo proveedor para el incidente global. */
  globalMinTenants: 2,
  /** Desde cuántos negocios el incidente global es critical. */
  globalCriticalTenants: 5,
  /** Rechazos de firma / secreto: es quien llama, no el proveedor (ADR-278). */
  ignoredHttpStatus: [401, 403] as readonly number[],
  /** Webhooks que no son cobros del negocio. */
  excludedProviders: ["mercadopago_billing"] as readonly string[],
  /** Vigencia máxima del aviso en la campana (vence antes si se resuelve). */
  notificationHours: 48,
} as const;

export type ProviderAlertReason = "webhook_errors" | "gateway_failures";
export type ProviderAlertResolution = "recovered" | "quiet";

/** Clave del medio: los dos webhooks de Mercado Pago son el mismo medio. */
export function providerAlertKey(provider: string): string {
  return provider === "mercadopago_orders" ? "mercadopago" : provider;
}

/** ¿Un evento de webhook cuenta como señal de proveedor caído? */
export function isWebhookSignal(e: {
  status: string;
  tenantId: string | null;
  provider: string;
  httpStatus: number | null;
}): boolean {
  if (e.status !== "error" || !e.tenantId) return false;
  if (PROVIDER_ALERT_RULES.excludedProviders.includes(e.provider)) return false;
  return e.httpStatus == null || !PROVIDER_ALERT_RULES.ignoredHttpStatus.includes(e.httpStatus);
}

/** Motivo por el que se abre la alarma, o null si no llega al umbral. */
export function alertReason(c: { webhookErrors: number; gatewayFailures: number }): ProviderAlertReason | null {
  if (c.webhookErrors >= PROVIDER_ALERT_RULES.webhookErrors) return "webhook_errors";
  if (c.gatewayFailures >= PROVIDER_ALERT_RULES.gatewayFailures) return "gateway_failures";
  return null;
}

/**
 * Resolución de una alarma abierta: 30 min sin errores ('quiet') o un éxito
 * después del último error con 10 min sin errores ('recovered').
 */
export function alertResolution(a: {
  lastSeen: Date;
  now: Date;
  successAfterLastError: boolean;
}): ProviderAlertResolution | null {
  const minutes = (a.now.getTime() - a.lastSeen.getTime()) / 60_000;
  if (minutes > PROVIDER_ALERT_RULES.windowMinutes) return "quiet";
  if (minutes > PROVIDER_ALERT_RULES.recoveredQuietMinutes && a.successAfterLastError) return "recovered";
  return null;
}

/** Severidad del incidente global por cantidad de negocios con alarma abierta. */
export function globalIncidentSeverity(tenants: number): "high" | "critical" | null {
  if (tenants < PROVIDER_ALERT_RULES.globalMinTenants) return null;
  return tenants >= PROVIDER_ALERT_RULES.globalCriticalTenants ? "critical" : "high";
}

export interface OpenProviderAlert {
  id: string;
  provider: string;
  reason: ProviderAlertReason;
  webhookErrors: number;
  gatewayFailures: number;
  firstSeen: string;
  lastSeen: string;
  lastError: string | null;
  tenantName: string | null;
}

export interface ProviderAlertGroup {
  provider: string;
  tenants: number;
  /** true con 2+ negocios: hay incidente global provider_down:<proveedor>. */
  global: boolean;
  severity: "high" | "critical" | null;
  alerts: OpenProviderAlert[];
}

type RawAlert = {
  id?: unknown;
  provider?: unknown;
  reason?: unknown;
  webhook_errors?: unknown;
  gateway_failures?: unknown;
  first_seen?: unknown;
  last_seen?: unknown;
  last_error?: unknown;
  tenants?: { name?: unknown } | null;
};

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Agrupa las alarmas abiertas por proveedor (panel interno): primero las globales. */
export function groupOpenAlerts(raw: unknown): ProviderAlertGroup[] {
  const rows = (Array.isArray(raw) ? raw : []) as RawAlert[];
  const by = new Map<string, OpenProviderAlert[]>();
  for (const r of rows) {
    const provider = str(r.provider);
    const id = str(r.id);
    if (!provider || !id) continue;
    const list = by.get(provider) ?? [];
    list.push({
      id,
      provider,
      reason: r.reason === "gateway_failures" ? "gateway_failures" : "webhook_errors",
      webhookErrors: num(r.webhook_errors),
      gatewayFailures: num(r.gateway_failures),
      firstSeen: str(r.first_seen) ?? "",
      lastSeen: str(r.last_seen) ?? "",
      lastError: str(r.last_error),
      tenantName: str(r.tenants?.name),
    });
    by.set(provider, list);
  }
  return [...by.entries()]
    .map(([provider, alerts]) => {
      const severity = globalIncidentSeverity(alerts.length);
      return {
        provider,
        tenants: alerts.length,
        global: severity != null,
        severity,
        alerts: alerts.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen)),
      };
    })
    .sort((a, b) => b.tenants - a.tenants || a.provider.localeCompare(b.provider));
}
