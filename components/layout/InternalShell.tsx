"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { VersionFooter, type BuildInfo } from "@/components/about/VersionFooter";
import dynamic from "next/dynamic";
import { usePathname, useRouter } from "next/navigation";
import {
  Bell,
  BookOpenCheck,
  Boxes,
  Building2,
  ChevronDown,
  Compass,
  Handshake,
  Info,
  CreditCard,
  KeyRound,
  Landmark,
  LayoutDashboard,
  LogOut,
  FileCheck2,
  HandCoins,
  Mail,
  Menu,
  Moon,
  ScrollText,
  ShieldCheck,
  Siren,
  Sparkles,
  Store,
  Sun,
  Tag,
  Timer,
  UserCog,
  Users,
  Webhook,
  X,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { getCurrentUser } from "@/lib/supabase/currentUser";
import { fetchMyMembership } from "@/lib/tenant/myMembership";
import { cn } from "@/lib/utils/cn";
import { capitalizeName } from "@/lib/utils/format";
import { useTheme } from "@/lib/theme/ThemeProvider";
import { Isotype, WordmarkPos } from "@/components/brand/Logo";
import { Avatar } from "@/components/ui/Avatar";
import { MountWhenOpened } from "@/components/ui/MountWhenOpened";

// Modales del menú de usuario: chunks aparte y montados recién al abrirlos.
const ChangePasswordModal = dynamic(
  () => import("@/components/ui/ChangePasswordModal").then((m) => m.ChangePasswordModal),
  { ssr: false },
);
const ProfileEditModal = dynamic(
  () => import("@/components/account/ProfileEditModal").then((m) => m.ProfileEditModal),
  { ssr: false },
);
import { PinQuickAccess } from "@/components/security/PinQuickAccess";
import { InactivityGuard } from "@/components/system/InactivityGuard";
import {
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownSeparator,
  DropdownTrigger,
} from "@/components/ui/Dropdown";

const NAV = [
  { href: "/internal", label: "Inicio", icon: LayoutDashboard },
  { href: "/internal/tenants", label: "Negocios", icon: Building2 },
  { href: "/internal/cobranza", label: "Cobranzas", icon: Landmark },
  // Participación del staff (F21 · ADR-121): super_admin ve el panel; el resto, lo suyo.
  { href: "/internal/participacion", label: "Participación", icon: HandCoins },
  { href: "/internal/usuarios", label: "Usuarios", icon: Users },
  { href: "/internal/staff", label: "Staff", icon: ShieldCheck },
  { href: "/internal/emails", label: "Emails", icon: Mail },
  { href: "/internal/pagos", label: "Pagos", icon: CreditCard },
  { href: "/internal/mercadolibre", label: "Mercado Libre", icon: Handshake },
  { href: "/internal/planes", label: "Planes", icon: Tag },
  { href: "/internal/notificaciones", label: "Notificaciones", icon: Bell },
  { href: "/internal/onboarding", label: "Onboarding", icon: Compass },
  { href: "/internal/addons", label: "Complementos", icon: Sparkles },
  { href: "/internal/catalogos", label: "Catálogos", icon: Boxes },
  { href: "/internal/webhooks", label: "Webhooks", icon: Webhook },
  // Incidentes de operación y alertas por email (OPS-36 · ADR-230).
  { href: "/internal/ops", label: "Incidentes", icon: Siren },
  // Estado de los jobs de pg_cron, sólo lectura (OPS-37 · ADR-265).
  { href: "/internal/ops/crons", label: "Crons", icon: Timer },
  { href: "/internal/arca", label: "ARCA", icon: FileCheck2 },
  // Runbooks de soporte (F16 · H85, ADR-091).
  { href: "/internal/runbooks", label: "Runbooks", icon: BookOpenCheck },
  { href: "/internal/audit", label: "Auditoría", icon: ScrollText },
];
const LEVEL_LABELS: Record<string, string> = {
  super_admin: "Super admin",
  admin: "Admin",
  support: "Soporte",
};

export function InternalShell({
  email,
  level,
  build,
  children,
}: {
  email: string;
  level: string | null;
  /** Versión y commit del build para el pie del menú (PRD-71). */
  build?: BuildInfo;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { theme, toggleTheme } = useTheme();
  const [drawer, setDrawer] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const [pfOpen, setPfOpen] = useState(false);
  const isDark = theme === "ninja-dark" || theme === "ninja-noir";
  // La sección más específica que contiene la ruta (/internal/ops/crons no marca también Incidentes).
  const activeHref =
    pathname === "/internal"
      ? "/internal"
      : NAV.filter((it) => it.href !== "/internal" && (pathname === it.href || pathname.startsWith(it.href + "/")))
          .sort((a, b) => b.href.length - a.href.length)[0]?.href ?? null;

  const { data: me, isLoading: meLoading } = useQuery({
    queryKey: ["internal-shell-profile"],
    queryFn: async () => {
      const supabase = createClient();
      const user = await getCurrentUser();
      if (!user) return null;
      // Cuenta (users) con fallback a la foto/nombre de membresía (POS).
      const [acc, mem] = await Promise.all([
        supabase.from("users").select("full_name, avatar_url").eq("id", user.id).maybeSingle(),
        // Membresía del negocio ACTIVO (con dos membresías no vale cualquiera).
        fetchMyMembership<{ display_name: string | null; avatar: string | null }>(
          supabase,
          user,
          "display_name, avatar",
        ),
      ]);
      return {
        full_name: acc.data?.full_name ?? mem?.display_name ?? null,
        avatar_url: acc.data?.avatar_url ?? mem?.avatar ?? null,
      };
    },
  });
  const name = me?.full_name || email;

  async function signOut() {
    await createClient().auth.signOut();
    router.push("/login");
    router.refresh();
  }

  const nav = (
    <nav className="flex h-full min-h-0 flex-col p-3">
      <Link
        href="/internal"
        onClick={() => setDrawer(false)}
        className="mb-1 flex shrink-0 items-center gap-2.5 px-2 py-2"
      >
        <Isotype className="h-8 w-auto" priority />
        <span className="flex flex-col items-start leading-none">
          {/* Logo oficial NinjaPos: versión clara u oscura según el tema. */}
          <WordmarkPos className="h-5 w-auto" priority />
          <span className="mt-1 text-[10px] font-bold uppercase tracking-[0.22em] text-ninja-flameSoft">
            Panel interno
          </span>
        </span>
      </Link>
      {/* Secciones: scroll propio cuando no entran; el pie queda fijo. */}
      <div className="slim-scrollbar -mx-1 mt-2 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-1">
        {NAV.map((it) => {
          const Icon = it.icon;
          const active = it.href === activeHref;
          return (
            <Link
              key={it.href}
              href={it.href as never}
              onClick={() => setDrawer(false)}
              className={cn(
                "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition",
                active
                  ? "bg-ninja-flame/15 font-medium text-ninja-flameSoft"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              <Icon size={17} />
              {it.label}
            </Link>
          );
        })}
      </div>

      {/* Pie compacto (igual que el del POS, ADR-134): avatar, nombre completo
          arriba (hasta 2 líneas) y nivel abajo; Mis PINes y Volver al POS como
          íconos al lado, centrados en vertical. */}
      <div className="mt-3 flex shrink-0 items-center gap-0.5 border-t border-border pt-3">
        <Dropdown>
          <DropdownTrigger asChild>
            <button
              title={email}
              className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1 text-left transition hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {/* Mientras carga el perfil, sólo el spinner: nada de email partido. */}
              <Avatar name={name} avatar={me?.avatar_url} size={28} loading={meLoading} />
              {!meLoading && (
                <span className="flex min-w-0 flex-1 flex-col">
                  <span
                    className={cn(
                      "text-sm font-medium leading-tight text-foreground",
                      name === email ? "truncate" : "line-clamp-2 break-words",
                    )}
                  >
                    {name === email ? name : capitalizeName(name)}
                  </span>
                  <span className="truncate text-[11px] font-medium leading-tight text-ninja-flameSoft">
                    {level ? LEVEL_LABELS[level] ?? level : "Staff"}
                  </span>
                </span>
              )}
            </button>
          </DropdownTrigger>
          <DropdownContent align="start" side="top" className="w-[232px]">
            <DropdownLabel>{email}</DropdownLabel>
            <DropdownItem
              onSelect={(e) => {
                e.preventDefault();
                toggleTheme();
              }}
            >
              {isDark ? <Sun size={15} /> : <Moon size={15} />}
              {isDark ? "Modo claro" : "Modo oscuro"}
            </DropdownItem>
            <DropdownItem onSelect={() => setPfOpen(true)}>
              <UserCog size={15} /> Editar mi perfil
            </DropdownItem>
            <DropdownItem onSelect={() => setPwOpen(true)}>
              <KeyRound size={15} /> Cambiar contraseña
            </DropdownItem>
            {/* MFA del staff (SEC-23, ADR-186). */}
            <DropdownItem onSelect={() => router.push("/internal/seguridad/mfa")}>
              <ShieldCheck size={15} /> Verificación en dos pasos
            </DropdownItem>
            {/* Versión, historial y registro técnico de cada deploy (PRD-64). */}
            <DropdownItem
              onSelect={() => {
                setDrawer(false);
                router.push("/internal/acerca-de");
              }}
            >
              <Info size={15} /> Acerca de
            </DropdownItem>
            <DropdownSeparator />
            <DropdownItem onSelect={signOut} className="text-destructive">
              <LogOut size={15} /> Cerrar sesión
            </DropdownItem>
          </DropdownContent>
        </Dropdown>
        <PinQuickAccess />
        <Link
          href="/dashboard"
          onClick={() => setDrawer(false)}
          title="Volver al POS"
          aria-label="Volver al POS"
          className="grid h-10 w-9 shrink-0 place-items-center rounded-lg text-ninja-flameSoft transition hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Store size={17} aria-hidden />
        </Link>
      </div>
      {build && (
        <VersionFooter build={build} href="/internal/acerca-de" onNavigate={() => setDrawer(false)} className="mt-1 shrink-0" />
      )}
    </nav>
  );

  return (
    <div className="flex min-h-dvh">
      {/* Auto-logout por inactividad: aplica también al staff. */}
      <InactivityGuard />
      <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 border-r border-border bg-background/60 glass-blur lg:block">
        {nav}
      </aside>

      {drawer && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="absolute inset-0 bg-black/50" onClick={() => setDrawer(false)} />
          <aside className="absolute left-0 top-0 h-full w-64 border-r border-border bg-popover pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)]">
            <button
              onClick={() => setDrawer(false)}
              className="absolute right-3 top-3 text-muted-foreground"
              aria-label="Cerrar menú"
            >
              <X size={18} />
            </button>
            {nav}
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-40 flex h-[calc(3.5rem+env(safe-area-inset-top))] items-center gap-3 border-b border-border bg-background/70 px-4 pt-[env(safe-area-inset-top)] glass-blur lg:hidden">
          <button onClick={() => setDrawer(true)} aria-label="Abrir menú">
            <Menu size={20} />
          </button>
          <Isotype className="h-6 w-auto" />
          <WordmarkPos className="h-5 w-auto" />
          <span className="text-xs font-semibold text-ninja-flameSoft">Interno</span>
        </header>

        <main className="app-bg min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-6xl px-4 pb-[calc(2.5rem+env(safe-area-inset-bottom))] pt-6 sm:px-6 sm:pt-8">{children}</div>
        </main>
      </div>

      <MountWhenOpened open={pwOpen}>
        <ChangePasswordModal open={pwOpen} onOpenChange={setPwOpen} />
      </MountWhenOpened>
      <MountWhenOpened open={pfOpen}>
        <ProfileEditModal open={pfOpen} onOpenChange={setPfOpen} />
      </MountWhenOpened>
    </div>
  );
}
