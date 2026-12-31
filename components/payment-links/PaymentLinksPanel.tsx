"use client";

// PAY-25 (ADR-300): links de pago reutilizables. Lista con estado, usos y
// cobrado; alta (título, monto fijo o abierto, usos y vencimiento); copiar,
// WhatsApp y anular; y los pagos cobrados para revisar (link pagado dos veces,
// o pago con el link agotado, vencido o anulado). Los pagos los registra el
// servidor: esta pantalla sólo muestra y pide acciones.
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Copy, Link2, Plus, XCircle } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button, buttonVariants } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Input } from "@/components/ui/Input";
import { Switch } from "@/components/ui/Switch";
import { useToast } from "@/components/ui/Toast";
import { WhatsAppLogo, fmtDateTime } from "@/components/account/shared";
import { cn } from "@/lib/utils/cn";
import { formatCurrency } from "@/lib/utils/format";
import {
  PAYMENT_LINK_STATE_LABEL,
  PAYMENT_LINK_STATE_TONE,
  REVIEW_REASON_LABEL,
  defaultExpiry,
  paymentLinkErrorMessage,
  paymentLinkState,
  paymentLinkUrl,
  paymentLinkWhatsappMessage,
  paymentLinksApi,
  usesLabel,
  validatePaymentLinkForm,
  type PaymentLink,
  type PaymentLinkForm,
} from "@/modules/payments/paymentLinks";

const origin = () => (typeof window === "undefined" ? "" : window.location.origin);

