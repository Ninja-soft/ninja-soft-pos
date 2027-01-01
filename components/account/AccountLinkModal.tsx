"use client";

// PAY-23 (ADR-297): "Cobrar por link" en la ficha de cuenta corriente. Genera
// un link de Mercado Pago por la deuda total o parcial del cliente y lo
// comparte por WhatsApp. El cobro lo registra el servidor cuando Mercado Pago
// lo aprueba (imputación FIFO): esta pantalla sólo muestra el estado.
// PAY-24 (ADR-303): mode="cupon" emite un cupón Rapipago / Pago Fácil (Edge
// mp_cupon) por la deuda, con la misma imputación del servidor.
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Link2, ReceiptText, RotateCcw, XCircle } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button, buttonVariants } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/utils/cn";
import { formatCurrency } from "@/lib/utils/format";
import { WhatsAppLogo, fmtDateTime, waLink } from "@/components/account/shared";
import { CuponPayerForm, CuponVoucherPanel } from "@/components/pos/MpCuponPanels";
import { CUPON_METHOD_LABEL, formatBarcode } from "@/lib/payments/mpCupon";
import type { MpCuponPayer, MpCuponVoucher } from "@/modules/pos/api";
import {
  accountCuponWhatsappMessage,
  accountLinkApi,
  accountLinkErrorMessage,
  accountLinkState,
  accountLinkWhatsappMessage,
  isAccountCupon,
  type AccountLink,
} from "@/modules/customers/accountLink";

/** Botón de la ficha: dueño o encargado, Mercado Pago en el plan y deuda. */
export function AccountLinkButton({
  canManage,
  mpEnabled,
  balance,
  onOpen,
}: {
  canManage: boolean;
  mpEnabled: boolean | undefined;
  balance: number;
  onOpen: () => void;
}) {
  if (!canManage || mpEnabled !== true || !(balance > 0)) return null;
  return (
    <Button variant="secondary" onClick={onOpen} title="Link de Mercado Pago para que el cliente pague su deuda">
      <Link2 size={16} /> Cobrar por link
    </Button>
  );
}

/**
 * PAY-24: cupón Rapipago / Pago Fácil por la deuda. Dueño o encargado, con
 * Mercado Pago y cupones en efectivo en el plan, y deuda.
 */
export function AccountCuponButton({
  canManage,
  mpEnabled,
  cuponEnabled,
  balance,
  onOpen,
}: {
  canManage: boolean;
  mpEnabled: boolean | undefined;
  cuponEnabled: boolean | undefined;
  balance: number;
  onOpen: () => void;
}) {
  if (!canManage || mpEnabled !== true || cuponEnabled !== true || !(balance > 0)) return null;
  return (
    <Button
      variant="secondary"
      onClick={onOpen}
      title="Cupón de Mercado Pago para que el cliente pague su deuda en efectivo"
    >
      <ReceiptText size={16} /> Cupón Rapipago / Pago Fácil
    </Button>
  );
}

const TONE: Record<ReturnType<typeof accountLinkState>["tone"], string> = {
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
  muted: "text-muted-foreground",
};

