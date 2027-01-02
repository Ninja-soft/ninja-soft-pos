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
  renderPreviewDocument,
  sampleVars,
  templateErrors,
  unknownVars,
  type ReminderBrand,
  type ReminderKind,
  type ReminderTemplate,
} from "@/lib/reminders/templates";

// Editor de una plantilla de recordatorio (PRD-27 · ADR-338): asunto, mensaje,
// variables para insertar y vista previa con datos de ejemplo. La vista previa
// se arma con el mismo escape que el servidor (_reminder_render) y se muestra
// en un iframe con sandbox vacío (sin scripts, sin formularios, sin navegar):
// aunque alguien escriba HTML en la plantilla, se ve como texto.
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
    () => renderPreviewDocument(value.subject, value.body, sampleVars(kind, brand.name, winbackDays), brand),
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
          <iframe
            title={`Vista previa del email: ${KIND_LABEL[kind]}`}
            sandbox=""
            srcDoc={`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:12px;background:#f3f4f6">${preview.html}</body></html>`}
            className="mt-2 h-[380px] w-full rounded-md border-0 bg-white"
          />
        </div>
      </div>
    </div>
  );
}
