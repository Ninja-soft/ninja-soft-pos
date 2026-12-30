import { headers } from "next/headers";
import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import { AboutScreen } from "@/components/about/AboutScreen";
import { APP_VERSION, baseReport } from "@/lib/health";
import { releaseTimeline } from "@/lib/releases/history";

export const metadata: Metadata = { title: "Acerca de" };

// Acerca de (PRD-64 · ADR-194) en el panel interno: lo mismo que ve el
// cliente más el link al registro técnico de cada versión (docs/releases/).
export default async function InternalAcercaDePage() {
  const supabase = await createClient({ scope: "internal" });
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const report = baseReport(process.env);

  return (
    <AboutScreen
      system={{
        version: APP_VERSION,
        commit: report.commit,
        env: report.env,
        host: (await headers()).get("host"),
        user: user?.email ?? "",
        business: "Panel interno NinjaSoft",
      }}
      releases={releaseTimeline()}
      showTechnical
    />
  );
}
