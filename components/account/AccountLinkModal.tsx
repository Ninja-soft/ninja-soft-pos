"use client";

// PAY-23 (ADR-297): "Cobrar por link" en la ficha de cuenta corriente. Genera
// un link de Mercado Pago por la deuda total o parcial del cliente y lo
// comparte por WhatsApp. El cobro lo registra el servidor cuando Mercado Pago
// lo aprueba (imputación FIFO): esta pantalla sólo muestra el estado.
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Link2, RotateCcw, XCircle } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button, buttonVariants } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/utils/cn";
import { formatCurrency } from "@/lib/utils/format";
import { WhatsAppLogo, fmtDateTime, waLink } from "@/components/account/shared";
import {
  accountLinkApi,
  accountLinkErrorMessage,
  accountLinkState,
  accountLinkWhatsappMessage,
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
  businessName,
  balance,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  customerId: string | null;
  customerName: string;
  customerPhone: string | null;
  businessName: string | null;
  balance: number;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [amount, setAmount] = useState("");
  const [created, setCreated] = useState<{ url: string; amount: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setAmount(balance > 0 ? String(Math.round(balance * 100) / 100) : "");
    setCreated(null);
  }, [open, balance]);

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

  const create = useMutation({
    mutationFn: (amt: number) => accountLinkApi.create(customerId!, amt),
    onSuccess: (r, amt) => {
      setCreated({ url: r.init_point, amount: amt });
      refresh();
    },
    onError: (e) => toast({ title: "No se pudo crear el link", description: accountLinkErrorMessage(e), variant: "error" }),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => accountLinkApi.cancel(id),
    onSuccess: () => {
      toast({ title: "Link anulado", variant: "success" });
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

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={`Cobrar por link · ${customerName}`}
      description="El cliente paga con Mercado Pago y el cobro se imputa solo a sus deudas más viejas."
      className="max-w-lg"
    >
      <div className="space-y-4">
        {!created ? (
          <>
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
          <h3 className="mb-2 text-sm font-medium text-muted-foreground">Links de este cliente</h3>
          {links.isLoading ? (
            <p className="text-sm text-muted-foreground">Cargando…</p>
          ) : (links.data ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">Todavía no generaste links para este cliente.</p>
          ) : (
            <ul className="divide-y divide-border rounded-lg ring-1 ring-border">
              {(links.data ?? []).map((l) => {
                const st = accountLinkState(l);
                return (
                  <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                    <div className="min-w-0">
                      <div className="font-medium">{formatCurrency(l.amount)}</div>
                      <div className="text-xs text-muted-foreground">{fmtDateTime(l.created_at)}</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={cn("text-xs font-medium", TONE[st.tone])} title={l.account_error ?? undefined}>
                        {st.label}
                      </span>
                      {st.canCancel && l.init_point && (
                        <Button variant="ghost" size="sm" onClick={() => copy(l.init_point!)} title="Copiar link">
                          <Copy size={14} />
                        </Button>
                      )}
                      {st.canCancel && (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={cancel.isPending && cancel.variables === l.id}
                          onClick={() => cancel.mutate(l.id)}
                          title="Anular el link"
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
