// =============================================================================
// PRD-27 (ADR-338) · Recordatorios: configuración, plantillas y bitácora en la UI.
// Espejo del render del servidor (escape igual a _reminder_render, defaults
// iguales a _reminder_default_templates, rangos iguales a los CHECK), pantalla
// de Configuración (candado sin la feature, avisos de flag apagado y sin email
// del negocio, vista previa sin inyección de HTML, guardado), ficha del cliente
// (baja editable) y bitácora; contratos de la migración 20270220100000.
// =============================================================================
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  DEFAULT_TEMPLATES,
  RANGES,
  REMINDER_KINDS,
  escapeHtml,
  fillTemplate,
  renderBodyHtml,
  previewModel,
  renderPreviewDocument,
  renderSubject,
  sampleVars,
  settingsErrors,
  DEFAULT_SETTINGS,
  templateErrors,
  templatesPayload,
  unknownVars,
} from "@/lib/reminders/templates";
import type { ReminderLogRow, ReminderStatusInfo } from "@/modules/reminders/api";
import { normalizeStatus } from "@/modules/reminders/api";
import { SETTINGS_SECTIONS, resolveSection } from "@/components/settings/sections";

const ROOT = join(__dirname, "..", "..");
const PRD26 = readFileSync(join(ROOT, "supabase/migrations/20270219120000_prd26_recordatorios.sql"), "utf8");
const MIG = readFileSync(join(ROOT, "supabase/migrations/20270220100000_prd27_recordatorios_ui.sql"), "utf8");

// ── mocks ────────────────────────────────────────────────────────────────────
const toast = vi.fn();
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
let featureOn: boolean | undefined = true;
vi.mock("@/modules/saas/gating", () => ({ useFeature: () => featureOn }));
vi.mock("@/modules/permissions/hooks", () => ({
  useMyCapabilities: () => ({ data: { capabilities: ["customers.view", "customers.edit"] } }),
}));
vi.mock("@/components/saas/UpgradeModal", () => ({
  UpgradeModal: () => <div role="dialog">Planes</div>,
}));

let statusData: ReminderStatusInfo;
let logRows: ReminderLogRow[] = [];
const saveMutate = vi.fn(async () => null);
const optOutMutate = vi.fn(async (v: { customerId: string; optOut: boolean }) => ({ optOut: v.optOut, at: null }));
let optOutState = { optOut: false, at: null as string | null };
vi.mock("@/modules/reminders/hooks", () => ({
  useReminderStatus: () => ({ data: statusData, isLoading: false, error: null }),
  useSaveReminderSettings: () => ({ mutateAsync: saveMutate, isPending: false }),
  useReminderLog: () => ({ data: { rows: logRows, total: logRows.length }, isLoading: false, isFetching: false, error: null }),
  useCustomerReminderOptOut: () => ({ data: optOutState, isLoading: false }),
  useSetReminderOptOut: () => ({ mutateAsync: optOutMutate, isPending: false }),
}));

import { RemindersSettings, reminderBlockers } from "@/components/reminders/RemindersSettings";
import { ReminderLogList, reminderRowDetail } from "@/components/reminders/ReminderLogList";
import { C360Reminders } from "@/components/customers/c360/C360Reminders";

const baseStatus = (over: Partial<ReminderStatusInfo> = {}): ReminderStatusInfo => ({
  ...normalizeStatus({
    feature: true,
    flag: true,
    email_configured: true,
    can_edit: true,
    settings: null,
    defaults: DEFAULT_TEMPLATES,
    brand: { name: "Peluquería Sol", accent: "#ff6600", logo_url: null },
  }),
  ...over,
});

const row = (over: Partial<ReminderLogRow>): ReminderLogRow => ({
  id: "r1",
  customer_id: "c1",
  customer_name: "Ana",
  kind: "appointment",
  status: "sent",
  recipient: "ana@example.com",
  skip_reason: null,
  error: null,
  created_at: "2027-01-02T13:00:00Z",
  sent_at: "2027-01-02T13:04:00Z",
  ...over,
});

beforeEach(() => {
  featureOn = true;
  statusData = baseStatus();
  logRows = [];
  optOutState = { optOut: false, at: null };
  toast.mockClear();
  saveMutate.mockClear();
  optOutMutate.mockClear();
});

