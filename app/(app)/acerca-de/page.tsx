import { headers } from "next/headers";
import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import { AboutScreen } from "@/components/about/AboutScreen";
import { CurrentBranch } from "@/components/about/CurrentBranch";
import { businessDisplayNameOrNull } from "@/lib/branding/businessName";
import { fetchTradeName } from "@/lib/branding/tradeName";
import { APP_VERSION, baseReport } from "@/lib/health";
import { releaseTimeline } from "@/lib/releases/history";

export const metadata: Metadata = { title: "Acerca de" };

// Acerca de (PRD-64 · ADR-194) para el POS y el panel del dueño. Versión y
// commit salen del build (lo mismo que /api/health); el negocio, de la sesión.
export default async function AcercaDePage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const meta = (user?.app_metadata as { current_tenant_id?: string; is_internal?: boolean } | null) ?? null;
  const tenantId = meta?.current_tenant_id ?? null;
  let business: string | null = null;
  if (tenantId) {
    const [{ data: t }, tradeName] = await Promise.all([
      supabase.from("tenants").select("name").eq("id", tenantId).maybeSingle(),
      fetchTradeName(supabase, tenantId),
    ]);
    business = businessDisplayNameOrNull({ tradeName, tenantName: (t as { name: string | null } | null)?.name });
  }
  const report = baseReport(process.env);

  return (
    <AboutScreen
      system={{
        version: APP_VERSION,
        commit: report.commit,
        env: report.env,
        host: (await headers()).get("host"),
        user: user?.email ?? "",
        business: <CurrentBranch business={business} />,
      }}
      releases={releaseTimeline()}
      showTechnical={meta?.is_internal === true}
    />
  );
}
