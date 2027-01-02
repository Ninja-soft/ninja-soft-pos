"use client";

// Comprobante con el QR interno de cobro (HW-06 · ADR-315): rollo de 58/80 mm
// para un cobro en espera o una venta pausada. La variable nueva de la
// plantilla es `posCode` (`NSP1:pc|ps:<uuid>`): escaneado en el POS abre ese
// cobro o retoma esa venta, siempre dentro del negocio activo. No es el QR de
// un proveedor de pago ni un comprobante fiscal.

import { useRef } from "react";
import { createPortal } from "react-dom";
import { Printer } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { LocalQr } from "@/components/pos/LocalQr";
import { encodePosCode, type PosCodeKind } from "@/lib/barcode/posCodes";
import { printTicketIsolated } from "@/lib/print/webPrint";
import { brandDisplayName } from "@/lib/branding/businessName";
import { formatCurrency, formatQty } from "@/lib/utils/format";
import { useTicketBranding } from "@/modules/tickets/hooks";

/** Comprobantes de cobro (la credencial del cliente tiene su propia tarjeta, HW-07). */
export type PosCodeTicketKind = Exclude<PosCodeKind, "customer">;

export interface PosCodeTicketData {
  kind: PosCodeTicketKind;
  id: string;
  /** Cliente, nombre o nota de la venta. */
  title: string | null;
  total: number;
  items: { name: string; qty: number; unit: string }[];
  createdAt: string;
  /** Vencimiento del cobro (o de la pausada a las 24 h). */
  expiresAt?: string | null;
}

const HEADING: Record<PosCodeTicketKind, string> = {
  pending_charge: "COBRO EN ESPERA",
  paused_sale: "VENTA PAUSADA",
};

function stamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" });
}

export function PosCodePrintable({
  data,
  businessName,
  paper = "80",
}: {
  data: PosCodeTicketData;
  businessName: string | null;
  paper?: "58" | "80";
}) {
  const code = encodePosCode(data.kind, data.id);
  return (
    <div
      data-testid="pos-code-printable"
      className={
        "mx-auto space-y-2 bg-white p-3 font-mono text-[12px] leading-snug text-black " +
        (paper === "58" ? "w-[52mm]" : "w-[72mm]")
      }
    >
      {businessName && <p className="text-center text-sm font-bold uppercase">{businessName}</p>}
      <p className="text-center text-base font-black tracking-widest">{HEADING[data.kind]}</p>
      <p className="text-center">{stamp(data.createdAt)}</p>
      {data.title && <p className="text-center">{data.title}</p>}
      <hr className="border-dashed border-black" />
      {data.items.length > 0 && (
        <ul className="space-y-0.5">
          {data.items.map((it, i) => (
            <li key={i} className="flex justify-between gap-2">
              <span className="min-w-0 break-words">{it.name}</span>
              <span className="shrink-0 tabular-nums">
                {formatQty(it.qty)} {it.unit}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="flex justify-between text-[14px] font-black">
        <span>Total</span>
        <span className="tabular-nums">{formatCurrency(data.total)}</span>
      </p>
      {data.expiresAt && <p className="text-center">Vence: {stamp(data.expiresAt)}</p>}
      <hr className="border-dashed border-black" />
      <div className="flex justify-center" data-pos-code={code}>
        <LocalQr value={code} label="QR del comprobante" size={paper === "58" ? 150 : 180} className="rounded-none border-0" />
      </div>
      <p className="text-center">
        {data.kind === "pending_charge"
          ? "Escanealo en la caja para ver este cobro."
          : "Escanealo en la caja para retomar esta venta."}
      </p>
      <p className="text-center text-[10px]">No válido como factura</p>
    </div>
  );
}

export function PosCodeTicketModal({
  data,
  onOpenChange,
  paper = "80",
}: {
  data: PosCodeTicketData | null;
  onOpenChange: (o: boolean) => void;
  paper?: "58" | "80";
}) {
  const { toast } = useToast();
  const printRef = useRef<HTMLDivElement>(null);
  const { data: branding } = useTicketBranding(data != null);
  const businessName = branding ? brandDisplayName(branding, "") || null : null;
  const portal = typeof document !== "undefined" ? document.body : null;

  function print() {
    if (!printTicketIsolated(printRef.current)) toast({ title: "No se pudo imprimir", variant: "error" });
  }

  return (
    <Modal
      open={data != null}
      onOpenChange={onOpenChange}
      title={data?.kind === "paused_sale" ? "Comprobante de venta pausada" : "Comprobante de cobro en espera"}
      description="Imprimilo y dáselo al cliente: al escanear el QR en la caja se abre este cobro."
      footer={
        <>
          <Button variant="secondary" className="h-11" onClick={() => onOpenChange(false)}>
            Listo
          </Button>
          <Button className="h-11" onClick={print}>
            <Printer size={16} aria-hidden /> Imprimir
          </Button>
        </>
      }
    >
      {data && (
        <div className="max-h-[55vh] overflow-auto rounded-xl bg-white p-2" data-testid="pos-code-preview">
          <PosCodePrintable data={data} businessName={businessName} paper={paper} />
        </div>
      )}
      {data &&
        portal &&
        createPortal(
          <div ref={printRef} aria-hidden className="pointer-events-none fixed -left-[9999px] top-0">
            <div className="ticket-print">
              <div data-invoice-ticket="" data-paper={paper} className="bg-white">
                <PosCodePrintable data={data} businessName={businessName} paper={paper} />
              </div>
            </div>
          </div>,
          portal,
        )}
    </Modal>
  );
}

/** Datos del comprobante de una venta pausada. */
export function pausedTicketData(s: {
  id: string;
  label: string | null;
  customer_name: string | null;
  total: number;
  paused_at: string;
  expires_at?: string | null;
  cart: { lines: { name: string; quantity: number; unit?: string | null }[] };
}): PosCodeTicketData {
  return {
    kind: "paused_sale",
    id: s.id,
    title: (s.label ?? "").trim() || (s.customer_name ?? "").trim() || null,
    total: s.total,
    items: s.cart.lines.map((l) => ({ name: l.name, qty: l.quantity, unit: l.unit ?? "un" })),
    createdAt: s.paused_at,
    expiresAt: s.expires_at ?? null,
  };
}

/** Datos del comprobante de un cobro en espera. */
export function pendingTicketData(c: {
  id: string;
  customer_name: string | null;
  amount: number;
  created_at: string;
  expires_at: string | null;
  lines: { name: string; quantity: number; unit?: string | null; variant?: string | null }[];
}): PosCodeTicketData {
  return {
    kind: "pending_charge",
    id: c.id,
    title: (c.customer_name ?? "").trim() || null,
    total: c.amount,
    items: c.lines.map((l) => ({
      name: l.variant ? `${l.name} (${l.variant})` : l.name,
      qty: l.quantity,
      unit: l.unit ?? "un",
    })),
    createdAt: c.created_at,
    expiresAt: c.expires_at,
  };
}
