"use client";

// PRD-09 (ADR-301): botón "Gift card" del POS.
//   · Vender: elegís la gift card (producto marcado como gift card, ADR-296),
//     el monto (si el producto tiene precio libre), la cantidad y, opcional,
//     para quién y un mensaje. Se suma al carrito como cualquier producto; al
//     cobrar, la base emite un código por unidad y la ventana del ticket ofrece
//     imprimir la tarjeta.
//   · Consultar saldo: por código, y pasarla al saldo del cliente de la venta.
// Avisa la doble facturación (ADR-296, pregunta abierta 1): no cambia nada
// fiscal.

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Gift, Plus } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Callout } from "@/components/ui/Callout";
import { Segmented } from "@/components/ui/Segmented";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/utils/cn";
import { formatCurrency } from "@/lib/utils/format";
import { GIFT_CARD_FISCAL_NOTICE, giftCardAmountError, setPendingDedication } from "@/lib/giftCards/code";
import { useGiftCardProducts } from "@/modules/giftCards/hooks";
import type { GiftCardProduct } from "@/modules/giftCards/api";
import { GiftCardLookupPanel } from "@/components/giftCards/GiftCardLookupPanel";

type Tab = "sell" | "lookup";

export function GiftCardPosModal({
  open,
  onOpenChange,
  customer,
  storeId,
  canManageProducts,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  customer: { id: string; name: string } | null;
  storeId: string | null;
  canManageProducts?: boolean;
  /** Suma la gift card al carrito (precio libre o fijo, según el producto). */
  onAdd: (product: GiftCardProduct, amount: number, qty: number) => void;
}) {
  const { toast } = useToast();
  const products = useGiftCardProducts(open);
  const list = useMemo(() => products.data ?? [], [products.data]);
  const [tab, setTab] = useState<Tab>("sell");
  const [productId, setProductId] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [qty, setQty] = useState("1");
  const [to, setTo] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (!open) return;
    setTab("sell");
    setQty("1");
    setTo("");
    setMessage("");
  }, [open]);

  // Primera gift card elegida por defecto; el monto arranca en su precio.
  useEffect(() => {
    if (!open || list.length === 0) return;
    const current = list.find((p) => p.id === productId) ?? list[0]!;
    if (current.id !== productId) {
      setProductId(current.id);
      setAmount(current.price > 0 ? String(current.price) : "");
    }
  }, [open, list, productId]);

  const product = list.find((p) => p.id === productId) ?? null;
  const isOpen = product?.price_mode === "open";
  const value = isOpen ? Number(amount.replace(",", ".")) : (product?.price ?? 0);
  const units = Math.min(100, Math.max(1, Math.floor(Number(qty)) || 1));
  const err = giftCardAmountError(product, value);

  function pick(p: GiftCardProduct) {
    setProductId(p.id);
    setAmount(p.price > 0 ? String(p.price) : "");
  }

  function add() {
    if (!product || err) {
      toast({ title: err ?? "Elegí una gift card", variant: "error" });
      return;
    }
    setPendingDedication({ to, message });
    onAdd(product, value, units);
    toast({
      title: units > 1 ? `${units} gift cards de ${formatCurrency(value)} en el carrito` : `Gift card de ${formatCurrency(value)} en el carrito`,
      description: "Al cobrar se imprime la tarjeta con el código.",
      variant: "success",
    });
    onOpenChange(false);
  }

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Gift card" description="Vendé una gift card o consultá el saldo de una." className="max-w-md">
      <div className="space-y-4">
        <Segmented<Tab>
          value={tab}
          onChange={setTab}
          fill
          aria-label="Gift card"
          options={[
            { value: "sell", label: "Vender" },
            { value: "lookup", label: "Consultar saldo" },
          ]}
        />

        {tab === "lookup" ? (
          <GiftCardLookupPanel customer={customer} storeId={storeId} onRedeemed={() => onOpenChange(false)} />
        ) : products.isLoading ? (
          <p className="rounded-xl bg-muted px-3 py-6 text-center text-sm text-muted-foreground">Cargando gift cards…</p>
        ) : list.length === 0 ? (
          <Callout tone="neutral" icon={Gift} title="Todavía no hay gift cards a la venta">
            Marcá un producto como gift card en Productos (pestaña Más → Tipo de producto) y aparece acá.
            {canManageProducts && (
              <Link href="/productos" className="mt-2 block font-semibold text-ninja-flameSoft underline">
                Ir a Productos
              </Link>
            )}
          </Callout>
        ) : (
          <>
            {list.length > 1 && (
              <div role="radiogroup" aria-label="Gift card a vender" className="grid grid-cols-2 gap-2">
                {list.map((p) => {
                  const on = p.id === productId;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => pick(p)}
                      className={cn(
                        "min-h-12 rounded-lg px-3 py-2 text-left text-sm transition",
                        on ? "bg-ninja-flame/[0.12] text-ninja-flameSoft" : "bg-muted hover:bg-muted/70",
                      )}
                    >
                      <span className="block truncate font-semibold">{p.name}</span>
                      <span className="block text-xs text-muted-foreground">
                        {p.price_mode === "open" ? "Monto a elección" : formatCurrency(p.price)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="grid grid-cols-[1fr_6rem] gap-3">
              {isOpen ? (
                <Input
                  label="Monto"
                  inputMode="decimal"
                  value={amount}
                  autoFocus
                  onChange={(e) => setAmount(e.target.value.replace(/[^\d.,]/g, ""))}
                  error={amount && err ? err : undefined}
                />
              ) : (
                <div>
                  <p className="mb-2 text-sm font-medium text-muted-foreground">Monto</p>
                  <p className="flex h-11 items-center rounded-lg bg-muted px-4 font-semibold tabular-nums">
                    {formatCurrency(product?.price ?? 0)}
                  </p>
                </div>
              )}
              <Input
                label="Cantidad"
                inputMode="numeric"
                value={qty}
                onChange={(e) => setQty(e.target.value.replace(/\D/g, "").slice(0, 3))}
              />
            </div>
            <Input label="Para (opcional)" value={to} maxLength={60} onChange={(e) => setTo(e.target.value)} placeholder="Nombre de quien la recibe" />
            <Input label="Mensaje (opcional)" value={message} maxLength={140} onChange={(e) => setMessage(e.target.value)} placeholder="¡Feliz cumpleaños!" />
            <p className="text-xs text-muted-foreground">
              Para quién y el mensaje sólo van impresos en la tarjeta (no se guardan).
            </p>

            <Callout tone="warning" icon={AlertTriangle} title="Doble facturación">
              {GIFT_CARD_FISCAL_NOTICE}
            </Callout>

            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button variant="secondary" className="h-11" onClick={() => onOpenChange(false)}>
                Cancelar
              </Button>
              <Button className="h-11" onClick={add} disabled={Boolean(err)}>
                <Plus size={16} aria-hidden /> Agregar {formatCurrency(value * units)}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
