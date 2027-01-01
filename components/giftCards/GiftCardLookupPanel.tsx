"use client";

// PRD-09 (ADR-301): consultar el saldo y el estado de una gift card por su
// código (gift_card_lookup) y, en el POS con un cliente elegido, pasarla a su
// saldo a favor con el canje de siempre (redeem_store_credit_voucher, ADR-296).
// El resultado no trae el código: se muestran los últimos 4.

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Search } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/utils/cn";
import { formatCurrency } from "@/lib/utils/format";
import {
  GIFT_CARD_STATUS_LABEL,
  giftCardErrorMessage,
  giftCardExpiry,
  maskGiftCardCode,
  normalizeGiftCardCode,
  type GiftCardStatus,
} from "@/lib/giftCards/code";
import { useGiftCardLookup } from "@/modules/giftCards/hooks";
import type { GiftCardLookup } from "@/modules/giftCards/api";
import { useRedeemVoucher } from "@/modules/sales/hooks";

const STATUS_CLS: Record<GiftCardStatus, string> = {
  active: "bg-success/15 text-success",
  redeemed: "bg-muted text-muted-foreground",
  void: "bg-muted text-muted-foreground",
  expired: "bg-warning/15 text-warning",
};

export function GiftCardStatusPill({ status }: { status: GiftCardStatus }) {
  return (
    <span className={cn("inline-flex rounded-md px-2 py-0.5 text-xs font-semibold", STATUS_CLS[status])}>
      {GIFT_CARD_STATUS_LABEL[status]}
    </span>
  );
}

export function GiftCardLookupPanel({
  customer,
  storeId,
  onRedeemed,
}: {
  /** Cliente de la venta: si viene, se puede pasar la gift card a su saldo. */
  customer?: { id: string; name: string } | null;
  storeId?: string | null;
  onRedeemed?: (amount: number) => void;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const lookup = useGiftCardLookup();
  const redeem = useRedeemVoucher();
  const [code, setCode] = useState("");
  const [result, setResult] = useState<{ code: string; card: GiftCardLookup | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canRedeemHere = customer !== undefined;

  async function search() {
    const norm = normalizeGiftCardCode(code);
    setError(null);
    setResult(null);
    if (!norm) {
      setError(giftCardErrorMessage(new Error("gift_card_invalid_code")));
      return;
    }
    try {
      const card = await lookup.mutateAsync(norm);
      setResult({ code: norm, card });
    } catch (e) {
      setError(giftCardErrorMessage(e));
    }
  }

  async function doRedeem() {
    if (!result?.card || !customer) return;
    try {
      const res = await redeem.mutateAsync({ code: result.code, customerId: customer.id, storeId: storeId ?? null });
      qc.invalidateQueries({ queryKey: ["customers", "store-credit", res.customer_id] });
      qc.invalidateQueries({ queryKey: ["gift-cards"] });
      toast({ title: `Gift card canjeada: ${formatCurrency(res.amount)} de saldo para ${customer.name}`, variant: "success" });
      setResult({ code: result.code, card: { ...result.card, status: "redeemed", redeemed_at: new Date().toISOString() } });
      setCode("");
      onRedeemed?.(res.amount);
    } catch (e) {
      toast({ title: giftCardErrorMessage(e), variant: "error" });
    }
  }

  const card = result?.card ?? null;

  return (
    <div className="space-y-3">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <label className="sr-only" htmlFor="gift-card-code-input">
          Código de la gift card
        </label>
        <input
          id="gift-card-code-input"
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          placeholder="GC-XXXX-XXXX-XXXX-XXXX"
          autoComplete="off"
          spellCheck={false}
          inputMode="text"
          className="h-11 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 font-mono text-sm uppercase tracking-wider outline-none focus:border-ninja-flameSoft"
        />
        <Button type="submit" variant="secondary" className="h-11" loading={lookup.isPending}>
          <Search size={16} aria-hidden /> Consultar
        </Button>
      </form>

      {error && (
        <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      )}

      {result && !card && (
        <p className="rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
          No se encontró una gift card con ese código en este negocio.
        </p>
      )}

      {card && (
        <div className="space-y-2 rounded-xl bg-muted p-4" data-testid="gift-card-lookup-result">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-sm font-semibold tracking-wider">{maskGiftCardCode(card.code_last4)}</span>
            <GiftCardStatusPill status={card.status} />
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-sm text-muted-foreground">Saldo</span>
            <span className="font-price text-2xl font-black tabular-nums">
              {card.status === "active" ? formatCurrency(card.amount) : formatCurrency(0)}
            </span>
          </div>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <dt>Valor</dt>
            <dd className="text-right tabular-nums">{formatCurrency(card.amount)}</dd>
            <dt>Vendida</dt>
            <dd className="text-right">{new Date(card.sold_at).toLocaleDateString("es-AR")}</dd>
            <dt>Vence</dt>
            <dd className="text-right">{giftCardExpiry(card.expires_at)}</dd>
            {card.redeemed_at && (
              <>
                <dt>Usada</dt>
                <dd className="text-right">{new Date(card.redeemed_at).toLocaleDateString("es-AR")}</dd>
              </>
            )}
          </dl>

          {canRedeemHere && card.status === "active" && (
            customer ? (
              <Button className="h-11 w-full" loading={redeem.isPending} onClick={doRedeem}>
                <CheckCircle2 size={16} aria-hidden /> Pasar a saldo de {customer.name}
              </Button>
            ) : (
              <p className="text-xs text-warning">
                Elegí un cliente en la venta para pasarle el saldo de la gift card y usarlo al cobrar.
              </p>
            )
          )}
        </div>
      )}
    </div>
  );
}
