"use client";

// Tarjeta imprimible de una gift card (PRD-09 · ADR-301): rollo de 58/80 mm
// con el monto, el código en Code 128 y en texto, el vencimiento y la
// dedicatoria opcional. Es el ÚNICO lugar de la UI donde se ve el código
// completo. No es comprobante fiscal.

import { useMemo } from "react";
import { code128Svg, isCode128B } from "@/lib/barcode/code128";
import { formatCurrency } from "@/lib/utils/format";
import { giftCardExpiry, type GiftCardDedication } from "@/lib/giftCards/code";

export interface GiftCardPrintableProps {
  businessName: string;
  code: string;
  amount: number;
  expiresAt: string | null;
  dedication?: GiftCardDedication | null;
  /** "3 de 5" cuando la venta emitió varias. */
  ofLabel?: string | null;
  paper?: "58" | "80";
  /**
   * Raíz propia del PDF (data-invoice-ticket). En false la marca la pone el
   * contenedor que junta varias tarjetas en un mismo rollo.
   */
  standalone?: boolean;
}

export function GiftCardPrintable({
  businessName,
  code,
  amount,
  expiresAt,
  dedication,
  ofLabel,
  paper = "80",
  standalone = true,
}: GiftCardPrintableProps) {
  // SVG como data URI: lo imprime el navegador y lo captura el PDF (html2canvas).
  const barcode = useMemo(() => {
    if (!isCode128B(code)) return null;
    const svg = code128Svg(code, { width: 60, height: 14 });
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }, [code]);
  const to = dedication?.to?.trim();
  const message = dedication?.message?.trim();

  return (
    <div
      data-invoice-ticket={standalone ? "" : undefined}
      data-paper={standalone ? paper : undefined}
      data-testid="gift-card-printable"
      className={
        "mx-auto space-y-2 bg-white p-3 font-mono text-[12px] leading-snug text-black " +
        (paper === "58" ? "w-[52mm]" : "w-[72mm]")
      }
    >
      <p className="text-center text-sm font-bold uppercase">{businessName}</p>
      <p className="text-center text-base font-black tracking-widest">GIFT CARD</p>
      {ofLabel && <p className="text-center text-[11px]">{ofLabel}</p>}
      <hr className="border-dashed border-black" />
      {to && <p className="text-center">Para: {to}</p>}
      {message && <p className="whitespace-pre-line break-words text-center italic">“{message}”</p>}
      <p className="text-center text-2xl font-black">{formatCurrency(amount)}</p>
      {barcode && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={barcode} alt="" aria-hidden className="mx-auto h-[14mm] w-[60mm] max-w-full" />
      )}
      <p className="text-center text-[13px] font-bold tracking-wider" data-testid="gift-card-code">
        {code}
      </p>
      <p className="text-center">Vence: {giftCardExpiry(expiresAt)}</p>
      <hr className="border-dashed border-black" />
      <p className="text-center">Presentala al pagar: se canjea por su monto como saldo a favor.</p>
      <p className="text-center">Guardala como dinero: quien tenga el código la puede usar.</p>
      <p className="text-center text-[10px]">No válido como factura</p>
    </div>
  );
}