// ── espejo del servidor ──────────────────────────────────────────────────────
describe("plantillas: espejo de _reminder_render", () => {
  it("escapa los mismos caracteres que _reminder_escape, & primero", () => {
    expect(PRD26).toMatch(/'&', '&amp;'\), '<', '&lt;'\), '>', '&gt;'\), '"', '&quot;'\), '''', '&#39;'\)/);
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(escapeHtml("&lt;")).toBe("&amp;lt;");
  });

  it("los defaults son los de _reminder_default_templates()", () => {
    for (const k of REMINDER_KINDS) {
      const t = DEFAULT_TEMPLATES[k];
      expect(PRD26).toContain(`'subject', '${t.subject}'`);
      expect(PRD26).toContain(`'body', E'${t.body.replace(/\n/g, "\\n")}'`);
    }
  });

  it("el cuerpo se escapa entero: HTML de la plantilla o de los valores nunca se interpreta", () => {
    const html = renderBodyHtml(`<img src=x onerror=alert(1)>\nHola {{cliente}}`, { cliente: `<script>x()</script>` });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;<br>Hola &lt;script&gt;x()&lt;/script&gt;");
  });

  it("completa {{var}} con y sin espacios y deja las desconocidas", () => {
    expect(fillTemplate("{{cliente}} / {{ cliente }} / {{otra}}", { cliente: "Ana" }, false)).toBe("Ana / Ana / {{otra}}");
    expect(unknownVars("birthday", "{{cliente}} {{hora}} {{ dias }}")).toEqual(["hora", "dias"]);
    expect(unknownVars("winback", "{{dias}}")).toEqual([]);
  });

  it("el asunto sale sin caracteres de control y hasta 200", () => {
    expect(renderSubject("Hola\r\n{{cliente}}\tx", { cliente: "Ana" })).toBe("Hola Ana x");
    expect(renderSubject("a".repeat(300), {})).toHaveLength(200);
  });

  it("la marca: color sólo #rrggbb, logo sólo https, nombre escapado; pie de baja siempre", () => {
    const doc = renderPreviewDocument("s", "b", {}, { name: `<b>Sol</b>`, accent: "red;x", logo_url: "http://x/logo.png" });
    expect(doc.html).toContain("background:#111827");
    expect(doc.html).not.toContain("<img");
    expect(doc.html).toContain("&lt;b&gt;Sol&lt;/b&gt;");
    expect(doc.html).toContain("No quiero recibir más recordatorios");
    const ok = renderPreviewDocument("s", "b", {}, { name: "Sol", accent: "#ff6600", logo_url: "https://x/l.png" });
    expect(ok.html).toContain("background:#ff6600");
    expect(ok.html).toContain(`<img src="https://x/l.png"`);
  });

  it("límites de plantilla y rangos iguales a los CHECK / reminder_settings_save", () => {
    expect(PRD26).toContain("not between 1 and 150");
    expect(PRD26).toContain("not between 1 and 2000");
    expect(templateErrors({ subject: " ", body: "x" }).subject).toBeTruthy();
    expect(templateErrors({ subject: "x", body: "y".repeat(2001) }).body).toBeTruthy();
    expect(templateErrors({ subject: "x", body: "y" })).toEqual({});
    for (const [k, [lo, hi]] of Object.entries(RANGES)) {
      expect(PRD26).toContain(`${k}`);
      expect(PRD26).toMatch(new RegExp(`${k}\\s+int not null default \\d+ check \\(${k} between ${lo} and ${hi}\\)`));
    }
    expect(settingsErrors(DEFAULT_SETTINGS)).toEqual({});
    expect(Object.keys(settingsErrors({ ...DEFAULT_SETTINGS, send_hour: 24, daily_cap: 0, winback_days: 6.5 }))).toEqual([
      "send_hour",
      "winback_days",
      "daily_cap",
    ]);
  });

  it("templatesPayload: igual al default → null (el servidor lo borra); distinto → recortado", () => {
    const drafts = { ...DEFAULT_TEMPLATES, birthday: { subject: " Feliz ", body: " Hola " } };
    const p = templatesPayload(drafts);
    expect(p.appointment).toBeNull();
    expect(p.winback).toBeNull();
    expect(p.birthday).toEqual({ subject: "Feliz", body: "Hola" });
  });

  it("datos de ejemplo por tipo", () => {
    expect(sampleVars("appointment", "Sol").con_profesional).toBe(" con Sofía");
    expect(sampleVars("winback", "", 90)).toMatchObject({ negocio: "Tu negocio", dias: "90" });
  });
});

// ── pantalla de Configuración ────────────────────────────────────────────────
describe("Configuración → Recordatorios", () => {
  it("la sección existe, lleva la feature y se resuelve por alias", () => {
    const s = SETTINGS_SECTIONS.find((x) => x.key === "recordatorios");
    expect(s?.feature).toBe("recordatorios_auto");
    expect(resolveSection("recordatorios-automaticos")).toBe("recordatorios");
  });

  it("sin la feature muestra el candado y abre los planes", () => {
    featureOn = false;
    render(<RemindersSettings />);
    expect(screen.getByText(/son del plan Pro/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ver planes" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("si la base dice que el plan no la incluye, también candado", () => {
    statusData = baseStatus({ feature: false });
    render(<RemindersSettings />);
    expect(screen.getByText(/son del plan Pro/)).toBeTruthy();
  });

  it("avisa con el flag apagado y sin email del negocio (nunca el de la plataforma)", () => {
    statusData = baseStatus({ flag: false, emailConfigured: false });
    render(<RemindersSettings />);
    expect(screen.getByText(/todavía no está habilitado para tu negocio/)).toBeTruthy();
    expect(screen.getByText("Configurá el email de tu negocio")).toBeTruthy();
    expect(screen.getByText(/nunca con el email de\s+la plataforma/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Configurar email" }).getAttribute("href")).toBe("/configuracion?seccion=email");
  });

  it("todo listo: sin avisos", () => {
    render(<RemindersSettings />);
    expect(screen.queryByText(/todavía no está habilitado/)).toBeNull();
    expect(screen.queryByText("Configurá el email de tu negocio")).toBeNull();
    expect(reminderBlockers(statusData, true).willSend).toBe(true);
    expect(reminderBlockers({ flag: true, emailConfigured: false }, true)).toMatchObject({ noEmail: true, willSend: false });
  });

  it("la vista previa muestra lo que se escribe como texto (sin inyección de HTML)", () => {
    render(<RemindersSettings />);
    const body = screen.getByLabelText("Mensaje") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: `<img src=x onerror="alert(1)"> Hola {{cliente}}\n<script>x()</script>` } });
    const preview = screen.getByTestId("reminder-preview");
    expect(preview.querySelector("img")).toBeNull();
    expect(preview.querySelector("script")).toBeNull();
    expect(preview.querySelector("iframe")).toBeNull();
    const text = screen.getByTestId("reminder-preview-body").textContent;
    expect(text).toBe(`<img src=x onerror="alert(1)"> Hola Ana Pérez\n<script>x()</script>`);
    // Mismo texto visible que el HTML del servidor una vez escapado.
    expect(renderBodyHtml(`<b>{{cliente}}</b>`, { cliente: "Ana" })).toBe("&lt;b&gt;Ana&lt;/b&gt;");
    expect(preview.textContent).toContain("No quiero recibir más recordatorios");
    expect(screen.getByTestId("reminder-preview-subject").textContent).toBe("Recordatorio de tu turno en Peluquería Sol");
  });

  it("previewModel: color y logo validados como en el servidor", () => {
    const bad = previewModel("s", "{{cliente}}", { cliente: "<b>" }, { name: " ", accent: "red", logo_url: "javascript:x" });
    expect(bad).toMatchObject({ bodyText: "<b>", name: "Tu negocio", accent: "#111827", logoUrl: null });
    expect(previewModel("s", "b", {}, { name: "Sol", accent: "#00ff00", logo_url: "https://x/l.png" }).logoUrl).toBe("https://x/l.png");
  });

  it("insertar una variable la agrega al mensaje", () => {
    render(<RemindersSettings />);
    const body = screen.getByLabelText("Mensaje") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "Hola " } });
    body.setSelectionRange(5, 5);
    fireEvent.click(screen.getByRole("button", { name: "{{hora}}" }));
    expect((screen.getByLabelText("Mensaje") as HTMLTextAreaElement).value).toBe("Hola {{hora}}");
  });

  it("guardar manda la configuración y sólo las plantillas cambiadas", async () => {
    render(<RemindersSettings />);
    fireEvent.click(screen.getByRole("switch", { name: "Recordatorios automáticos" }));
    fireEvent.change(screen.getByLabelText("Horas antes del turno"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Asunto"), { target: { value: "Tu turno, {{cliente}}" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(saveMutate).toHaveBeenCalledTimes(1));
    const arg = (saveMutate.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(arg).toMatchObject({ enabled: true, appointment_hours_before: 3, send_hour: 10, daily_cap: 200 });
    expect((arg.templates as Record<string, unknown>).appointment).toMatchObject({ subject: "Tu turno, {{cliente}}" });
    expect((arg.templates as Record<string, unknown>).birthday).toBeNull();
  });

  it("fuera de rango no deja guardar", () => {
    render(<RemindersSettings />);
    fireEvent.change(screen.getByLabelText("Horas antes del turno"), { target: { value: "500" } });
    expect((screen.getByRole("button", { name: "Guardar" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("sin permiso de edición: solo lectura, sin Guardar", () => {
    statusData = baseStatus({ canEdit: false });
    render(<RemindersSettings />);
    expect(screen.getByText(/Sólo el dueño o el encargado/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Guardar" })).toBeNull();
  });

  it("bitácora con estado encolado, enviado, fallido y omitido", () => {
    logRows = [
      row({ id: "1", status: "queued", sent_at: null }),
      row({ id: "2", status: "sent" }),
      row({ id: "3", status: "failed", error: "interrupted", sent_at: null }),
      row({ id: "4", status: "skipped", skip_reason: "opted_out", sent_at: null }),
    ];
    render(<RemindersSettings />);
    const list = screen.getByRole("list", { name: "Bitácora de recordatorios" });
    expect(list.querySelectorAll("li")).toHaveLength(4);
    for (const s of ["Encolado", "Enviado", "Fallido", "Omitido"]) {
      expect(list.textContent).toContain(s);
    }
    expect(list.textContent).toContain("El cliente se dio de baja");
    expect(list.textContent).toContain("no se reintenta");
  });
});

describe("ReminderLogList", () => {
  it("muestra el error como texto (no HTML) y el detalle por estado", () => {
    const { container } = render(<ReminderLogList rows={[row({ status: "failed", error: "<b>smtp</b>" })]} />);
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<b>smtp</b>");
    expect(reminderRowDetail({ status: "sent", skip_reason: null, error: null })).toBeNull();
    expect(reminderRowDetail({ status: "skipped", skip_reason: "tenant_email_not_configured", error: null })).toContain("email");
  });
});

// ── ficha del cliente ────────────────────────────────────────────────────────
describe("Ficha 360 → recordatorios", () => {
  it("dar de baja llama a customer_set_reminders_opt_out(true)", async () => {
    render(<C360Reminders customerId="c1" email="ana@example.com" />);
    const sw = screen.getByRole("switch", { name: "Recibe recordatorios por email" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(sw);
    await waitFor(() => expect(optOutMutate).toHaveBeenCalledWith({ customerId: "c1", optOut: true }));
  });

  it("dado de baja: lo muestra y se puede volver a dar de alta", async () => {
    optOutState = { optOut: true, at: "2027-01-01T12:00:00Z" };
    render(<C360Reminders customerId="c1" email="ana@example.com" />);
    expect(screen.getByText(/Dado de baja el 01\/01\/2027/)).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Recibe recordatorios por email" }));
    await waitFor(() => expect(optOutMutate).toHaveBeenCalledWith({ customerId: "c1", optOut: false }));
  });

  it("muestra los últimos recordatorios con la feature; sin ella, la baja igual es editable", () => {
    logRows = [row({ status: "sent" })];
    const { unmount } = render(<C360Reminders customerId="c1" email="ana@example.com" />);
    expect(screen.getByText("Últimos recordatorios")).toBeTruthy();
    expect(screen.getByText("Enviado")).toBeTruthy();
    unmount();
    featureOn = false;
    render(<C360Reminders customerId="c1" email={null} />);
    expect(screen.queryByText("Últimos recordatorios")).toBeNull();
    expect((screen.getByRole("switch") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText(/Sin email cargado/)).toBeTruthy();
  });
});

// ── migración ────────────────────────────────────────────────────────────────
describe("migración 20270220100000_prd27_recordatorios_ui", () => {
  const code = MIG.replace(/--.*$/gm, "");

  it("no redefine funciones del motor ni usa is_internal()", () => {
    const defs = [...code.matchAll(/create or replace function\s+([a-z_]+)/g)].map((m) => m[1]);
    expect(defs).toEqual(["reminder_settings_status", "customer_set_reminders_opt_out"]);
    expect(code).not.toMatch(/is_internal\s*\(/);
  });

  it("estado: feature y flag server-side, mismo chequeo de email que reminders_tick", () => {
    expect(code).toContain("tenant_has_feature_for(v_tenant, 'recordatorios_auto')");
    expect(code).toContain("_reminders_flag_on(v_tenant)");
    expect(code).toContain("m.provider = 'ninjasoft' or coalesce(m.from_email, '') <> ''");
    expect(PRD26).toContain("m.provider = 'ninjasoft' or coalesce(m.from_email, '') <> ''");
    expect(code).toMatch(/reminder_settings_status\(\)\s*returns jsonb\s*language plpgsql\s*stable/);
  });

  it("baja del cliente: permiso antes de leer, por negocio, auditada", () => {
    const fn = code.slice(code.indexOf("function customer_set_reminders_opt_out"));
    const cap = fn.indexOf("has_capability('customers.edit')");
    const sel = fn.indexOf("from customers c");
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThan(sel);
    expect(fn).toContain("c.tenant_id = v_tenant");
    expect(fn).toContain("insert into audit_logs");
    expect(fn).toContain("'reminders_opt_out' else 'reminders_opt_in'");
  });

  it("grants: authenticated sí, anon no", () => {
    for (const sig of ["reminder_settings_status()", "customer_set_reminders_opt_out(uuid, boolean)"]) {
      expect(code).toContain(`revoke all on function ${sig} from public, anon;`);
      expect(code).toContain(`grant execute on function ${sig} to authenticated;`);
    }
  });
});
