// @vitest-environment node
// PAY-17 (ADR-293): regla de alarma de proveedor de cobro caído. Paridad de
// umbrales TS ↔ SQL (payment_provider_alert_rules) y la regla pura.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PROVIDER_ALERT_RULES,
  alertReason,
  alertResolution,
  globalIncidentSeverity,
  groupOpenAlerts,
  isWebhookSignal,
  providerAlertKey,
} from "@/lib/payments/providerAlerts";

const SQL = readFileSync("supabase/migrations/20270211160000_pay17_alarma_proveedor.sql", "utf8");
/** Sin comentarios de línea: lo que se ejecuta. */
const CODE = SQL.split(/\r?\n/)
  .filter((l) => !l.trimStart().startsWith("--"))
  .join("\n");

function sqlRules(): Record<string, unknown> {
  const m = SQL.match(/\$rules\$([\s\S]*?)\$rules\$/);
  if (!m) throw new Error("payment_provider_alert_rules() sin el JSON entre $rules$");
  return JSON.parse(m[1] ?? "{}") as Record<string, unknown>;
}

describe("umbrales TS ↔ SQL", () => {
  it("mismos valores", () => {
    const db = sqlRules();
    expect(db).toEqual({
      window_minutes: PROVIDER_ALERT_RULES.windowMinutes,
      webhook_errors: PROVIDER_ALERT_RULES.webhookErrors,
      gateway_failures: PROVIDER_ALERT_RULES.gatewayFailures,
      recovered_quiet_minutes: PROVIDER_ALERT_RULES.recoveredQuietMinutes,
      global_min_tenants: PROVIDER_ALERT_RULES.globalMinTenants,
      global_critical_tenants: PROVIDER_ALERT_RULES.globalCriticalTenants,
      ignored_http_status: [...PROVIDER_ALERT_RULES.ignoredHttpStatus],
      excluded_providers: [...PROVIDER_ALERT_RULES.excludedProviders],
      notification_hours: PROVIDER_ALERT_RULES.notificationHours,
    });
  });

  it("la tarjeta: 5 errores de webhook o 3 provider_down en 30 min; global con 2+ negocios", () => {
    expect(PROVIDER_ALERT_RULES.webhookErrors).toBe(5);
    expect(PROVIDER_ALERT_RULES.gatewayFailures).toBe(3);
    expect(PROVIDER_ALERT_RULES.windowMinutes).toBe(30);
    expect(PROVIDER_ALERT_RULES.globalMinTenants).toBeGreaterThanOrEqual(2);
  });

  it("la migración es SQL puro: sin http, sin URL ni JWT, security definer con search_path", () => {
    expect(CODE).not.toMatch(/net\.http_post|https?:\/\//);
    expect(CODE).not.toMatch(/is_internal\(\)/);
    const definers = CODE.match(/security definer\s*\n\s*set search_path = ''/g) ?? [];
    expect(definers.length).toBeGreaterThan(0);
    expect(definers.length).toBe((CODE.match(/security definer/g) ?? []).length);
    expect(CODE).toMatch(/revoke all on function public\.payment_provider_alerts_collect\(\) from public, anon, authenticated/);
  });
});

describe("señales", () => {
  const base = { status: "error", tenantId: "t1", provider: "getnet", httpStatus: 500 };

  it("un error 5xx o sin status de un negocio cuenta", () => {
    expect(isWebhookSignal(base)).toBe(true);
    expect(isWebhookSignal({ ...base, httpStatus: null })).toBe(true);
  });

  it("401 / 403 (firma o secreto ajeno, ADR-278) no cuentan", () => {
    expect(isWebhookSignal({ ...base, httpStatus: 401 })).toBe(false);
    expect(isWebhookSignal({ ...base, httpStatus: 403 })).toBe(false);
  });

  it("sin negocio, ok / ignored y las suscripciones de NinjaSoft no cuentan", () => {
    expect(isWebhookSignal({ ...base, tenantId: null })).toBe(false);
    expect(isWebhookSignal({ ...base, status: "ok" })).toBe(false);
    expect(isWebhookSignal({ ...base, status: "ignored" })).toBe(false);
    expect(isWebhookSignal({ ...base, provider: "mercadopago_billing" })).toBe(false);
  });

  it("los dos webhooks de Mercado Pago son el mismo medio", () => {
    expect(providerAlertKey("mercadopago_orders")).toBe("mercadopago");
    expect(providerAlertKey("mercadopago")).toBe("mercadopago");
    expect(providerAlertKey("payway")).toBe("payway");
  });
});

describe("apertura", () => {
  it("umbral de webhooks y de provider_down", () => {
    expect(alertReason({ webhookErrors: 4, gatewayFailures: 2 })).toBeNull();
    expect(alertReason({ webhookErrors: 5, gatewayFailures: 0 })).toBe("webhook_errors");
    expect(alertReason({ webhookErrors: 0, gatewayFailures: 3 })).toBe("gateway_failures");
    expect(alertReason({ webhookErrors: 9, gatewayFailures: 9 })).toBe("webhook_errors");
  });
});

describe("resolución", () => {
  const now = new Date("2027-01-04T15:00:00Z");
  const ago = (m: number) => new Date(now.getTime() - m * 60_000);

  it("30 min sin errores: quiet, con o sin éxito", () => {
    expect(alertResolution({ lastSeen: ago(31), now, successAfterLastError: false })).toBe("quiet");
    expect(alertResolution({ lastSeen: ago(31), now, successAfterLastError: true })).toBe("quiet");
  });

  it("éxito después del último error y 10 min sin errores: recovered", () => {
    expect(alertResolution({ lastSeen: ago(11), now, successAfterLastError: true })).toBe("recovered");
  });

  it("errores recientes o sin éxito: sigue abierta", () => {
    expect(alertResolution({ lastSeen: ago(5), now, successAfterLastError: true })).toBeNull();
    expect(alertResolution({ lastSeen: ago(20), now, successAfterLastError: false })).toBeNull();
  });
});

describe("incidente global", () => {
  it("un solo negocio (credenciales propias) nunca abre el global", () => {
    expect(globalIncidentSeverity(0)).toBeNull();
    expect(globalIncidentSeverity(1)).toBeNull();
    expect(globalIncidentSeverity(2)).toBe("high");
    expect(globalIncidentSeverity(4)).toBe("high");
    expect(globalIncidentSeverity(5)).toBe("critical");
  });

  it("agrupa por proveedor y ordena primero los de más negocios", () => {
    const g = groupOpenAlerts([
      { id: "a1", provider: "getnet", reason: "webhook_errors", webhook_errors: 6, gateway_failures: 0, first_seen: "2027-01-04T14:00:00Z", last_seen: "2027-01-04T14:10:00Z", last_error: "x", tenants: { name: "Kiosco A" } },
      { id: "a2", provider: "payway", reason: "gateway_failures", webhook_errors: 0, gateway_failures: 3, first_seen: "2027-01-04T14:00:00Z", last_seen: "2027-01-04T14:20:00Z", last_error: null, tenants: { name: "Kiosco B" } },
      { id: "a3", provider: "payway", reason: "webhook_errors", webhook_errors: "5", gateway_failures: 0, first_seen: "2027-01-04T14:00:00Z", last_seen: "2027-01-04T14:25:00Z", last_error: null, tenants: null },
      { id: null, provider: "x" },
      "basura",
    ]);
    expect(g.map((x) => [x.provider, x.tenants, x.global, x.severity])).toEqual([
      ["payway", 2, true, "high"],
      ["getnet", 1, false, null],
    ]);
    expect(g[0]!.alerts.map((a) => a.id)).toEqual(["a3", "a2"]);
    expect(g[0]!.alerts[0]!.webhookErrors).toBe(5);
    expect(g[1]!.alerts[0]!.tenantName).toBe("Kiosco A");
    expect(groupOpenAlerts(null)).toEqual([]);
  });
});
