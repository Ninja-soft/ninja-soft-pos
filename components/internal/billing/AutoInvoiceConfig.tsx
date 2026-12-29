"use client";

// =============================================================================
// Cobranzas › Facturación automática (FIS-053 · ADR-245).
//   · AutoInvoiceSettingsCard (Configuración): interruptor global, disparo
//     (al imputar un pago o al generar el cargo) y demora; checklist de
//     producción. Sólo super_admin edita y prender exige el checklist completo
//     (el servidor lo valida).
//   · TenantAutoInvoiceCard (ficha del negocio): override por negocio
//     (heredar / excluir, disparo y demora). admin o super_admin.
// =============================================================================

import { useState } from "react";
import { CheckCircle2, CircleAlert, FileText, Receipt } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { Input } from "@/components/ui/Input";
import { SectionHeader } from "@/components/ui/PageHeader";
import { Segmented } from "@/components/ui/Segmented";
import { Select } from "@/components/ui/Select";
import { Skeleton } from "@/components/ui/Skeleton";
import { Switch } from "@/components/ui/Switch";
import { useToast } from "@/components/ui/Toast";
import { ReasonDialog } from "@/components/internal/ReasonDialog";
import { billingErrorMessage } from "@/lib/billing/ledger";
import {
  INVOICE_TRIGGER_LABELS,
  delayLabel,
  parseDelayDays,
  useAutoInvoiceConfig,
  useAutoInvoiceMutations,
  type AutoInvoiceConfig,
  type InvoiceTrigger,
} from "@/modules/billing/autoInvoice";

const TRIGGER_OPTIONS = (Object.keys(INVOICE_TRIGGER_LABELS) as InvoiceTrigger[]).map((v) => ({
  value: v,
  label: INVOICE_TRIGGER_LABELS[v],
}));

const COUNT_LABELS: Array<[keyof AutoInvoiceConfig["counts"], string, "info" | "success" | "neutral" | "danger" | "warning"]> = [
  ["scheduled", "Programados", "info"],
  ["processing", "En proceso", "warning"],
  ["sent", "Enviados", "success"],
  ["cancelled", "Cancelados", "neutral"],
  ["failed", "Con error", "danger"],
];

function Counts({ counts }: { counts: AutoInvoiceConfig["counts"] }) {
  const shown = COUNT_LABELS.filter(([k]) => (counts[k] ?? 0) > 0);
  if (shown.length === 0) return <p className="text-xs text-muted-foreground">Todavía no hay documentos programados.</p>;
  return (
    <div className="flex flex-wrap gap-2">
      {shown.map(([k, label, tone]) => (
        <Badge key={k} tone={tone}>
          {label}: {counts[k]}
        </Badge>
      ))}
    </div>
  );
}