export function PaymentLinksPanel({ canManage, businessName }: { canManage: boolean; businessName: string | null }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [formOpen, setFormOpen] = useState(false);

  const links = useQuery({ queryKey: ["payment-links"], queryFn: paymentLinksApi.list, refetchInterval: 30_000 });
  const reviews = useQuery({ queryKey: ["payment-links", "reviews"], queryFn: paymentLinksApi.reviews, refetchInterval: 30_000 });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["payment-links"] });

  const cancel = useMutation({
    mutationFn: (id: string) => paymentLinksApi.cancel(id),
    onSuccess: () => {
      toast({ title: "Link anulado", variant: "success" });
      refresh();
    },
    onError: (e) => toast({ title: "No se pudo anular", description: paymentLinkErrorMessage(e), variant: "error" }),
  });
  const resolve = useMutation({
    mutationFn: (id: string) => paymentLinksApi.resolveReview(id),
    onSuccess: () => {
      toast({ title: "Pago marcado como revisado", variant: "success" });
      refresh();
    },
    onError: (e) => toast({ title: "No se pudo marcar", description: paymentLinkErrorMessage(e), variant: "error" }),
  });

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      toast({ title: "Link copiado", variant: "success" });
    } catch {
      toast({ title: "No se pudo copiar", description: url, variant: "error" });
    }
  }

  const titles = useMemo(() => new Map((links.data ?? []).map((l) => [l.id, l.title])), [links.data]);

  return (
    <div className="space-y-6">
      {(reviews.data ?? []).length > 0 && (
        <section className="rounded-lg bg-warning/10 p-4 ring-1 ring-warning/30">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-warning">
            <AlertTriangle size={16} aria-hidden /> Pagos para revisar
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Mercado Pago acreditó estos pagos y quedaron registrados, sin venta. Devolvelos desde Mercado Pago o tomalos
            como un cobro, y marcalos como revisados.
          </p>
          <ul className="mt-3 divide-y divide-border rounded-lg bg-card ring-1 ring-border">
            {(reviews.data ?? []).map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                <div className="min-w-0">
                  <div className="font-medium">
                    {formatCurrency(r.amount)} · {REVIEW_REASON_LABEL[r.review_reason] ?? r.review_reason}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {fmtDateTime(r.created_at)}
                    {r.mp_payment_id ? ` · pago ${r.mp_payment_id}` : ""}
                    {r.link_id && titles.get(r.link_id) ? ` · ${titles.get(r.link_id)}` : ""}
                  </div>
                </div>
                {canManage && (
                  <Button
                    variant="ghost"
                    size="sm"
                    loading={resolve.isPending && resolve.variables === r.id}
                    onClick={() => resolve.mutate(r.id)}
                  >
                    <CheckCircle2 size={14} /> Marcar como revisado
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-muted-foreground">Tus links</h2>
          {canManage && (
            <Button onClick={() => setFormOpen(true)}>
              <Plus size={16} /> Nuevo link
            </Button>
          )}
        </div>
        {links.isLoading ? (
          <p className="text-sm text-muted-foreground">Cargando…</p>
        ) : (links.data ?? []).length === 0 ? (
          <div className="rounded-lg bg-muted/40 p-8 text-center">
            <Link2 className="mx-auto text-muted-foreground" size={28} aria-hidden />
            <p className="mt-3 font-semibold">Todavía no creaste links de pago</p>
            <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
              Un link sirve para cobrar una seña, una cuota o un servicio sin pasar por el POS. Lo compartís y cada pago
              queda registrado solo.
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-border rounded-lg ring-1 ring-border">
            {(links.data ?? []).map((l) => (
              <PaymentLinkRow
                key={l.id}
                link={l}
                canManage={canManage}
                businessName={businessName}
                cancelling={cancel.isPending && cancel.variables === l.id}
                onCopy={copy}
                onCancel={() => cancel.mutate(l.id)}
              />
            ))}
          </ul>
        )}
      </section>

      <PaymentLinkFormModal open={formOpen} onOpenChange={setFormOpen} onCreated={refresh} />
    </div>
  );
}

export function PaymentLinkRow({
  link,
  canManage,
  businessName,
  cancelling,
  onCopy,
  onCancel,
}: {
  link: PaymentLink;
  canManage: boolean;
  businessName: string | null;
  cancelling: boolean;
  onCopy: (url: string) => void;
  onCancel: () => void;
}) {
  const state = paymentLinkState(link);
  const url = paymentLinkUrl(origin(), link.id);
  const alive = state === "active";
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 px-3 py-3 text-sm">
      <div className="min-w-0">
        <div className="flex items-center gap-2 font-medium">
          <span className="truncate">{link.title}</span>
          <Badge tone={PAYMENT_LINK_STATE_TONE[state]}>{PAYMENT_LINK_STATE_LABEL[state]}</Badge>
        </div>
        <div className="text-xs text-muted-foreground">
          {link.amount == null ? "Monto abierto" : formatCurrency(link.amount)} · {usesLabel(link)} · cobrado{" "}
          {formatCurrency(link.paid_total)} · vence {fmtDateTime(link.expires_at)}
        </div>
      </div>
      {alive && (
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="sm" onClick={() => onCopy(url)} title="Copiar link">
            <Copy size={14} /> Copiar
          </Button>
          <a
            href={`https://wa.me/?text=${encodeURIComponent(
              paymentLinkWhatsappMessage({
                title: link.title,
                amount: link.amount == null ? null : formatCurrency(link.amount),
                url,
                business: businessName,
              }),
            )}`}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "inline-flex items-center gap-1")}
            title="Compartir por WhatsApp"
          >
            <WhatsAppLogo size={14} /> WhatsApp
          </a>
          {canManage && (
            <Button variant="ghost" size="sm" loading={cancelling} onClick={onCancel} title="Anular el link">
              <XCircle size={14} /> Anular
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

function PaymentLinkFormModal({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onCreated: () => void;
}) {
  const { toast } = useToast();
  const [f, setF] = useState<PaymentLinkForm>(() => ({
    title: "",
    openAmount: false,
    amount: "",
    limitUses: false,
    maxUses: "1",
    expiresAt: defaultExpiry(),
  }));
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<PaymentLinkForm>) => setF((prev) => ({ ...prev, ...patch }));

  const create = useMutation({
    mutationFn: paymentLinksApi.create,
    onSuccess: () => {
      toast({ title: "Link creado", variant: "success" });
      onCreated();
      onOpenChange(false);
      setF({ title: "", openAmount: false, amount: "", limitUses: false, maxUses: "1", expiresAt: defaultExpiry() });
    },
    onError: (e) => setError(paymentLinkErrorMessage(e)),
  });

  function submit() {
    const v = validatePaymentLinkForm(f);
    if (!v.ok) return setError(v.error);
    setError(null);
    create.mutate({ title: v.title, amount: v.amount, maxUses: v.maxUses, expiresAt: v.expiresAt });
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Nuevo link de pago"
      description="Quien abre el link paga con Mercado Pago. El link se cierra solo al vencer o al llegar al tope de usos."
      className="max-w-lg"
    >
      <div className="space-y-4">
        <Input label="Título" value={f.title} maxLength={120} onChange={(e) => set({ title: e.target.value })} placeholder="Seña, cuota de marzo, clase…" />
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm">Que quien paga elija el monto</span>
          <Switch checked={f.openAmount} onCheckedChange={(v) => set({ openAmount: v })} label="Monto abierto" />
        </div>
        {!f.openAmount && (
          <Input
            label="Monto"
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            value={f.amount}
            onChange={(e) => set({ amount: e.target.value })}
          />
        )}
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm">Limitar la cantidad de pagos</span>
          <Switch checked={f.limitUses} onCheckedChange={(v) => set({ limitUses: v })} label="Limitar usos" />
        </div>
        {f.limitUses && (
          <Input
            label="Pagos máximos"
            type="number"
            inputMode="numeric"
            step="1"
            min="1"
            value={f.maxUses}
            onChange={(e) => set({ maxUses: e.target.value })}
            hint="Con 1 es un link de un solo pago."
          />
        )}
        <Input
          label="Vence"
          type="datetime-local"
          value={f.expiresAt}
          onChange={(e) => set({ expiresAt: e.target.value })}
          hint="Después del vencimiento el link ya no abre el pago."
        />
        {error && <p className="text-sm text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button loading={create.isPending} onClick={submit}>
            <Link2 size={16} /> Crear link
          </Button>
        </div>
      </div>
    </Modal>
  );
}
