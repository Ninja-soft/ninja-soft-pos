"use client";

// "Reservar con seña" desde la hoja de cobro (PRD-14 · ADR-304). El carrito
// se aparta para el cliente y la seña entra a la caja en UNA transacción
// (stock_reservation_create_with_deposit, ADR-299): si falla una, no queda la
// otra. El saldo se cobra otro día desde Reservas → "Cobrar saldo", con la
// seña precargada como pago 'sena' (ADR-302). Sin conexión no se reserva:
// el stock y la seña se validan en NinjaSoft.

import { useEffect, useMemo, useRef, useState } from "react";
import { HandCoins, WifiOff } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Callout } from "@/components/ui/Callout";
import { useToast } from "@/components/ui/Toast";
import { formatCurrency } from "@/lib/utils/format";
import {
  RESERVATION_DEPOSIT_METHODS,
  formatSenaDate,
  minDepositAmount,
  parseAmount,
  reservationDepositErrorMessage,
  reservationItemsFromCart,
  senaExpiry,
  validateReserveWithDeposit,
  type ReservationDepositMethod,
} from "@/lib/stock/reservationDeposits";
import { useReservationDepositMutations, type CreateWithDepositResult } from "@/modules/stock/reservationDeposits";
import type { ReservationDepositTicketData } from "@/components/stock/reservations/ReservationDepositPrintable";

export interface ReserveCartLine {
  productId: string | null;
  variantId?: string | null;
  variantLabel?: string | null;
  name: string;
  quantity: number;
  unit: string;
}

