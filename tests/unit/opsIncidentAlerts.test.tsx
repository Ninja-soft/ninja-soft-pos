// =============================================================================
// OPS-36 · ADR-230: /internal/ops (filtros, tabla y "Reconocer") y contratos
// de la migración de alertas (guards, grants, job, plantillas, sin envío a
// negocios). La lógica SQL se prueba en tests/integration/ops36-incident-alerts.test.ts.
// =============================================================================
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  incidentState,
  opsFilterHref,
  parseOpsFilters,
  severityInfo,
  type OpsIncidentRow,
} from "@/lib/ops/incidentsView";
import { EMAIL_TEMPLATES, renderTemplate, sampleVars } from "@/lib/email/templates";

const refresh = vi.fn();
const rpc = vi.fn(async (..._args: unknown[]) => ({ data: { already: false }, error: null as { message: string } | null }));
const toast = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh }) }));
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ rpc }) }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
import { OpsIncidentTable } from "@/components/internal/ops/OpsIncidentTable";

const ROOT = resolve(__dirname, "../..");
const MIG = readFileSync(resolve(ROOT, "supabase/migrations/20270203210000_ops36_incident_alerts.sql"), "utf8").replace(/\r\n/g, "\n");

const row = (over: Partial<OpsIncidentRow> = {}): OpsIncidentRow => ({
  id: "11111111-1111-4111-8111-111111111111",
  source: "cron",
  key: "dispatch-system-emails",
  severity: "critical",
  count: 3,
  first_seen: "2026-12-27T13:05:00Z",
  last_seen: "2026-12-27T13:15:00Z",
  sample: "ERROR: timeout",
  acknowledged_at: null,
  resolved_at: null,
  ...over,
});

describe("filtros de /internal/ops", () => {
  it("lee sólo valores conocidos; por defecto, abiertos", () => {
    expect(parseOpsFilters({})).toEqual({ source: null, severity: null, status: "open" });
    expect(parseOpsFilters({ fuente: "webhook", severidad: "critical", estado: "all" })).toEqual({
      source: "webhook",
      severity: "critical",
      status: "all",
    });
    expect(parseOpsFilters({ fuente: "x'; drop", severidad: ["high", "low"], estado: "nope" })).toEqual({
      source: null,
      severity: "high",
      status: "open",
    });
  });

  it("arma la URL sin escribir los valores por defecto", () => {
    const f = parseOpsFilters({ fuente: "cron" });
    expect(opsFilterHref(f, { severity: "high" })).toBe("/internal/ops?fuente=cron&severidad=high");
    expect(opsFilterHref(f, { source: null })).toBe("/internal/ops");
    expect(opsFilterHref(f, { status: "unacked" })).toBe("/internal/ops?fuente=cron&estado=unacked");
  });

  it("estado y severidad", () => {
    expect(incidentState(row())).toBe("open");
    expect(incidentState(row({ acknowledged_at: "x" }))).toBe("acknowledged");
    expect(incidentState(row({ acknowledged_at: "x", resolved_at: "y" }))).toBe("resolved");
    expect(severityInfo("critical")).toMatchObject({ label: "Crítica", tone: "danger" });
    expect(severityInfo("rara").tone).toBe("neutral");
  });
});

