"use client";

// Comprobante de seña de una reserva (PRD-14 · ADR-304): rollo de 58/80 mm
// con la reserva, los productos, la seña cobrada, el saldo a pagar y el
// vencimiento. El código de retiro va sólo en la impresión que se hace al
// reservar (el servidor lo devuelve una vez). No es comprobante fiscal: la
// factura sale por el total al cobrar el saldo (ADR-302).

import { formatCurrency, formatQty } from "@/lib/utils/format";
import { RESERVATION_DEPOSIT_METHODS, formatSenaDate, type ReservationDepositMethod } from "@/lib/stock/reservationDeposits";

export interface ReservationDepositTicketData {
  businessName: string;
  storeName: string | null;
  number: number;
  customerName: string;
  customerDoc: string | null;
  items: { name: string; qty: number; unit: string }[];
  total: number;
  /** Seña cobrada (suma de las señas retenidas). */
  deposit: number;
  method: ReservationDepositMethod | null;
  expiresAt: string;
  createdAt: string;
  pickupCode?: string | null;
}

export function ReservationDepositPrintable({
  data,
  paper = "80",
  standalone = true,
}: {
  data: ReservationDepositTicketData;
  paper?: "58" | "80";
  standalone?: boolean;
}) {
  const balance = Math.max(0, Math.round((data.total - data.deposit) * 100) / 100);
  const method = RESERVATION_DEPOSIT_METHODS.find((m) => m.value === data.method)?.label ?? null;
  return (
    <div
      data-invoice-ticket={standalone ? "" : undefined}
      data-paper={standalone ? paper : undefined}
      data-testid="reservation-deposit-printable"
      className={
        "mx-auto space-y-2 bg-white p-3 font-mono text-[12px] leading-snug text-black " +
        (paper === "58" ? "w-[52mm]" : "w-[72mm]")
      }
    >
      <p className="text-center text-sm font-bold uppercase">{data.businessName}</p>
      {data.storeName && <p className="text-center">{data.storeName}</p>}
      <p className="text-center text-base font-black tracking-widest">COMPROBANTE DE SEÑA</p>
      <p className="text-center">Reserva #{data.number}</p>
      <p className="text-center">{formatSenaDate(data.createdAt)}</p>
      <hr className="border-dashed border-black" />
      <p>
        Cliente: {data.customerName}
        {data.customerDoc ? ` · Doc. ${data.customerDoc}` : ""}
      </p>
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
      <hr className="border-dashed border-black" />
      <p className="flex justify-between">
        <span>Total de la reserva</span>
        <span className="tabular-nums">{formatCurrency(data.total)}</span>
      </p>
      <p className="flex justify-between font-bold">
        <span>Seña{method ? ` (${method})` : ""}</span>
        <span className="tabular-nums">{formatCurrency(data.deposit)}</span>
      </p>
      <p className="flex justify-between text-[14px] font-black">
        <span>Saldo a pagar</span>
        <span className="tabular-nums">{formatCurrency(balance)}</span>
      </p>
      <p className="text-center">Vence: {formatSenaDate(data.expiresAt)}</p>
      {data.pickupCode && (
        <>
          <hr className="border-dashed border-black" />
          <p className="text-center">Código de retiro</p>
          <p className="text-center text-2xl font-black tracking-[0.3em]" data-testid="reservation-pickup-code">
            {data.pickupCode}
          </p>
        </>
      )}
      <hr className="border-dashed border-black" />
      <p className="text-center">Presentá este comprobante y el código al retirar. El saldo se paga al retirar.</p>
      <p className="text-center text-[10px]">No válido como factura</p>
    </div>
  );
}
