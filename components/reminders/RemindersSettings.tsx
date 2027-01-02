"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { Route } from "next";
import { AlertTriangle, BellRing, History, Lock, Mail } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { Input } from "@/components/ui/Input";
import { Pagination } from "@/components/ui/Pagination";
import { Segmented } from "@/components/ui/Segmented";
import { SpinnerBlock } from "@/components/ui/Spinner";
import { Switch } from "@/components/ui/Switch";
import { useToast } from "@/components/ui/Toast";
import { SettingRow, SettingsCard, SettingsNotice } from "@/components/settings/Settings";
import { UpgradeModal } from "@/components/saas/UpgradeModal";
import { ReminderLogList } from "@/components/reminders/ReminderLogList";
import { ReminderTemplateEditor } from "@/components/reminders/ReminderTemplateEditor";
import {
  DEFAULT_SETTINGS,
  KIND_HINT,
  KIND_LABEL,
  REMINDER_KINDS,
  RANGES,
  STATUS_LABEL,
  effectiveTemplate,
  reminderErrorMessage,
  settingsErrors,
  templateErrors,
  templatesPayload,
  type NumericSetting,
  type ReminderKind,
  type ReminderSettings,
  type ReminderStatus,
  type ReminderTemplate,
} from "@/lib/reminders/templates";
import { useFeature } from "@/modules/saas/gating";
import type { ReminderStatusInfo } from "@/modules/reminders/api";
import { useReminderLog, useReminderStatus, useSaveReminderSettings } from "@/modules/reminders/hooks";

type LogFilter = "all" | ReminderStatus;
const LOG_FILTERS: { value: LogFilter; label: string }[] = [
  { value: "all", label: "Todos" },
  { value: "queued", label: STATUS_LABEL.queued },
  { value: "sent", label: STATUS_LABEL.sent },
  { value: "failed", label: STATUS_LABEL.failed },
  { value: "skipped", label: STATUS_LABEL.skipped },
];
const PAGE_SIZE = 20;

const toTxt = (s: ReminderSettings): Record<NumericSetting, string> => ({
  appointment_hours_before: String(s.appointment_hours_before),
  send_hour: String(s.send_hour),
  winback_days: String(s.winback_days),
  daily_cap: String(s.daily_cap),
});
const int = (v: string) => (/^\s*\d+\s*$/.test(v) ? Number(v) : NaN);

/**
 * Avisos de por qué los recordatorios no salen aunque estén configurados.
 * Puro (sin hooks) para testearlo: flag del rollout apagado, sin email del
 * negocio (ADR-337: nunca salen con el email de la plataforma) o apagado.
 */
export function reminderBlockers(s: Pick<ReminderStatusInfo, "flag" | "emailConfigured">, enabled: boolean) {
  return {
    flagOff: !s.flag,
    noEmail: !s.emailConfigured,
    disabled: !enabled,
    willSend: s.flag && s.emailConfigured && enabled,
  };
}

// Configuración → Recordatorios (PRD-27 · ADR-338): prender por tipo, la
// anticipación del turno, la hora de envío, el tope diario, las plantillas
// con variables y vista previa, y la bitácora con el estado de cada envío.
// Guarda con reminder_settings_save (dueño o encargado, feature
// recordatorios_auto, auditada). Sin la feature: candado y planes.
export function RemindersSettings() {
  const feature = useFeature("recordatorios_auto");
  const [upgrade, setUpgrade] = useState(false);
  const status = useReminderStatus(feature === true);

  if (feature === false || (status.data && !status.data.feature)) {
    return (
      <SettingsCard padded>
        <div className="flex flex-col items-start gap-3">
          <span className="grid h-10 w-10 place-items-center rounded-lg bg-muted text-muted-foreground">
            <Lock size={18} aria-hidden />
          </span>
          <div>
            <p className="font-semibold">Los recordatorios automáticos son del plan Pro</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Emails automáticos a tus clientes: el recordatorio del turno unas horas antes, el saludo de cumpleaños y un
              &quot;te extrañamos&quot; a quien hace tiempo no compra. Salen con el email de tu negocio y con link de baja.
            </p>
          </div>
          <Button onClick={() => setUpgrade(true)}>Ver planes</Button>
        </div>
        {upgrade && (
          <UpgradeModal
            open
            onOpenChange={(o) => !o && setUpgrade(false)}
            featureKey="recordatorios_auto"
            featureLabel="Recordatorios automáticos por email"
          />
        )}
      </SettingsCard>
    );
  }

  if (feature === undefined || status.isLoading) {
    return <SpinnerBlock className="py-12" label="Cargando los recordatorios" />;
  }
  if (status.error || !status.data) {
    return (
      <Callout tone="danger" icon={AlertTriangle} title="No pudimos cargar los recordatorios">
        Probá de nuevo en unos minutos.
      </Callout>
    );
  }
  return <RemindersForm status={status.data} />;
}