export function AccountLinkModal({
  open,
  onOpenChange,
  customerId,
  customerName,
  customerPhone,
  customerEmail = null,
  businessName,
  balance,
  mode = "link",
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  customerId: string | null;
  customerName: string;
  customerPhone: string | null;
  customerEmail?: string | null;
  businessName: string | null;
  balance: number;
  /** "link" = Checkout Pro (PAY-23); "cupon" = Rapipago / Pago Fácil (PAY-24). */
  mode?: "link" | "cupon";
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const isCupon = mode === "cupon";
  const [amount, setAmount] = useState("");
  const [created, setCreated] = useState<{ url: string; amount: number } | null>(null);
  const [cupon, setCupon] = useState<{ id: string; amount: number; voucher: MpCuponVoucher | null } | null>(null);

  useEffect(() => {
    if (!open) return;
    setAmount(balance > 0 ? String(Math.round(balance * 100) / 100) : "");
    setCreated(null);
    setCupon(null);
  }, [open, balance, mode]);

  const links = useQuery({
    queryKey: ["account", "links", customerId],
    enabled: open && Boolean(customerId),
    queryFn: () => accountLinkApi.list(customerId!),
    // Mientras haya un link esperando el pago, se refresca solo.
    refetchInterval: (q) =>
      (q.state.data as AccountLink[] | undefined)?.some((l) => l.status === "pending") ? 10_000 : false,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["account", "links", customerId] });
    void qc.invalidateQueries({ queryKey: ["account"] });
  };

  // PAY-24: si Mercado Pago todavía estaba emitiendo el cupón, se re-lee hasta
  // que llegue (la Edge lo guarda en el intent).
  const listedVoucher = cupon ? (links.data ?? []).find((l) => l.id === cupon.id)?.voucher ?? null : null;
  const shownVoucher = cupon?.voucher ?? listedVoucher;
  useEffect(() => {
    if (!cupon || shownVoucher) return;
    const t = setInterval(() => {
      void accountLinkApi
        .cuponStatus(cupon.id)
        .catch(() => undefined)
        .then(() => qc.invalidateQueries({ queryKey: ["account", "links", customerId] }));
    }, 4_000);
    return () => clearInterval(t);
  }, [cupon, shownVoucher, qc, customerId]);

  const createCupon = useMutation({
    mutationFn: (p: { amt: number; payer: MpCuponPayer }) => accountLinkApi.createCupon(customerId!, p.amt, p.payer),
    onSuccess: (r, p) => {
      setCupon({ id: r.intent_id, amount: p.amt, voucher: r.voucher });
      refresh();
    },
    onError: (e) => toast({ title: "No se pudo generar el cupón", description: accountLinkErrorMessage(e), variant: "error" }),
  });

  const create = useMutation({
    mutationFn: (amt: number) => accountLinkApi.create(customerId!, amt),
    onSuccess: (r, amt) => {
      setCreated({ url: r.init_point, amount: amt });
      refresh();
    },
    onError: (e) => toast({ title: "No se pudo crear el link", description: accountLinkErrorMessage(e), variant: "error" }),
  });
  const cancel = useMutation({
    // El cupón se anula en Mercado Pago (Edge mp_cupon); el link, en NinjaPos.
    mutationFn: (l: AccountLink) => (isAccountCupon(l) ? accountLinkApi.cancelCupon(l.id) : accountLinkApi.cancel(l.id)),
    onSuccess: (_r, l) => {
      toast({ title: isAccountCupon(l) ? "Cupón anulado" : "Link anulado", variant: "success" });
      refresh();
    },
    onError: (e) => toast({ title: "No se pudo anular", description: accountLinkErrorMessage(e), variant: "error" }),
  });
  const retry = useMutation({
    mutationFn: (id: string) => accountLinkApi.retry(id),
    onSuccess: (r) => {
      if (r.ok) toast({ title: "Cobro imputado en la cuenta", variant: "success" });
      else toast({ title: "No se pudo imputar", description: accountLinkErrorMessage(r.error), variant: "error" });
      refresh();
    },
    onError: (e) => toast({ title: "No se pudo imputar", description: accountLinkErrorMessage(e), variant: "error" }),
  });

  const amt = Number(amount) || 0;
  const tooMuch = Math.round(amt * 100) > Math.round(balance * 100);
  const valid = amt > 0 && !tooMuch;

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      toast({ title: "Link copiado", variant: "success" });
    } catch {
      toast({ title: "No se pudo copiar", description: url, variant: "error" });
    }
  }

  const amountInput = (
    <Input
      label={`Monto (deuda: ${formatCurrency(balance)})`}
      type="number"
      inputMode="decimal"
      step="0.01"
      min="0"
      value={amount}
      onChange={(e) => setAmount(e.target.value)}
      error={tooMuch ? "No puede superar la deuda del cliente" : undefined}
    />
  );
  const cuponCode = shownVoucher ? formatBarcode(shownVoucher.barcode_content ?? shownVoucher.reference) : "";

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={isCupon ? `Cupón Rapipago / Pago Fácil · ${customerName}` : `Cobrar por link · ${customerName}`}
      description={
        isCupon
          ? "El cliente paga en efectivo en Rapipago o Pago Fácil y el cobro se imputa solo a sus deudas más viejas."
          : "El cliente paga con Mercado Pago y el cobro se imputa solo a sus deudas más viejas."
      }
      className="max-w-lg"
    >
      <div className="space-y-4">
        {isCupon ? (
          !cupon ? (
            <>
              {amountInput}
              <p className="text-xs text-muted-foreground">
                El cupón vence a los 3 días. Mercado Pago acredita el pago en hasta 2 horas hábiles y ahí queda el
                recibo en su cuenta corriente.
              </p>
              {valid ? (
                <CuponPayerForm
                  amount={amt}
                  customerId={customerId}
                  customerName={customerName}
                  customerEmail={customerEmail}
                  submitting={createCupon.isPending}
                  onSubmit={(payer) => {
                    if (!createCupon.isPending) createCupon.mutate({ amt, payer });
                  }}
                />
              ) : (
                <p className="text-sm text-muted-foreground">Ingresá un monto mayor a cero y hasta la deuda.</p>
              )}
            </>
          ) : (
            <div className="space-y-3 rounded-lg bg-card p-4 ring-1 ring-border">
              <p className="text-sm">
                Cupón por <strong>{formatCurrency(cupon.amount)}</strong>.
              </p>
              <CuponVoucherPanel
                voucher={shownVoucher}
                description="El cobro se imputa solo en su cuenta corriente cuando Mercado Pago lo acredita, que puede tardar hasta 2 horas hábiles."
              />
              {shownVoucher && (
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" size="sm" onClick={() => copy(shownVoucher.ticket_url)}>
                    <Copy size={15} /> Copiar cupón
                  </Button>
                  {customerPhone && (
                    <a
                      href={waLink(
                        customerPhone,
                        accountCuponWhatsappMessage({
                          name: customerName,
                          amount: formatCurrency(cupon.amount),
                          url: shownVoucher.ticket_url,
                          where: CUPON_METHOD_LABEL[shownVoucher.payment_method],
                          code: cuponCode || null,
                          business: businessName,
                        }),
                      )}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "inline-flex items-center gap-2")}
                    >
                      <WhatsAppLogo size={15} /> Enviar por WhatsApp
                    </a>
                  )}
                </div>
              )}
            </div>
          )
        ) : !created ? (
          <>
            {amountInput}
            <p className="text-xs text-muted-foreground">
              El link vence en 72 horas. Si el cliente paga, queda el recibo en su cuenta corriente.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => onOpenChange(false)}>
                Cerrar
              </Button>
              <Button loading={create.isPending} disabled={!valid} onClick={() => create.mutate(amt)}>
                <Link2 size={16} /> Generar link
              </Button>
            </div>
          </>
        ) : (
          <div className="space-y-3 rounded-lg bg-card p-4 ring-1 ring-border">
            <p className="text-sm">
              Link por <strong>{formatCurrency(created.amount)}</strong> listo para compartir.
            </p>
            <p className="break-all text-xs text-muted-foreground">{created.url}</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" size="sm" onClick={() => copy(created.url)}>
                <Copy size={15} /> Copiar link
              </Button>
              {customerPhone && (
                <a
                  href={waLink(
                    customerPhone,
                    accountLinkWhatsappMessage({
                      name: customerName,
                      amount: formatCurrency(created.amount),
                      url: created.url,
                      business: businessName,
                    }),
                  )}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "inline-flex items-center gap-2")}
                >
                  <WhatsAppLogo size={15} /> Enviar por WhatsApp
                </a>
              )}
            </div>
          </div>
        )}

        <section>
          <h3 className="mb-2 text-sm font-medium text-muted-foreground">Links y cupones de este cliente</h3>
          {links.isLoading ? (
            <p className="text-sm text-muted-foreground">Cargando…</p>
          ) : (links.data ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">Todavía no generaste links ni cupones para este cliente.</p>
          ) : (
            <ul className="divide-y divide-border rounded-lg ring-1 ring-border">
              {(links.data ?? []).map((l) => {
                const st = accountLinkState(l);
                const isC = isAccountCupon(l);
                const shareUrl = isC ? (l.voucher?.ticket_url ?? null) : l.init_point;
                const kind = isC
                  ? `Cupón ${l.voucher ? CUPON_METHOD_LABEL[l.voucher.payment_method] : "Rapipago / Pago Fácil"}`
                  : "Link de Mercado Pago";
                return (
                  <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                    <div className="min-w-0">
                      <div className="font-medium">{formatCurrency(l.amount)}</div>
                      <div className="text-xs text-muted-foreground">
                        {kind} · {fmtDateTime(l.created_at)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={cn("text-xs font-medium", TONE[st.tone])} title={l.account_error ?? undefined}>
                        {st.label}
                      </span>
                      {st.canCancel && shareUrl && (
                        <Button variant="ghost" size="sm" onClick={() => copy(shareUrl)} title={isC ? "Copiar cupón" : "Copiar link"}>
                          <Copy size={14} />
                        </Button>
                      )}
                      {st.canCancel && (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={cancel.isPending && cancel.variables?.id === l.id}
                          onClick={() => cancel.mutate(l)}
                          title={isC ? "Anular el cupón en Mercado Pago" : "Anular el link"}
                        >
                          <XCircle size={14} /> Anular
                        </Button>
                      )}
                      {st.canRetry && (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={retry.isPending && retry.variables === l.id}
                          onClick={() => retry.mutate(l.id)}
                          title="Volver a imputar el pago en la cuenta corriente"
                        >
                          <RotateCcw size={14} /> Reintentar
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </Modal>
  );
}
