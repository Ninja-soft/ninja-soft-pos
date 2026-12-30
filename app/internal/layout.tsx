import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { InternalShell } from "@/components/layout/InternalShell";
import { APP_VERSION, baseReport } from "@/lib/health";

export default async function InternalLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createClient({ scope: "internal" });
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login-internal");

  const meta = (user.app_metadata as {
    is_internal?: boolean;
    internal_level?: string;
  } | null) ?? null;
  if (meta?.is_internal !== true) redirect("/dashboard");

  return (
    <InternalShell
      email={user.email ?? ""}
      level={meta?.internal_level ?? null}
      build={{ version: APP_VERSION, commit: baseReport(process.env).commit }}
    >
      {children}
    </InternalShell>
  );
}
