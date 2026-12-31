"use client";

// Links de pago reutilizables (PAY-25, ADR-300). OPTIONAL `links_pago` (Pro+):
// la base lo exige al crear y la Edge pública al abrir el link; acá sólo se
// muestra el bloqueo. Dueño y encargado (la RLS de payment_links también).
import { useState } from "react";
import { Link2, Lock } from "lucide-react";
import { PageContainer, PageHeader } from "@/components/ui/PageHeader";
import { Button } from "@/components/ui/Button";
import { UpgradeModal } from "@/components/saas/UpgradeModal";
import { PaymentLinksPanel } from "@/components/payment-links/PaymentLinksPanel";
import { useFeature } from "@/modules/saas/gating";
import { useMyTenant } from "@/modules/tenants/hooks";

export default function LinksDePagoPage() {
  const enabled = useFeature("links_pago");
  const { data: me } = useMyTenant();
  const canManage = me?.role === "owner" || me?.role === "manager";
  const [upgradeOpen, setUpgradeOpen] = useState(false);

  const header = (
    <PageHeader
      eyebrow="Operación"
      title="Links de pago"
      icon={Link2}
      description="Links de Mercado Pago para compartir, con monto fijo o abierto, cantidad de pagos y vencimiento."
    />
  );

  if (enabled === false) {
    return (
      <PageContainer size="lg">
        {header}
        <div className="mt-8 rounded-lg bg-muted/40 p-8 text-center">
          <Lock className="mx-auto text-ninja-flameSoft" size={28} aria-hidden />
          <p className="mt-3 font-semibold">Los links de pago no están incluidos en tu plan</p>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
            Cobrá señas, cuotas o servicios con un link de Mercado Pago que se cierra solo al vencer o al llegar al tope de
            pagos.
          </p>
          <Button className="mt-4" onClick={() => setUpgradeOpen(true)}>
            Ver planes
          </Button>
          <UpgradeModal open={upgradeOpen} onOpenChange={setUpgradeOpen} featureKey="links_pago" featureLabel="Links de pago" />
        </div>
      </PageContainer>
    );
  }

  return (
    <PageContainer size="lg">
      {header}
      <div className="mt-6">
        {me && !canManage ? (
          <p className="text-sm text-muted-foreground">Sólo el dueño o el encargado pueden ver los links de pago.</p>
        ) : (
          <PaymentLinksPanel canManage={canManage} businessName={me?.name ?? null} />
        )}
      </div>
    </PageContainer>
  );
}
