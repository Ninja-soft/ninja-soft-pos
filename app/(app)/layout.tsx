import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { AppShell } from "@/components/layout/AppShell";
import { homePath } from "@/lib/auth/redirect";
import { businessDisplayNameOrNull } from "@/lib/branding/businessName";
import { fetchTradeName } from "@/lib/branding/tradeName";
import { APP_VERSION, baseReport } from "@/lib/health";
import type { Metadata, Route } from "next";

// ADR-124: el nombre del negocio en la pestaña ("Kiosco Juan · NinjaSoft POS"),
// con el nombre de fantasía si lo tiene. Ante cualquier error, el título de siempre.
export async function generateMetadata(): Promise<Metadata> {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    const tenantId = (user?.app_metadata as { current_tenant_id?: string } | null)?.current_tenant_id;
    if (!tenantId) return {};
    const [{ data: t }, tradeName] = await Promise.all([
      supabase.from("tenants").select("name").eq("id", tenantId).maybeSingle(),
      fetchTradeName(supabase, tenantId),
    ]);
    const name = businessDisplayNameOrNull({ tradeName, tenantName: (t as { name: string | null } | null)?.name });
    return name ? { title: `${name} · NinjaSoft POS` } : {};
  } catch {
    return {};
  }
}

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  // Sin negocio activo el panel no tiene qué cargar: staff → panel interno,
  // resto → onboarding. Evita un panel vacío o con errores al entrar.
  // ADR-161: en paralelo, si es Repartidor (no usa el panel: ni ventas ni
  // caja, va directo a su app). Sin la migración la RPC no existe y no cambia nada.
  const [{ data: membership }, { data: isDriver }] = await Promise.all([
    supabase.from("tenant_users").select("tenant_id").eq("user_id", user.id).eq("status", "active").limit(1).maybeSingle(),
    supabase.rpc("is_driver_member" as never),
  ]);
  if (!membership) {
    const isInternal = (user.app_metadata as { is_internal?: boolean } | null)?.is_internal === true;
    redirect(homePath({ isInternal, hasTenant: false }) as Route);
  }
  if (isDriver === true) redirect(homePath({ isInternal: false, hasTenant: true, isDriver: true }) as Route);

  // PRD-71: versión y commit del build al pie del menú (lo mismo que /api/health).
  const build = { version: APP_VERSION, commit: baseReport(process.env).commit };

  return (
    <AppShell email={user.email ?? ""} build={build}>
      {children}
    </AppShell>
  );
}
