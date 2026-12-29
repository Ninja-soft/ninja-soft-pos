"use client";

// =============================================================================
// Botón de arrepentimiento en el panel del dueño (FIS-055 · ADR-237): visible
// mientras corren los 10 días corridos desde la contratación (Ley 24.240 art.
// 34) o mientras hay un pedido. El plazo y el alta los resuelve la base
// (my_withdrawal_status / owner_withdraw_subscription); la UI no decide nada.
// Al pedirlo se pausa el débito de Mercado Pago (best effort, como la baja).
// =============================================================================

import { useState } from "react";
import { Undo2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import { OWNER_WITHDRAWAL_COPY as C, WITHDRAWAL_STATUS_LABELS } from "@/lib/legal/arrepentimiento";
import { billingErrorMessage, formatDay } from "@/lib/billing/ledger";
import { useMyWithdrawalStatus, useOwnerWithdraw, type WithdrawalStatus } from "@/modules/billing/withdrawal";
import { setSubscriptionPreapprovalPaused } from "@/modules/saas/subscriptionBilling";

const TONE: Record<WithdrawalStatus, "warning" | "info" | "success" | "danger" | "neutral"> = {
  received: "warning",
  approved: "info",
  refunded: "success",
  rejected_out_of_term: "danger",
  rejected_no_contract: "neutral",
};

export function WithdrawalCard() {
  const { toast } = useToast();
  const { data } = useMyWithdrawalStatus();
  const withdraw = useOwnerWithdraw();
  const [open, setOpen] = useState(false);

  if (!data) return null;
  const req = data.request;
  if (!data.eligible && !req) return null;
  const deadline = data.deadline_date ? formatDay(data.deadline_date) : "";

  return (
    <Card className="mt-3">
      <CardContent className="p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              <Undo2 size={16} className="text-ninja-flameSoft" aria-hidden />
              {C.title}
              {req && <Badge tone={TONE[req.status]}>{WITHDRAWAL_STATUS_LABELS[req.status] ?? req.status}</Badge>}
            </div>
            {req ? (
              <p className="mt-1 text-sm text-muted-foreground">
                Código <span className="font-mono font-semibold text-foreground">{req.code}</span>
                {req.resolution_note ? ` · ${req.resolution_note}` : ""}
              </p>
            ) : (
              <p className="mt-1 text-sm text-muted-foreground">{C.body(deadline)}</p>
            )}
          </div>
          {data.eligible && (
            <Button variant="secondary" size="sm" onClick={() => setOpen(true)} className="shrink-0">
              <Undo2 size={15} aria-hidden /> {C.cta}
            </Button>
          )}
        </div>
      </CardContent>

      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={C.confirmTitle}
        description={C.confirmBody}
        confirmLabel={C.confirmCta}
        danger
        withReason={false}
        loading={withdraw.isPending}
        onConfirm={async () => {
          try {
            const r = await withdraw.mutateAsync("");
            setOpen(false);
            if (r.status === "rejected_out_of_term") {
              toast({ title: C.outOfTerm(r.deadline_date ? formatDay(r.deadline_date) : ""), variant: "error" });
              return;
            }
            toast({ title: C.received(r.code), variant: "success" });
            try {
              await setSubscriptionPreapprovalPaused("pause");
            } catch {
              /* la base ya marcó la baja; MP se reintenta desde la suscripción. */
            }
          } catch (e) {
            toast({ title: "No se pudo enviar el pedido", description: billingErrorMessage(e), variant: "error" });
          }
        }}
      />
    </Card>
  );
}
WithdrawalCard.displayName = "WithdrawalCard";
