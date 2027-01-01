"use client";

// Vista previa de la propuesta de diseño de comprobante que armó la IA
// (PLT-02 · H88 · ADR-321). SOLO MUESTRA: no hay botones de aplicar (eso es
// PLT-03). La hoja se arma con el diseño aplicable con el plan actual (lo
// bloqueado vuelve a lo guardado) y debajo se lista el cambio campo a campo,
// con candado en lo que el plan no incluye.
import { useMemo } from "react";
import { Lock, ReceiptText } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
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

export function InvoiceStyleProposalPreview({
  action,
  now = Date.now(),
}: {
  action: PendingInvoiceStyleAction;
  now?: number;
}) {
  const preview = useMemo(() => {
    const b = action.preview.brand;
    const brand = previewBrand(
      b ? ({ logo_url: b.logo_url, accent: b.accent } as SampleBrand) : null,
      "B",
    );
    const style = resolveInvoiceStyle(applicableStyle(action), brand, { pro: true, unbranded: true });
    return { style, doc: sampleInvoice("B", brand, docOptions(style)) };
  }, [action]);

  const expired = proposalExpired(action, now);
  const { diff, blocked_fields: blocked, adjusted } = action.preview;

  return (
    <section
      aria-label="Propuesta de diseño de comprobante"
      className="mt-2 rounded-lg border border-border bg-card p-3 text-card-foreground"
    >
      <header className="mb-2 flex flex-wrap items-center gap-2">
        <ReceiptText size={16} className="text-primary" aria-hidden />
        <h3 className="text-sm font-semibold">Propuesta de diseño</h3>
        <Badge tone={expired ? "neutral" : "info"}>{expired ? "Vencida" : "Sin aplicar"}</Badge>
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
        Todavía no se cambió nada en tus comprobantes.
      </p>
    </section>
  );
}
InvoiceStyleProposalPreview.displayName = "InvoiceStyleProposalPreview";
