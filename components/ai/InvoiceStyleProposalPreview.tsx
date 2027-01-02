"use client";

// Vista previa de la propuesta de diseño de comprobante que armó la IA
// (PLT-02 · H88 · ADR-321). La hoja se arma con el diseño aplicable con el
// plan actual (lo bloqueado vuelve a lo guardado) y debajo se lista el cambio
// campo a campo, con candado en lo que el plan no incluye.
//
// PLT-03 (ADR-322): con `onApply` aparecen Aplicar y Descartar. Aplicar sólo
// con un click explícito; la Edge verifica firma, vencimiento y un solo uso y
// escribe con el cliente del usuario. Vencida → Aplicar deshabilitado.
// Descartar sólo oculta los botones (no escribe nada).
import { useEffect, useMemo, useState } from "react";
import { Check, Lock, ReceiptText } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { InvoicePreview } from "@/components/invoices/InvoicePreview";
import { docOptions } from "@/lib/invoices/fromTicket";
import { previewBrand, sampleInvoice } from "@/lib/invoices/samples";
import { resolveInvoiceStyle, type InvoiceStyleSettings } from "@/lib/invoices/style";
import {
  INVOICE_STYLE_FIELD_LABEL,
  proposalExpired,
  type PendingInvoiceStyleAction,
} from "@/lib/invoices/aiProposal";
import type { SampleBrand } from "@/lib/tickets/sample";

const FEATURE_LABEL: Record<string, string> = {
  tickets_pro: "Pide Personalización de comprobantes",
  comprobantes_sin_sello: "Pide Comprobantes sin sello",
};

function valueText(v: unknown): string {
  if (v === true) return "Sí";
  if (v === false) return "No";
  if (v === null || v === undefined || v === "") return "(vacío)";
  return String(v);
}

/** Diseño que quedaría con el plan actual: lo bloqueado vuelve a lo guardado. */
export function applicableStyle(action: PendingInvoiceStyleAction): InvoiceStyleSettings {
  const out = { ...action.preview.proposal } as Record<string, unknown>;
  for (const d of action.preview.diff) if (d.blocked) out[d.field] = d.from;
  return out as unknown as InvoiceStyleSettings;
}

type Status = "idle" | "applying" | "applied" | "discarded";

/** Se vuelve true cuando vence la propuesta (sin `now` fijo, se programa un timer). */
function useExpired(expiresAt: string, fixedNow: number | undefined): boolean {
  const [tick, setTick] = useState(0);
  const now = fixedNow ?? Date.now();
  const expired = proposalExpired({ expires_at: expiresAt }, now);
  useEffect(() => {
    if (fixedNow !== undefined || expired) return;
    const ms = Date.parse(expiresAt) - Date.now();
    const t = setTimeout(() => setTick((n) => n + 1), Math.min(Math.max(ms, 0) + 50, 2_147_483_647));
    return () => clearTimeout(t);
  }, [expiresAt, fixedNow, expired, tick]);
  return expired;
}

export function InvoiceStyleProposalPreview({
  action,
  now,
  onApply,
  onDiscard,
}: {
  action: PendingInvoiceStyleAction;
  now?: number;
  /** PLT-03: aplica la propuesta (Edge ai_assistant · apply_pending_action). */
  onApply?: (action: PendingInvoiceStyleAction) => Promise<unknown>;
  onDiscard?: () => void;
}) {
  const [status, setStatus] = useState<Status>("idle");
  const preview = useMemo(() => {
    const b = action.preview.brand;
    const brand = previewBrand(
      b ? ({ logo_url: b.logo_url, accent: b.accent } as SampleBrand) : null,
      "B",
    );
    const style = resolveInvoiceStyle(applicableStyle(action), brand, { pro: true, unbranded: true });
    return { style, doc: sampleInvoice("B", brand, docOptions(style)) };
  }, [action]);

  const expired = useExpired(action.expires_at, now);
  const { diff, blocked_fields: blocked, adjusted } = action.preview;
  const applicable = Object.keys(action.patch).length > 0;

  async function apply() {
    if (!onApply || expired || status !== "idle") return;
    setStatus("applying");
    try {
      await onApply(action);
      setStatus("applied");
    } catch {
      setStatus("idle");
    }
  }

  const badge =
    status === "applied"
      ? { tone: "success" as const, text: "Aplicada" }
      : status === "discarded"
        ? { tone: "neutral" as const, text: "Descartada" }
        : expired
          ? { tone: "neutral" as const, text: "Vencida" }
          : { tone: "info" as const, text: "Sin aplicar" };

  return (
    <section
      aria-label="Propuesta de diseño de comprobante"
      className="mt-2 rounded-lg border border-border bg-card p-3 text-card-foreground"
    >
      <header className="mb-2 flex flex-wrap items-center gap-2">
        <ReceiptText size={16} className="text-primary" aria-hidden />
        <h3 className="text-sm font-semibold">Propuesta de diseño</h3>
        <Badge tone={badge.tone}>{badge.text}</Badge>
      </header>

      <InvoicePreview doc={preview.doc} style={preview.style} format="a4" maxA4={360} />

      {diff.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">La propuesta es igual al diseño que ya tenés.</p>
      ) : (
        <ul className="mt-3 space-y-1 text-xs" aria-label="Cambios propuestos">
          {diff.map((d) => (
            <li key={d.field} className="flex flex-wrap items-center gap-1.5" data-blocked={d.blocked || undefined}>
              {d.blocked && <Lock size={11} className="text-warning" aria-label="Bloqueado por el plan" />}
              <span className="font-medium">{INVOICE_STYLE_FIELD_LABEL[d.field] ?? d.field}:</span>
              <span className="text-muted-foreground">{valueText(d.from)}</span>
              <span aria-hidden>→</span>
              <span>{valueText(d.to)}</span>
              {d.blocked && d.feature && <span className="text-warning">({FEATURE_LABEL[d.feature]})</span>}
            </li>
          ))}
        </ul>
      )}

      {adjusted.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-[11px] text-muted-foreground" aria-label="Ajustes">
          {adjusted.map((a, i) => (
            <li key={`${a.field}-${i}`}>
              Ajusté {a.field}: {a.reason}.
            </li>
          ))}
        </ul>
      )}

      <p className="mt-2 text-[11px] text-muted-foreground">
        {blocked.length > 0
          ? "La vista previa muestra lo que entra en tu plan; lo marcado con candado necesita un plan superior. "
          : ""}
        {status === "applied"
          ? "Listo: el diseño ya quedó en tus comprobantes."
          : "Todavía no se cambió nada en tus comprobantes."}
      </p>

      {onApply && (status === "idle" || status === "applying") && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={apply}
            loading={status === "applying"}
            disabled={expired || !applicable}
          >
            <Check size={14} aria-hidden />
            Aplicar
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={status === "applying"}
            onClick={() => {
              setStatus("discarded");
              onDiscard?.();
            }}
          >
            Descartar
          </Button>
          {expired && (
            <span className="text-[11px] text-muted-foreground">Venció: pedile al asistente una nueva.</span>
          )}
          {!expired && !applicable && (
            <span className="text-[11px] text-muted-foreground">Nada de esto entra en tu plan actual.</span>
          )}
        </div>
      )}
    </section>
  );
}
InvoiceStyleProposalPreview.displayName = "InvoiceStyleProposalPreview";
