"use client";

import { useMemo, useRef, useState } from "react";
import { Eye, RotateCcw } from "lucide-react";
import { Input } from "@/components/ui/Input";
import { cn } from "@/lib/utils/cn";
import {
  BODY_MAX,
  KIND_LABEL,
  KIND_VARS,
  SUBJECT_MAX,
  previewModel,
  sampleVars,
  templateErrors,
  unknownVars,
  type ReminderBrand,
  type ReminderKind,
  type ReminderTemplate,
} from "@/lib/reminders/templates";

// Editor de una plantilla de recordatorio (PRD-27 · ADR-338): asunto, mensaje,
// variables para insertar y vista previa con datos de ejemplo. La vista previa
// replica el armado de _reminder_render (marca, cuerpo, pie de baja) con nodos
// de texto de React: nada se inyecta como HTML, así que lo que se escriba en la
// plantilla (también etiquetas) se ve como texto, igual que en el email real,
// donde el servidor lo escapa. Sin iframe ni dangerouslySetInnerHTML.
export function ReminderTemplateEditor({
  kind,
  value,
  defaults,
  brand,
  winbackDays,
  disabled,
  onChange,
}: {
  kind: ReminderKind;
  value: ReminderTemplate;
  defaults: ReminderTemplate;
  brand: ReminderBrand;
  winbackDays: number;
  disabled?: boolean;
  onChange: (t: ReminderTemplate) => void;
}) {
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [showPreview, setShowPreview] = useState(true);
  const errors = templateErrors(value);
  const unknown = unknownVars(kind, `${value.subject}\n${value.body}`);
  const isDefault = value.subject.trim() === defaults.subject.trim() && value.body.trim() === defaults.body.trim();

  const preview = useMemo(
    () => previewModel(value.subject, value.body, sampleVars(kind, brand.name, winbackDays), brand),
    [value.subject, value.body, kind, brand, winbackDays],
  );

  // Inserta la variable donde está el cursor del mensaje (o al final).
  const insertVar = (key: string) => {
    const token = `{{${key}}}`;
    const el = bodyRef.current;
    const start = el?.selectionStart ?? value.body.length;
    const end = el?.selectionEnd ?? value.body.length;
    const body = value.body.slice(0, start) + token + value.body.slice(end);
    onChange({ ...value, body });
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const bodyId = `reminder-body-${kind}`;

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <div className="min-w-0 space-y-3">
        <Input
          label="Asunto"
          value={value.subject}
          maxLength={SUBJECT_MAX}
          onChange={(e) => onChange({ ...value, subject: e.target.value })}
          error={errors.subject}
          disabled={disabled}
        />
        <div>
          <label htmlFor={bodyId} className="mb-1.5 block text-sm font-medium text-foreground">
            Mensaje
          </label>
          <textarea
            id={bodyId}
            ref={bodyRef}
            value={value.body}
            maxLength={BODY_MAX}
            rows={8}
            disabled={disabled}
            aria-invalid={Boolean(errors.body)}
            onChange={(e) => onChange({ ...value, body: e.target.value })}
            className="min-h-[160px] w-full rounded-lg border border-border bg-background/40 px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-[color-mix(in_srgb,var(--foreground)_30%,transparent)] disabled:opacity-60"
          />
          <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className={cn(errors.body && "text-danger")}>{errors.body ?? "El pie con el link de baja se agrega siempre."}</span>
            <span className="tabular-nums">
              {value.body.length} / {BODY_MAX}
            </span>
          </div>
        </div>

        <div>
          <p className="text-xs font-medium text-muted-foreground">Insertar variable</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {KIND_VARS[kind].map((v) => (
              <button
                key={v.key}
                type="button"
                disabled={disabled}
                onClick={() => insertVar(v.key)}
                title={v.label}
                className="min-h-[36px] rounded-lg bg-muted px-2.5 font-mono text-xs text-foreground transition hover:bg-muted/70 disabled:opacity-50"
              >
                {`{{${v.key}}}`}
              </button>
            ))}
          </div>
          {unknown.length > 0 && (
            <p className="mt-2 text-xs text-warning" role="status">
              {unknown.map((u) => `{{${u}}}`).join(", ")} no se completa en este tipo: se enviaría tal cual.
            </p>
          )}
        </div>

        <div className="flex flex-wrap gap-3 text-sm">
          {!isDefault && !disabled && (
            <button
              type="button"
              onClick={() => onChange({ ...defaults })}
              className="inline-flex min-h-[36px] items-center gap-1.5 font-semibold text-ninja-flameSoft hover:underline"
            >
              <RotateCcw size={14} aria-hidden /> Volver al texto original
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowPreview((v) => !v)}
            className="inline-flex min-h-[36px] items-center gap-1.5 font-semibold text-muted-foreground hover:text-foreground lg:hidden"
            aria-expanded={showPreview}
          >
            <Eye size={14} aria-hidden /> {showPreview ? "Ocultar vista previa" : "Ver vista previa"}
          </button>
        </div>
      </div>

      <div className={cn("min-w-0", !showPreview && "hidden lg:block")}>
        <p className="text-xs font-medium text-muted-foreground">Vista previa con datos de ejemplo</p>
        <div className="mt-1.5 rounded-lg bg-muted/40 p-3">
          <p className="truncate text-sm">
            <span className="text-muted-foreground">Asunto: </span>
            <span className="font-medium" data-testid="reminder-preview-subject">
              {preview.subject}
            </span>
          </p>
          <div
            data-testid="reminder-preview"
            aria-label={`Vista previa del email: ${KIND_LABEL[kind]}`}
            role="region"
            className="mt-2 overflow-hidden rounded-xl border border-[#e5e7eb] bg-white font-sans text-[#111827]"
          >
            <div className="px-5 py-4 text-center" style={{ background: preview.accent }}>
              {preview.logoUrl && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={preview.logoUrl} alt={preview.name} className="mx-auto max-h-12" />
              )}
              <div className="mt-2 text-base font-bold text-white">{preview.name}</div>
            </div>
            <div className="whitespace-pre-wrap break-words px-5 py-5 text-[15px] leading-relaxed" data-testid="reminder-preview-body">
              {preview.bodyText}
            </div>
            <div className="border-t border-[#f1f5f9] px-5 py-3 text-xs text-[#6b7280]">
              Recibís este email porque sos cliente de {preview.name}.{" "}
              <span className="underline">No quiero recibir más recordatorios</span>
            </div>
            <div className="bg-[#09051C] px-3 py-3 text-center text-[11px] text-[#9ca3af]">Enviado con NinjaPos</div>
          </div>
        </div>
      </div>
    </div>
  );
}
