"use client";

// =============================================================================
// Bandeja de arrepentimientos (FIS-055 · ADR-237) en Cobranzas: pedidos del
// botón de arrepentimiento (web pública y panel del dueño). El staff:
//   · aprueba (dentro de los 10 días a la fecha del pedido): la suscripción se
//     cancela ya y se congela el plan de reintegro;
//   · reintegra por Mercado Pago (Edge platform_withdrawal_refund) o registra
//     el reintegro manual: anula los cargos, revierte los pagos y deja la NC
//     pendiente de H130;
//   · rechaza por fuera de término, o porque no hay contratación.
// Operan Cobranzas, admin y super_admin (el servidor lo valida).
// =============================================================================

import { useState } from "react";
import Link from "next/link";
import type { Route } from "next";
import { Check, CircleAlert, HandCoins, Undo2, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Callout } from "@/components/ui/Callout";
import { EmptyState } from "@/components/ui/EmptyState";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Segmented } from "@/components/ui/Segmented";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/Toast";
import { ReasonDialog } from "@/components/internal/ReasonDialog";
import { billingErrorMessage, formatCents, formatDay } from "@/lib/billing/ledger";
import { WITHDRAWAL_STATUS_LABELS } from "@/lib/legal/arrepentimiento";
import {
  cancelTenantPreapproval,
  mpRefundablePayments,
  useWithdrawalMutations,
  useWithdrawalRequests,
  type WithdrawalRequest,
  type WithdrawalStatus,
} from "@/modules/billing/withdrawal";

const TONE: Record<WithdrawalStatus, "warning" | "info" | "success" | "danger" | "neutral"> = {
  received: "warning",
  approved: "info",
  refunded: "success",
  rejected_out_of_term: "danger",
  rejected_no_contract: "neutral",
};

type Filter = "open" | "all";
type ManualMethod = "transfer" | "cash" | "other";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" }) : "";
}

