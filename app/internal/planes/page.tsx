import { PlansManager } from "@/components/internal/plans/PlansManager";
import { InviteCodesCard } from "@/components/internal/plans/InviteCodesCard";
import { SupportWhatsappCard } from "@/components/internal/plans/SupportWhatsappCard";
import { Tag } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { createClient } from "@/lib/supabase/server";

export default async function InternalPlanesPage() {
  // Support ve el WhatsApp del soporte prioritario pero no lo cambia (SEC-48).
  const supabase = await createClient({ scope: "internal" });
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const level = (user?.app_metadata as { internal_level?: string } | undefined)?.internal_level ?? "admin";

  return (
    <>
      <PageHeader
        eyebrow="Comercial"
        title="Planes"
        icon={Tag}
        description={
          <>
            Creá y editá los planes globales: ícono, precio, prueba gratis, límites
            y funcionalidades incluidas. Los planes a medida por negocio se
            gestionan desde la ficha del tenant.
          </>
        }
      />

      <div className="mt-8">
        <PlansManager />
      </div>

      <div className="mt-10">
        <InviteCodesCard />
      </div>

      <div className="mt-10">
        <SupportWhatsappCard canEdit={level !== "support"} />
      </div>
    </>
  );
}
