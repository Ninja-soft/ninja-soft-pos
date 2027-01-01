"use client";

// Comprobante de seña (PRD-14 · ADR-304): vista previa e impresión por el
// navegador (sale por la térmica con su driver) o PDF. Al reservar se abre con
// el código de retiro, que se ve UNA vez; reimpreso desde Reservas no lo lleva.

import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Printer } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { printTicketIsolated } from "@/lib/print/webPrint";
import { downloadInvoicePdf } from "@/lib/invoices/exportPdf";
import { ReservationDepositPrintable, type ReservationDepositTicketData } from "./ReservationDepositPrintable";

export function ReservationDepositTicketModal({
  data,
  onOpenChange,
  title,
  description,
  paper = "80",
}: {
  data: ReservationDepositTicketData | null;
  onOpenChange: (o: boolean) => void;
  title?: string;
  description?: string;
  paper?: "58" | "80";
}) {
  const { toast } = useToast();
  const printRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const portal = typeof document !== "undefined" ? document.body : null;

  function print() {
    if (!printTicketIsolated(printRef.current)) toast({ title: "No se pudo imprimir", variant: "error" });
  }

  async function pdf() {
    const node = printRef.current;
    if (!node || !data) return;
    setBusy(true);
    try {
      await downloadInvoicePdf(node, `sena-reserva-${data.number}.pdf`);
    } catch {
      toast({ title: "No se pudo generar el PDF", variant: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={data != null}
      onOpenChange={onOpenChange}
      title={title ?? (data ? `Comprobante de seña · Reserva #${data.number}` : "Comprobante de seña")}
      description={description}
      footer={
        <>
          <Button variant="secondary" className="h-11" onClick={() => onOpenChange(false)}>
            Listo
          </Button>
          <Button variant="secondary" className="h-11" onClick={pdf} loading={busy}>
            <Download size={16} aria-hidden /> PDF
          </Button>
          <Button className="h-11" onClick={print}>
            <Printer size={16} aria-hidden /> Imprimir
          </Button>
        </>
      }
    >
      {data && (
        <div className="space-y-3">
          {data.pickupCode && (
            <div className="rounded-lg bg-muted p-3 text-center">
              <p className="text-sm text-muted-foreground">Código de retiro: pasáselo al cliente, se ve una sola vez.</p>
              <p className="mt-1 font-mono text-3xl font-bold tracking-[0.3em] tabular-nums" data-testid="reservation-created-code">
                {data.pickupCode}
              </p>
            </div>
          )}
          <div className="max-h-[50vh] overflow-auto rounded-xl bg-white p-2" data-testid="reservation-deposit-preview">
            <ReservationDepositPrintable data={data} paper={paper} standalone={false} />
          </div>
        </div>
      )}
      {data &&
        portal &&
        createPortal(
          <div ref={printRef} aria-hidden className="pointer-events-none fixed -left-[9999px] top-0">
            <div className="ticket-print">
              <div data-invoice-ticket="" data-paper={paper} className="bg-white">
                <ReservationDepositPrintable data={data} paper={paper} standalone={false} />
              </div>
            </div>
          </div>,
          portal,
        )}
    </Modal>
  );
}
