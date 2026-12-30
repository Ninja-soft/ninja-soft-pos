import { Timer } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { CronStatusPanel } from "@/components/internal/ops/CronStatusPanel";

// Panel de crons (OPS-37 · ADR-265): estado de los jobs de pg_cron por
// internal_cron_status() (staff con internal_scope()). Sólo lectura: no pausa
// ni edita jobs.
export default function InternalCronsPage() {
  return (
    <>
      <PageHeader
        eyebrow="Operaciones"
        title="Crons"
        icon={Timer}
        description="Jobs de pg_cron: última corrida, fallos en 24 h y 7 días. En rojo si falló en la última hora o está trabado (la última corrida es más vieja que el doble de su intervalo); en ámbar si tuvo fallos en 24 h."
      />
      <CronStatusPanel />
    </>
  );
}