function SettingsForm({ cfg }: { cfg: AutoInvoiceConfig }) {
  const { toast } = useToast();
  const m = useAutoInvoiceMutations();
  const s = cfg.settings;
  const canEdit = cfg.can_configure;
  const [enabled, setEnabled] = useState(s.auto_invoice_enabled);
  const [trigger, setTrigger] = useState<InvoiceTrigger>(s.invoice_trigger);
  const [delay, setDelay] = useState(String(s.invoice_delay_days));
  const [confirm, setConfirm] = useState(false);
  const delayN = parseDelayDays(delay);
  const turningOn = enabled && !s.auto_invoice_enabled;
  const blocked = turningOn && !cfg.checklist.ok;
  const dirty = enabled !== s.auto_invoice_enabled || trigger !== s.invoice_trigger || delayN !== s.invoice_delay_days;
  const summary = enabled
    ? `Prendida: ${INVOICE_TRIGGER_LABELS[trigger].toLowerCase()}, con demora ${delayLabel(delayN ?? 0)}.`
    : "Apagada: no se programa ni se manda ningún comprobante.";

  return (
    <div className="mt-3 min-w-0 space-y-5 rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="flex items-start justify-between gap-4 rounded-lg bg-muted/50 p-3">
        <div className="min-w-0">
          <p className="text-sm font-medium">Mandar el comprobante automáticamente</p>
          <p className="text-xs text-muted-foreground">
            Con el PDF adjunto, a los emails de facturación del negocio. Un contracargo o un reintegro dentro de la demora lo cancela.
          </p>
        </div>
        <Switch checked={enabled} disabled={!canEdit} onCheckedChange={setEnabled} label="Facturación automática" />
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <span className="mb-2 block text-sm font-medium text-muted-foreground">Cuándo</span>
          <div className="slim-scrollbar -mx-1 overflow-x-auto px-1">
            <Segmented<InvoiceTrigger>
              value={trigger}
              onChange={(v) => canEdit && setTrigger(v)}
              options={TRIGGER_OPTIONS}
              aria-label="Disparo de la facturación"
              className="max-w-none flex-nowrap"
            />
          </div>
        </div>
        <Input
          label="Demora (días)"
          inputMode="numeric"
          value={delay}
          disabled={!canEdit}
          onChange={(e) => setDelay(e.target.value.replace(/[^\d]/g, ""))}
          error={delayN == null ? "De 0 a 60" : undefined}
          hint="0 = inmediata. Sirve para esperar contracargos antes de emitir."
        />
      </div>

      <div>
        <p className="mb-2 text-sm font-medium text-muted-foreground">Checklist de producción</p>
        <ul className="space-y-1.5">
          {cfg.checklist.items.map((i) => (
            <li key={i.key} className="flex items-center gap-2 text-sm">
              {i.ok ? (
                <CheckCircle2 size={16} className="shrink-0 text-success" aria-hidden />
              ) : (
                <CircleAlert size={16} className="shrink-0 text-warning" aria-hidden />
              )}
              <span className={i.ok ? "" : "text-muted-foreground"}>{i.label}</span>
              <span className="sr-only">{i.ok ? "listo" : "pendiente"}</span>
            </li>
          ))}
        </ul>
      </div>

      <Counts counts={cfg.counts} />

      {blocked && (
        <Callout tone="warning" icon={CircleAlert} title="Todavía no se puede prender">
          Completá el checklist de producción. Mientras tanto no se programa ningún comprobante.
        </Callout>
      )}

      {canEdit ? (
        <div className="flex justify-end gap-2 border-t border-border pt-4">
          <Button
            variant="secondary"
            disabled={!dirty}
            onClick={() => {
              setEnabled(s.auto_invoice_enabled);
              setTrigger(s.invoice_trigger);
              setDelay(String(s.invoice_delay_days));
            }}
          >
            Descartar
          </Button>
          <Button disabled={!dirty || delayN == null || blocked} onClick={() => setConfirm(true)}>
            Guardar
          </Button>
        </div>
      ) : (
        <Callout tone="neutral" icon={FileText}>
          Sólo un super admin prende o cambia la facturación automática.
        </Callout>
      )}

      <ReasonDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Guardar facturación automática"
        description={summary}
        confirmLabel="Guardar"
        loading={m.setSettings.isPending}
        onConfirm={async (reason) => {
          try {
            await m.setSettings.mutateAsync({
              data: { auto_invoice_enabled: enabled, invoice_trigger: trigger, invoice_delay_days: delayN ?? 0 },
              reason,
            });
            toast({ title: "Facturación automática guardada", variant: "success" });
            setConfirm(false);
          } catch (e) {
            toast({ title: "No se pudo guardar", description: billingErrorMessage(e), variant: "error" });
          }
        }}
      />
    </div>
  );
}

export function AutoInvoiceSettingsCard() {
  const { data, isLoading, error } = useAutoInvoiceConfig(null);
  return (
    <section>
      <SectionHeader
        title="Facturación automática"
        icon={Receipt}
        description="El comprobante de cada pago o cargo sale solo, con el PDF adjunto. Apagada por defecto."
      />
      {error ? (
        <Callout tone="warning" icon={CircleAlert} title="No se pudo cargar la facturación automática" className="mt-3">
          {billingErrorMessage(error)}
        </Callout>
      ) : isLoading || !data ? (
        <Skeleton className="mt-3 h-48 rounded-xl" />
      ) : (
        <SettingsForm key={JSON.stringify(data.settings)} cfg={data} />
      )}
    </section>
  );
}
AutoInvoiceSettingsCard.displayName = "AutoInvoiceSettingsCard";

// ── Override por negocio ────────────────────────────────────────────────────

type Inherit<T extends string> = T | "inherit";

