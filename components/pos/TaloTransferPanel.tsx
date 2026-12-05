"use client";

// Talo (ADR-175): datos de la transferencia en el cobro del POS. El CVU y el
// alias son únicos de esta venta: se muestran grandes y copiables para que el
// cliente los dicte o los copie, junto al total exacto. Si llegó menos plata
// (UNDERPAID) avisa cuánto falta; la venta no se cierra hasta completar.
import { useState } from "react";
import { AlertTriangle, Check, Copy } from "lucide-react";
import { Callout } from "@/components/ui/Callout";
import { useToast } from "@/components/ui/Toast";
import { formatCurrency } from "@/lib/utils/format";
import { formatCvu, taloWaitingNote } from "@/lib/payments/talo";
import type { TaloStatus } from "@/modules/pos/api";

// El número nunca se corta en dos líneas: la tarjeta es un contenedor y la
// letra se achica con su ancho (cqi) hasta que entra. 27 caracteres del CVU
// agrupado ≈ 16,2em en monoespaciada → 5,8cqi deja margen.
function CopyRow({
  label,
  value,
  display,
  hero = false,
}: {
  label: string;
  value: string;
  display: string;
  hero?: boolean;
}) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      toast({ title: `${label} copiado`, variant: "success" });
    } catch {
      toast({ title: `No se pudo copiar el ${label}`, variant: "error" });
    }
  }
  return (
    <button
      type="button"
      onClick={() => void copy()}
      className={`group block w-full rounded-xl px-4 py-3 text-left transition [container-type:inline-size] ${
        hero ? "bg-fg-6 ring-1 ring-primary/40 hover:bg-fg-10" : "bg-fg-4 hover:bg-fg-6"
      }`}
      aria-label={`Copiar ${label}`}
    >
      <span className="flex items-center justify-between gap-3">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</span>
        <span className="flex shrink-0 items-center gap-1 text-xs font-semibold text-muted-foreground group-hover:text-foreground">
          {copied ? <Check size={14} aria-hidden className="text-success" /> : <Copy size={14} aria-hidden />}
          {copied ? "Copiado" : "Copiar"}
        </span>
      </span>
      <span
        className={`mt-1 block whitespace-nowrap font-mono font-bold tabular-nums leading-tight ${
          hero ? "text-[clamp(0.95rem,5.8cqi,1.75rem)] text-foreground" : "truncate text-[clamp(0.9rem,4.6cqi,1.25rem)]"
        }`}
      >
        {display}
      </span>
    </button>
  );
}

export function TaloTransferPanel({
  cvu,
  alias,
  amount,
  status,
}: {
  cvu: string | null;
  alias: string | null;
  amount: number;
  status: TaloStatus | null | undefined;
}) {
  const note = taloWaitingNote(status);
  return (
    <div className="space-y-2.5">
      <p className="text-sm text-muted-foreground">
        El cliente transfiere exactamente {formatCurrency(amount)} desde su banco o billetera a estos datos, que son
        sólo de esta venta. La pantalla se actualiza sola cuando llega la plata.
      </p>
      {cvu && <CopyRow label="CVU" value={cvu} display={formatCvu(cvu)} hero />}
      {/* En sandbox Talo devuelve como alias el mismo número del CVU: no se repite. */}
      {alias && (!cvu || alias.replace(/\D/g, "") !== cvu.replace(/\D/g, "")) && (
        <CopyRow label="Alias" value={alias} display={alias} />
      )}
      {!cvu && !alias && (
        <p className="text-sm text-muted-foreground">El cliente ve el CVU y el alias al abrir el link o escanear el QR.</p>
      )}
      {note && (
        <Callout tone={note.tone} icon={AlertTriangle} title={note.title}>
          {note.text}
        </Callout>
      )}
    </div>
  );
}
TaloTransferPanel.displayName = "TaloTransferPanel";
