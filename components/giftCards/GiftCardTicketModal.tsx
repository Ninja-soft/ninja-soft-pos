"use client";

// PRD-09 (ADR-301): imprimir las gift cards de una venta. Una tarjeta por
// unidad vendida (ADR-296), en el rollo del ticket (impresión del navegador,
// que también sale por la térmica con su driver) o en PDF.
//
// El código sólo vive acá: se pide al abrir (sin caché), no va a la consola ni
// a la cola ESC/POS (que persiste el trabajo en el equipo), y la dedicatoria
// se edita antes de imprimir sin guardarse en la base.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Printer } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import { printTicketIsolated } from "@/lib/print/webPrint";
import { downloadInvoicePdf } from "@/lib/invoices/exportPdf";
import { takePendingDedication } from "@/lib/giftCards/code";
import { usePrintableGiftCards } from "@/modules/giftCards/hooks";
import { GiftCardPrintable } from "./GiftCardPrintable";

export function GiftCardTicketModal({
  open,
  onOpenChange,
  saleId,
  saleLabel,
  businessName,
  paper = "80",
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  saleId: string | null;
  saleLabel: string;
  businessName: string;
  paper?: "58" | "80";
}) {
  const { toast } = useToast();
  const printRef = useRef<HTMLDivElement>(null);
  const cards = usePrintableGiftCards(saleId, open);
  const [to, setTo] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  // La dedicatoria que anotó el POS al sumar la gift card (una sola vez).
  useEffect(() => {
    if (!open) return;
    const d = takePendingDedication();
    setTo(d?.to ?? "");
    setMessage(d?.message ?? "");
  }, [open, saleId]);

  const rows = (cards.data ?? []).filter((c) => c.status !== "void");
  const dedication = { to, message };
  const portal = typeof document !== "undefined" ? document.body : null;

  const roll = (
    <div data-invoice-ticket="" data-paper={paper} className="space-y-4 bg-white">
      {rows.map((c, i) => (
        <GiftCardPrintable
          key={c.id}
          standalone={false}
          businessName={businessName}
          code={c.code}
          amount={c.amount}
          expiresAt={c.expires_at}
          dedication={dedication}
          ofLabel={rows.length > 1 ? `${i + 1} de ${rows.length}` : null}
          paper={paper}
        />
      ))}
    </div>
  );

  function print() {
    if (!printTicketIsolated(printRef.current)) toast({ title: "No se pudo imprimir", variant: "error" });
  }

  async function pdf() {
    const node = printRef.current;
    if (!node) return;
    setBusy(true);
    try {
      await downloadInvoicePdf(node, `gift-card-${saleLabel.replace(/\W+/g, "") || "venta"}.pdf`);
    } catch {
      toast({ title: "No se pudo generar el PDF", variant: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Gift cards de la venta"
      description={`Venta ${saleLabel}. Imprimila y entregala: el código es lo que se canjea.`}
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Input
            label="Para (opcional)"
            value={to}
            maxLength={60}
            onChange={(e) => setTo(e.target.value)}
            placeholder="Nombre de quien la recibe"
          />
          <Input
            label="Mensaje (opcional)"
            value={message}
            maxLength={140}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="¡Feliz cumpleaños!"
          />
        </div>
        <p className="text-xs text-muted-foreground">
          La dedicatoria sólo va impresa en la tarjeta: no se guarda.
        </p>

        {cards.isLoading ? (
          <p className="rounded-xl bg-muted px-3 py-6 text-center text-sm text-muted-foreground">Cargando gift cards…</p>
        ) : cards.isError ? (
          <p className="rounded-xl bg-danger/10 px-3 py-6 text-center text-sm text-danger">
            No se pudieron cargar las gift cards de esta venta.
          </p>
        ) : rows.length === 0 ? (
          <p className="rounded-xl bg-muted px-3 py-6 text-center text-sm text-muted-foreground">
            Esta venta no tiene gift cards para imprimir.
          </p>
        ) : (
          <div className="max-h-[55vh] overflow-auto rounded-xl bg-white p-2" data-testid="gift-card-preview">
            {roll}
          </div>
        )}

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="secondary" className="h-11" onClick={() => onOpenChange(false)}>
            Cerrar
          </Button>
          <Button variant="secondary" className="h-11" onClick={pdf} loading={busy} disabled={rows.length === 0}>
            <Download size={16} aria-hidden /> PDF
          </Button>
          <Button className="h-11" onClick={print} disabled={rows.length === 0}>
            <Printer size={16} aria-hidden /> Imprimir
          </Button>
        </div>

        {open &&
          portal &&
          rows.length > 0 &&
          createPortal(
            <div ref={printRef} aria-hidden className="pointer-events-none fixed -left-[9999px] top-0">
              <div className="ticket-print">{roll}</div>
            </div>,
            portal,
          )}
      </div>
    </Modal>
  );
}