export function ReserveWithDepositModal({
  open,
  onOpenChange,
  storeId,
  storeName,
  lines,
  total,
  customer,
  hasShift,
  offline,
  minPct,
  defaultDays,
  businessName,
  onReserved,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  storeId: string | null;
  storeName: string | null;
  lines: ReserveCartLine[];
  /** Total del carrito (después de descuentos): base del mínimo sugerido. */
  total: number;
  customer: { id: string; name: string } | null;
  hasShift: boolean;
  offline: boolean;
  /** order_config.sena.min_pct (10% por defecto). */
  minPct: number;
  /** order_config.sena.days (7 por defecto). */
  defaultDays: number;
  businessName: string;
  /** La reserva quedó: el POS vacía la venta y muestra el comprobante. */
  onReserved: (r: CreateWithDepositResult, ticket: ReservationDepositTicketData) => void;
}) {
  const { toast } = useToast();
  const m = useReservationDepositMutations();
  const minAmount = useMemo(() => minDepositAmount(total, minPct), [total, minPct]);
  const [name, setName] = useState("");
  const [doc, setDoc] = useState("");
  const [phone, setPhone] = useState("");
  const [amountStr, setAmountStr] = useState("");
  const [method, setMethod] = useState<ReservationDepositMethod>("cash");
  const [reference, setReference] = useState("");
  const [daysStr, setDaysStr] = useState(String(defaultDays));
  const [notes, setNotes] = useState("");
  const [touched, setTouched] = useState(false);
  // Idempotencia (ADR-299): misma clave en el reintento del mismo cobro.
  const key = useRef<string>("");

  useEffect(() => {
    if (!open) return;
    key.current = crypto.randomUUID();
    setName(customer?.name ?? "");
    setDoc("");
    setPhone("");
    setAmountStr(minAmount > 0 ? String(minAmount) : "");
    setMethod("cash");
    setReference("");
    setDaysStr(String(defaultDays));
    setNotes("");
    setTouched(false);
    // Se inicializa al abrir; el mínimo del carrito de ese momento.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const amount = parseAmount(amountStr);
  const days = Number(daysStr);
  const expires = senaExpiry(Number.isFinite(days) && days > 0 ? days : defaultDays);
  const errors = validateReserveWithDeposit({
    storeId,
    customerName: name,
    customerDoc: doc,
    lines: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
    total,
    amount,
    minAmount,
    days,
    hasShift,
    offline,
  });
  const balance = Math.max(0, Math.round((total - (amount > 0 ? amount : 0)) * 100) / 100);

  async function submit() {
    setTouched(true);
    if (errors.length > 0 || !storeId) return;
    try {
      const r = await m.createWithDeposit.mutateAsync({
        storeId,
        items: reservationItemsFromCart(lines),
        customerName: name,
        customerId: customer?.id ?? null,
        customerPhone: phone,
        customerDoc: doc,
        amount,
        method,
        reference: method === "cash" ? "" : reference,
        expiresAt: expires.toISOString(),
        notes,
        clientRequestId: key.current,
      });
      if (r.replayed) {
        toast({
          title: `La reserva #${r.number} ya estaba registrada`,
          description: "El código de retiro se mostró la primera vez: no se puede volver a ver.",
          variant: "info",
        });
      } else {
        toast({ title: `Reserva #${r.number} con seña de ${formatCurrency(amount)}`, variant: "success" });
      }
      onReserved(r, {
        businessName,
        storeName,
        number: r.number,
        customerName: name.trim(),
        customerDoc: doc.replace(/\D/g, "") || null,
        items: lines
          .filter((l) => l.productId)
          .map((l) => ({
            name: l.variantLabel ? `${l.name} (${l.variantLabel})` : l.name,
            qty: l.quantity,
            unit: l.unit,
          })),
        total,
        deposit: amount,
        method,
        expiresAt: r.expires_at ?? expires.toISOString(),
        createdAt: new Date().toISOString(),
        pickupCode: r.pickup_code,
      });
    } catch (e) {
      toast({ title: "No se pudo reservar", description: reservationDepositErrorMessage(e), variant: "error" });
    }
  }

  const shown = touched ? errors : errors.filter((e) => e.startsWith("Sin conexión") || e.startsWith("Abrí tu caja") || e.startsWith("Los montos libres"));

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Reservar con seña"
      description="Apartá estos productos para el cliente: la seña entra a tu caja y el saldo se cobra cuando retira."
      footer={
        <>
          <Button variant="secondary" className="h-11" onClick={() => onOpenChange(false)}>
            Volver al cobro
          </Button>
          <Button
            className="h-11"
            onClick={submit}
            loading={m.createWithDeposit.isPending}
            disabled={offline || !hasShift}
          >
            <HandCoins size={16} aria-hidden />
            {amount > 0 ? `Reservar y cobrar ${formatCurrency(amount)}` : "Reservar y cobrar la seña"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {offline && (
          <Callout tone="warning" icon={WifiOff} title="Sin conexión">
            La seña y el stock se validan en NinjaSoft. Reservá cuando vuelva la conexión.
          </Callout>
        )}
        <div className="grid grid-cols-3 gap-2 rounded-lg bg-muted p-3 text-center text-sm">
          <div>
            <p className="text-xs text-muted-foreground">Total</p>
            <p className="font-semibold tabular-nums">{formatCurrency(total)}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Seña</p>
            <p className="font-semibold tabular-nums">{formatCurrency(amount > 0 ? amount : 0)}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Saldo al retirar</p>
            <p className="font-semibold tabular-nums">{formatCurrency(balance)}</p>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Input label="Cliente" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoComplete="off" />
          <Input
            label="Documento (opcional)"
            inputMode="numeric"
            value={doc}
            onChange={(e) => setDoc(e.target.value)}
            maxLength={13}
            hint="Sirve para entregar si pierde el código."
          />
          <Input
            label="Teléfono (opcional)"
            inputMode="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            maxLength={40}
          />
          <Input
            label="Vence en (días)"
            inputMode="numeric"
            value={daysStr}
            onChange={(e) => setDaysStr(e.target.value.replace(/\D/g, ""))}
            maxLength={2}
            hint={Number.isFinite(days) && days >= 1 && days <= 30 ? `Hasta el ${formatSenaDate(expires)}` : "Entre 1 y 30 días."}
          />
        </div>

        <div className="space-y-2">
          <Input
            label="Monto de la seña"
            inputMode="decimal"
            value={amountStr}
            onChange={(e) => setAmountStr(e.target.value)}
            hint={minAmount > 0 ? `Mínimo ${formatCurrency(minAmount)} (${minPct}% del total).` : undefined}
          />
          <div className="flex flex-wrap gap-2" role="group" aria-label="Montos sugeridos">
            {[
              { label: `Mínimo ${minPct}%`, value: minAmount },
              { label: "50%", value: Math.ceil(total / 2) },
              { label: "Total", value: total },
            ]
              .filter((o, i, arr) => o.value > 0 && arr.findIndex((x) => x.value === o.value) === i)
              .map((o) => (
                <Button key={o.label} type="button" size="sm" variant="secondary" onClick={() => setAmountStr(String(o.value))}>
                  {o.label}
                </Button>
              ))}
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Select label="Medio de la seña" value={method} options={RESERVATION_DEPOSIT_METHODS} onChange={setMethod} />
          {method !== "cash" && (
            <Input label="N° de operación (opcional)" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={120} />
          )}
        </div>
        <Input label="Nota (opcional)" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={300} />

        {shown.length > 0 && (
          <ul className="space-y-1 text-sm text-danger" role="alert">
            {shown.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