function RemindersForm({ status }: { status: ReminderStatusInfo }) {
  const { toast } = useToast();
  const save = useSaveReminderSettings();
  const canEdit = status.canEdit;
  const initial = status.settings ?? DEFAULT_SETTINGS;
  const [d, setD] = useState<ReminderSettings>(initial);
  const [txt, setTxt] = useState(toTxt(initial));
  const [tpls, setTpls] = useState<Record<ReminderKind, ReminderTemplate>>(() => draftTemplates(status));
  const [kind, setKind] = useState<ReminderKind>("appointment");

  useEffect(() => {
    const s = status.settings ?? DEFAULT_SETTINGS;
    setD(s);
    setTxt(toTxt(s));
    setTpls(draftTemplates(status));
  }, [status]);

  const draft: ReminderSettings = {
    ...d,
    appointment_hours_before: int(txt.appointment_hours_before),
    send_hour: int(txt.send_hour),
    winback_days: int(txt.winback_days),
    daily_cap: int(txt.daily_cap),
  };
  const errors = settingsErrors(draft);
  const tplInvalid = REMINDER_KINDS.some((k) => Object.keys(templateErrors(tpls[k])).length > 0);
  const valid = Object.keys(errors).length === 0 && !tplInvalid;
  const blockers = reminderBlockers(status, d.enabled);

  async function submit() {
    if (!valid) return;
    try {
      await save.mutateAsync({
        enabled: draft.enabled,
        appointments_enabled: draft.appointments_enabled,
        appointment_hours_before: draft.appointment_hours_before,
        birthdays_enabled: draft.birthdays_enabled,
        send_hour: draft.send_hour,
        winback_enabled: draft.winback_enabled,
        winback_days: draft.winback_days,
        daily_cap: draft.daily_cap,
        templates: templatesPayload(tpls, status.defaults),
      });
      toast({ title: "Recordatorios guardados.", variant: "success" });
    } catch (e) {
      toast({ title: reminderErrorMessage(e, "No se pudieron guardar los recordatorios."), variant: "error" });
    }
  }

  const numInput = (k: NumericSetting, label: string) => (
    <Input
      label={label}
      inputMode="numeric"
      value={txt[k]}
      onChange={(e) => setTxt((t) => ({ ...t, [k]: e.target.value }))}
      error={errors[k]}
      hint={errors[k] ? undefined : `De ${RANGES[k][0]} a ${RANGES[k][1]}`}
      disabled={!canEdit}
    />
  );

  return (
    <div className="space-y-4">
      {blockers.flagOff && (
        <Callout tone="warning" icon={AlertTriangle} title="El envío automático todavía no está habilitado para tu negocio">
          Podés dejar todo configurado. NinjaSoft habilita el envío de a poco; mientras tanto no sale ningún recordatorio.
        </Callout>
      )}
      {blockers.noEmail && (
        <Callout
          tone="warning"
          icon={Mail}
          title="Configurá el email de tu negocio"
          actions={
            <Link href={"/configuracion?seccion=email" as Route} className={buttonVariants({ variant: "secondary", size: "sm" })}>
              Configurar email
            </Link>
          }
        >
          Los recordatorios salen con el email de tu negocio (o el complemento de email de NinjaSoft), nunca con el email de
          la plataforma. Sin email configurado no se envía nada.
        </Callout>
      )}
      {!canEdit && (
        <Callout tone="neutral" icon={Lock}>
          Sólo el dueño o el encargado cambian los recordatorios. Podés ver cómo están configurados.
        </Callout>
      )}

      <SettingsCard title="Envío" icon={BellRing}>
        <SettingRow
          label="Recordatorios automáticos"
          description={
            blockers.willSend
              ? "Prendidos: salen solos según lo que elijas abajo."
              : "Apagados, o esperando lo que falta arriba. Nada sale hasta que todo esté listo."
          }
        >
          <Switch
            checked={d.enabled}
            onCheckedChange={(v) => setD((x) => ({ ...x, enabled: v }))}
            disabled={!canEdit}
            label="Recordatorios automáticos"
          />
        </SettingRow>
        <SettingRow label="Hora de envío" description="Cumpleaños y te extrañamos salen desde esta hora (Argentina).">
          {numInput("send_hour", "Hora (0 a 23)")}
        </SettingRow>
        <SettingRow label="Tope por día" description="Máximo de recordatorios por día. El resto sale al día siguiente si corresponde.">
          {numInput("daily_cap", "Recordatorios por día")}
        </SettingRow>
      </SettingsCard>

      <SettingsCard title="Qué recordar">
        <SettingRow label={KIND_LABEL.appointment} description={KIND_HINT.appointment}>
          <div className="space-y-3">
            <Switch
              checked={d.appointments_enabled}
              onCheckedChange={(v) => setD((x) => ({ ...x, appointments_enabled: v }))}
              disabled={!canEdit}
              label="Recordar turnos"
            />
            {d.appointments_enabled && numInput("appointment_hours_before", "Horas antes del turno")}
          </div>
        </SettingRow>
        <SettingRow label={KIND_LABEL.birthday} description={KIND_HINT.birthday}>
          <Switch
            checked={d.birthdays_enabled}
            onCheckedChange={(v) => setD((x) => ({ ...x, birthdays_enabled: v }))}
            disabled={!canEdit}
            label="Saludar cumpleaños"
          />
        </SettingRow>
        <SettingRow label={KIND_LABEL.winback} description={KIND_HINT.winback}>
          <div className="space-y-3">
            <Switch
              checked={d.winback_enabled}
              onCheckedChange={(v) => setD((x) => ({ ...x, winback_enabled: v }))}
              disabled={!canEdit}
              label="Avisar a quien no vuelve"
            />
            {d.winback_enabled && numInput("winback_days", "Días sin comprar")}
          </div>
        </SettingRow>
      </SettingsCard>

      <SettingsCard
        title="Plantillas"
        description="El texto de cada email. Las variables se completan con los datos de cada cliente."
        actions={
          <Segmented
            aria-label="Plantilla"
            value={kind}
            options={REMINDER_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
            onChange={setKind}
            size="sm"
            scrollOnMobile
          />
        }
        padded
      >
        <ReminderTemplateEditor
          key={kind}
          kind={kind}
          value={tpls[kind]}
          defaults={status.defaults[kind]}
          brand={status.brand}
          winbackDays={Number.isFinite(draft.winback_days) ? draft.winback_days : 60}
          disabled={!canEdit}
          onChange={(t) => setTpls((x) => ({ ...x, [kind]: t }))}
        />
      </SettingsCard>

      {canEdit && (
        <div className="flex justify-end">
          <Button loading={save.isPending} disabled={!valid} onClick={submit}>
            Guardar
          </Button>
        </div>
      )}

      <ReminderLogCard />
    </div>
  );
}

function draftTemplates(status: ReminderStatusInfo): Record<ReminderKind, ReminderTemplate> {
  const out = {} as Record<ReminderKind, ReminderTemplate>;
  for (const k of REMINDER_KINDS) out[k] = effectiveTemplate(k, status.settings?.templates, status.defaults);
  return out;
}

function ReminderLogCard() {
  const [filter, setFilter] = useState<LogFilter>("all");
  const [page, setPage] = useState(1);
  const log = useReminderLog({ status: filter === "all" ? null : filter, page, pageSize: PAGE_SIZE });
  const denied = log.error instanceof Error;

  return (
    <SettingsCard
      title="Bitácora"
      icon={History}
      description="Cada recordatorio con su estado. Un envío fallido no se reintenta, para no mandar dos veces el mismo email."
      actions={
        <Segmented
          aria-label="Estado"
          value={filter}
          options={LOG_FILTERS}
          onChange={(v) => {
            setFilter(v);
            setPage(1);
          }}
          size="sm"
          scrollOnMobile
        />
      }
    >
      <SettingsNotice>
        {denied ? (
          <p className="text-sm text-muted-foreground">No tenés permiso para ver la bitácora (hace falta ver clientes).</p>
        ) : (
          <>
            <ReminderLogList rows={log.data?.rows ?? []} loading={log.isLoading} />
            <Pagination
              page={page}
              pageSize={PAGE_SIZE}
              total={log.data?.total ?? 0}
              onPageChange={setPage}
              loading={log.isFetching}
              className="mt-3"
            />
          </>
        )}
      </SettingsNotice>
    </SettingsCard>
  );
}