describe("tabla de incidentes", () => {
  beforeEach(() => {
    rpc.mockClear();
    refresh.mockClear();
    toast.mockClear();
  });

  it("muestra estados y reconoce con ops_incident_ack", async () => {
    render(
      <OpsIncidentTable
        canAck
        rows={[row(), row({ id: "2", key: "b", acknowledged_at: "2026-12-27T13:20:00Z" }), row({ id: "3", key: "c", resolved_at: "2026-12-27T13:30:00Z" })]}
      />,
    );
    expect(screen.getAllByTestId("ops-incident-row")).toHaveLength(3);
    expect(screen.getByText("Reconocido")).toBeTruthy();
    expect(screen.getByText("Resuelto")).toBeTruthy();
    expect(screen.getAllByText("Crítica")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: /Reconocer/ }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(rpc).toHaveBeenCalledWith("ops_incident_ack", { p_id: "11111111-1111-4111-8111-111111111111" });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("support no ve el botón; un error se avisa sin refrescar", async () => {
    const { unmount } = render(<OpsIncidentTable canAck={false} rows={[row()]} />);
    expect(screen.queryByRole("button", { name: /Reconocer/ })).toBeNull();
    expect(screen.getByText("Abierto")).toBeTruthy();
    unmount();
    rpc.mockResolvedValueOnce({ data: null as never, error: { message: "forbidden" } });
    render(<OpsIncidentTable canAck rows={[row()]} />);
    fireEvent.click(screen.getByRole("button", { name: /Reconocer/ }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" })));
    expect(refresh).not.toHaveBeenCalled();
  });

  it("sin filas, estado vacío", () => {
    render(<OpsIncidentTable canAck rows={[]} />);
    expect(screen.getByText("Sin incidentes con estos filtros")).toBeTruthy();
  });
});

describe("migración de alertas (contratos)", () => {
  const fn = (name: string) => {
    const i = MIG.indexOf(`create or replace function public.${name}(`);
    expect(i, name).toBeGreaterThan(-1);
    return MIG.slice(i, MIG.indexOf("$fn$;", i));
  };

  it("las RPC del panel exigen internal_scope y support es sólo lectura", () => {
    for (const name of ["ops_incident_ack", "ops_alert_settings_save"]) {
      const body = fn(name);
      expect(body).toContain("security definer");
      expect(body).toContain("set search_path = ''");
      expect(body).toContain("public.internal_scope()");
      expect(body).toContain("= 'support'");
      expect(body).toContain("insert into public.audit_logs");
    }
    expect(fn("ops_alert_settings_get")).toContain("public.internal_scope()");
    expect(MIG).not.toMatch(/or\s+(public\.)?is_internal\(\)/i);
  });

  it("grants explícitos: el job y los destinatarios sólo service_role", () => {
    expect(MIG).toContain("revoke all on function public.ops_alerts_run(timestamptz) from public, anon, authenticated;");
    expect(MIG).toContain("grant execute on function public.ops_alerts_run(timestamptz) to service_role;");
    expect(MIG).toContain("revoke all on function public._ops_alert_recipients() from public, anon, authenticated;");
    expect(MIG).toContain("grant execute on function public.ops_incident_ack(uuid) to authenticated;");
    expect(MIG).not.toMatch(/grant [^;]* to anon/);
  });

  it("destinatarios: sólo usuarios is_internal; sin emails fijos", () => {
    const body = fn("_ops_alert_recipients");
    expect(body).toContain("where u.is_internal");
    expect(body).toContain("internal_level = 'super_admin'");
    expect(MIG).not.toMatch(/'[^'@\s]+@(?!test\.local)[a-z0-9.-]+\.[a-z]{2,}'/i);
    expect(fn("ops_alert_settings_save")).toContain("not_internal_user");
  });

  it("encola por la cola existente (system_emails) y escapa las variables", () => {
    const body = fn("ops_alerts_run");
    expect(body).toContain("public.enqueue_system_email(");
    expect(body).not.toContain("net.http_post");
    expect(body).toContain("public._ops_html(r.key)");
    expect(body).toContain("public._ops_html(r.sample)");
    expect(body).toContain("c_throttle constant interval := interval '60 minutes'");
    expect(body).toContain("c_storm    constant integer := 3");
  });

  it("job cada 5 minutos, SQL puro", () => {
    expect(MIG).toContain("perform cron.schedule('ops-alerts', '2-57/5 * * * *', 'select public.ops_alerts_run()');");
  });

  it("las plantillas renderizan y usan sólo variables declaradas", () => {
    const vars = sampleVars("NinjaSoft");
    for (const key of ["ops_incident_alert", "ops_incident_digest"]) {
      const t = EMAIL_TEMPLATES.find((x) => x.key === key);
      expect(t, key).toBeDefined();
      expect(t!.migration).toBe("supabase/migrations/20270203210000_ops36_incident_alerts.sql");
      expect(renderTemplate(t!.defaultSubject + t!.defaultHtml, vars)).not.toMatch(/\{\{\s*\w+\s*\}\}/);
      expect(t!.defaultHtml).toContain("https://pos.soft.ninja/internal/ops");
    }
  });
});