export function WithdrawalInbox({ canOperate }: { canOperate: boolean }) {
  const { toast } = useToast();
  const [filter, setFilter] = useState<Filter>("open");
  const { data, isLoading, error } = useWithdrawalRequests(null);
  const m = useWithdrawalMutations();
  const [approving, setApproving] = useState<WithdrawalRequest | null>(null);
  const [tenantInput, setTenantInput] = useState("");
  const [rejecting, setRejecting] = useState<{ r: WithdrawalRequest; action: "reject_out_of_term" | "reject_no_contract" } | null>(null);
  const [manual, setManual] = useState<WithdrawalRequest | null>(null);
  const [method, setMethod] = useState<ManualMethod>("transfer");
  const [reference, setReference] = useState("");

  if (error) {
    return (
      <Callout tone="warning" icon={CircleAlert} title="No se pudo cargar la bandeja">
        {billingErrorMessage(error)}
      </Callout>
    );
  }
  if (isLoading || !data) return <Skeleton className="h-40 rounded-xl" />;

  const rows = filter === "open" ? data.filter((r) => r.status === "received" || r.status === "approved") : data;
  const tenantForApprove = approving?.tenant_id ?? (UUID.test(tenantInput.trim()) ? tenantInput.trim() : null);

  return (
    <>
      <Segmented<Filter>
        aria-label="Filtro de arrepentimientos"
        value={filter}
        onChange={setFilter}
        options={[
          { value: "open", label: "Para resolver" },
          { value: "all", label: "Todos" },
        ]}
      />

      {rows.length === 0 ? (
        <div className="mt-3 rounded-xl border border-border bg-card">
          <EmptyState
            compact
            icon={Undo2}
            title="Sin pedidos para resolver"
            description="Cuando alguien use el botón de arrepentimiento aparece acá, con su código."
          />
        </div>
      ) : (
        <ul className="mt-3 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {rows.map((r) => {
            const mpCount = mpRefundablePayments(r).length;
            const payCount = r.refund_plan?.payments.length ?? 0;
            return (
              <li key={r.id} className="flex flex-col gap-3 px-4 py-4 lg:flex-row lg:items-center">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-mono text-sm font-semibold">{r.code}</span>
                    <Badge tone={TONE[r.status]}>{WITHDRAWAL_STATUS_LABELS[r.status] ?? r.status}</Badge>
                    {r.status === "received" && (
                      <Badge tone={r.in_term ? "success" : "danger"}>{r.in_term ? "En término" : "Fuera de término"}</Badge>
                    )}
                    {r.tenant_id ? (
                      <Link href={`/internal/tenants/${r.tenant_id}?tab=cuenta` as Route} className="truncate font-medium hover:underline">
                        {r.tenant_name ?? "Negocio"}
                      </Link>
                    ) : (
                      <span className="text-sm text-warning">Sin negocio vinculado</span>
                    )}
                  </div>
                  <p className="mt-1 break-words text-xs text-muted-foreground">
                    {r.source === "owner" ? "Desde el panel del dueño" : "Desde la web pública"} · {r.email}
                    {r.doc_number ? ` · Doc. ${r.doc_number}` : ""}
                    {r.full_name ? ` · ${r.full_name}` : ""} · {when(r.created_at)}
                    {r.deadline_date ? ` · plazo hasta el ${formatDay(r.deadline_date)}` : ""}
                  </p>
                  {r.reason && <p className="mt-1 text-sm text-muted-foreground">{r.reason}</p>}
                  {r.refund_amount_cents !== null && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Reintegro: <span className="font-medium tabular-nums text-foreground">{formatCents(r.refund_amount_cents)}</span>
                      {payCount ? ` en ${payCount} pago${payCount === 1 ? "" : "s"}` : ""}
                      {r.refund_method ? ` · ${r.refund_method}` : ""}
                      {r.refund_reference ? ` · Ref. ${r.refund_reference}` : ""}
                    </p>
                  )}
                  {r.resolution_note && <p className="mt-1 text-xs text-muted-foreground">{r.resolution_note}</p>}
                </div>
                {canOperate && (
                  <div className="flex flex-wrap items-center gap-2">
                    {r.status === "received" && (
                      <>
                        {(r.source === "public" || !r.in_term) && (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              setRejecting({ r, action: r.tenant_id && !r.in_term ? "reject_out_of_term" : "reject_no_contract" })
                            }
                          >
                            <X size={15} aria-hidden /> Rechazar
                          </Button>
                        )}
                        <Button
                          size="sm"
                          onClick={() => {
                            setTenantInput("");
                            setApproving(r);
                          }}
                        >
                          <Check size={15} aria-hidden /> Aprobar
                        </Button>
                      </>
                    )}
                    {r.status === "approved" && (
                      <>
                        {mpCount > 0 && (
                          <Button
                            size="sm"
                            loading={m.mpRefund.isPending && m.mpRefund.variables === r.id}
                            onClick={async () => {
                              try {
                                const res = await m.mpRefund.mutateAsync(r.id);
                                toast({
                                  title: res.marked
                                    ? "Reintegrado por Mercado Pago"
                                    : res.ok
                                      ? "Mercado Pago devolvió los pagos: registrá a mano el resto"
                                      : "Mercado Pago no devolvió todos los pagos",
                                  variant: res.ok ? "success" : "error",
                                });
                              } catch (e) {
                                toast({ title: "No se pudo reintegrar", description: billingErrorMessage(e), variant: "error" });
                              }
                            }}
                          >
                            <HandCoins size={15} aria-hidden /> Reintegrar por Mercado Pago
                          </Button>
                        )}
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            setMethod("transfer");
                            setReference("");
                            setManual(r);
                          }}
                        >
                          Registrar reintegro manual
                        </Button>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <ReasonDialog
        open={approving !== null}
        onOpenChange={(o) => !o && setApproving(null)}
        title={`Aprobar ${approving?.code ?? ""}`}
        description={
          approving?.source === "public"
            ? "Pedido de la web: verificá que el email y el documento sean del titular antes de aprobar. La suscripción se cancela ya, se congela el reintegro de todo lo pagado desde la contratación y se cancela el débito automático de Mercado Pago."
            : "La suscripción se cancela ya, se congela el reintegro de todo lo pagado desde la contratación y se cancela el débito automático de Mercado Pago."
        }
        confirmLabel="Aprobar y cancelar la suscripción"
        danger
        loading={m.resolve.isPending}
        extra={
          approving && !approving.tenant_id ? (
            <Input
              label="ID del negocio"
              value={tenantInput}
              onChange={(e) => setTenantInput(e.target.value)}
              hint="El pedido llegó de la web pública sin negocio. Copiá el ID desde la ficha del negocio."
              error={tenantInput && !UUID.test(tenantInput.trim()) ? "No es un ID válido" : undefined}
            />
          ) : undefined
        }
        onConfirm={async (note) => {
          if (!approving || !tenantForApprove) {
            toast({ title: "Falta el negocio", variant: "error" });
            return;
          }
          try {
            await m.resolve.mutateAsync({ id: approving.id, action: "approve", tenantId: tenantForApprove, note });
            await cancelTenantPreapproval(tenantForApprove);
            toast({ title: "Pedido aprobado y suscripción cancelada", variant: "success" });
            setApproving(null);
          } catch (e) {
            toast({ title: "No se pudo aprobar", description: billingErrorMessage(e), variant: "error" });
          }
        }}
      />

      <ReasonDialog
        open={rejecting !== null}
        onOpenChange={(o) => !o && setRejecting(null)}
        title={rejecting?.action === "reject_out_of_term" ? "Rechazar por fuera de término" : "Rechazar: sin contratación"}
        description={
          rejecting?.action === "reject_out_of_term"
            ? "Sólo si el pedido se hizo después de los 10 días corridos desde la contratación. El motivo le llega por email."
            : "El email o el documento no corresponden a una contratación del titular. El motivo le llega por email."
        }
        confirmLabel="Rechazar"
        danger
        loading={m.resolve.isPending}
        onConfirm={async (note) => {
          if (!rejecting) return;
          try {
            await m.resolve.mutateAsync({ id: rejecting.r.id, action: rejecting.action, note });
            toast({ title: "Pedido rechazado", variant: "success" });
            setRejecting(null);
          } catch (e) {
            toast({ title: "No se pudo rechazar", description: billingErrorMessage(e), variant: "error" });
          }
        }}
      />

      <ReasonDialog
        open={manual !== null}
        onOpenChange={(o) => !o && setManual(null)}
        title={`Registrar reintegro ${manual?.code ?? ""}`}
        description={
          manual?.refund_amount_cents != null
            ? `Registrá que devolviste ${formatCents(manual.refund_amount_cents)}. Si el pago fue por Mercado Pago usá Reintegrar por Mercado Pago, así no se devuelve dos veces. Se anulan los cargos, se revierten los pagos y queda la nota de crédito pendiente.`
            : undefined
        }
        confirmLabel="Registrar reintegro"
        loading={m.markRefunded.isPending}
        extra={
          <div className="space-y-4">
            <Select<ManualMethod>
              label="Medio"
              value={method}
              onChange={setMethod}
              options={[
                { value: "transfer", label: "Transferencia" },
                { value: "cash", label: "Efectivo" },
                { value: "other", label: "Otro" },
              ]}
            />
            <Input
              label="Referencia"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              hint="Número de operación o de transferencia."
              maxLength={500}
            />
          </div>
        }
        onConfirm={async (note) => {
          if (!manual) return;
          try {
            const ref = [reference.trim(), note].filter(Boolean).join(" · ").slice(0, 500);
            await m.markRefunded.mutateAsync({ id: manual.id, method, reference: ref });
            toast({ title: "Reintegro registrado", variant: "success" });
            setManual(null);
          } catch (e) {
            toast({ title: "No se pudo registrar", description: billingErrorMessage(e), variant: "error" });
          }
        }}
      />
    </>
  );
}
WithdrawalInbox.displayName = "WithdrawalInbox";