function TenantForm({ tenantId, cfg }: { tenantId: string; cfg: AutoInvoiceConfig }) {
  const { toast } = useToast();
  const m = useAutoInvoiceMutations();
  const t = cfg.tenant!;
  const canEdit = cfg.can_set_terms;
  const [mode, setMode] = useState<Inherit<"exclude">>(t.auto_invoice_enabled === false ? "exclude" : "inherit");
  const [trigger, setTrigger] = useState<Inherit<InvoiceTrigger>>(t.invoice_trigger ?? "inherit");
  const [delay, setDelay] = useState(t.invoice_delay_days == null ? "" : String(t.invoice_delay_days));
  const [confirm, setConfirm] = useState(false);
  const delayN = delay.trim() === "" ? null : parseDelayDays(delay);
  const delayOk = delay.trim() === "" || delayN != null;
  const dirty =
    (mode === "exclude") !== (t.auto_invoice_enabled === false) ||
    (trigger === "inherit" ? null : trigger) !== t.invoice_trigger ||
    delayN !== t.invoice_delay_days;
  const eff = t.effective;
  const global = cfg.settings;

  return (
    <div className="mt-3 min-w-0 space-y-4 rounded-xl border border-border bg-card p-4">
      <p className="text-sm">
        {eff.enabled
          ? `Le sale el comprobante ${INVOICE_TRIGGER_LABELS[eff.trigger].toLowerCase()}, con demora ${delayLabel(eff.delay_days)}.`
          : global.auto_invoice_enabled
            ? "Este negocio no recibe comprobantes automáticos."
            : "La facturación automática está apagada para todos."}
      </p>
      <div className="grid gap-4 sm:grid-cols-3">
        <Select<Inherit<"exclude">>
          label="Este negocio"
          value={mode}
          disabled={!canEdit}
          onChange={setMode}
          options={[
            { value: "inherit", label: "Como todos" },
            { value: "exclude", label: "Excluido" },
          ]}
        />
        <Select<Inherit<InvoiceTrigger>>
          label="Cuándo"
          value={trigger}
          disabled={!canEdit || mode === "exclude"}
          onChange={setTrigger}
          options={[
            { value: "inherit", label: `Como todos (${INVOICE_TRIGGER_LABELS[global.invoice_trigger].toLowerCase()})` },
            ...TRIGGER_OPTIONS,
          ]}
        />
        <Input
          label="Demora (días)"
          inputMode="numeric"
          value={delay}
          disabled={!canEdit || mode === "exclude"}
          placeholder={`Como todos (${global.invoice_delay_days})`}
          onChange={(e) => setDelay(e.target.value.replace(/[^\d]/g, ""))}
          error={delayOk ? undefined : "De 0 a 60"}
        />
      </div>
      {canEdit && (
        <div className="flex justify-end">
          <Button size="sm" disabled={!dirty || !delayOk} onClick={() => setConfirm(true)}>
            Guardar
          </Button>
        </div>
      )}
      <ReasonDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Guardar la facturación automática del negocio"
        description={mode === "exclude" ? "El negocio queda excluido." : "Lo que quede en \"Como todos\" sigue la configuración general."}
        confirmLabel="Guardar"
        loading={m.setTerms.isPending}
        onConfirm={async (reason) => {
          try {
            await m.setTerms.mutateAsync({
              tenantId,
              data: {
                auto_invoice_enabled: mode === "exclude" ? false : null,
                invoice_trigger: trigger === "inherit" ? null : trigger,
                invoice_delay_days: delayN,
              },
              reason,
            });
            toast({ title: "Guardado", variant: "success" });
            setConfirm(false);
          } catch (e) {
            toast({ title: "No se pudo guardar", description: billingErrorMessage(e), variant: "error" });
          }
        }}
      />
    </div>
  );
}

export function TenantAutoInvoiceCard({ tenantId }: { tenantId: string }) {
  const { data, isLoading, error } = useAutoInvoiceConfig(tenantId);
  if (error || (!isLoading && !data?.tenant)) return null;
  return (
    <section>
      <SectionHeader title="Facturación automática" icon={Receipt} description="Comprobante con PDF adjunto por cada pago o cargo." />
      {isLoading || !data ? (
        <Skeleton className="mt-3 h-32 rounded-xl" />
      ) : (
        <TenantForm key={JSON.stringify(data.tenant)} tenantId={tenantId} cfg={data} />
      )}
    </section>
  );
}
TenantAutoInvoiceCard.displayName = "TenantAutoInvoiceCard";
