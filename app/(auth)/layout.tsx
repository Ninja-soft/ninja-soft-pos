"use client";

import Link from "next/link";
import type { Route } from "next";
import { Undo2 } from "lucide-react";
import { usePathname } from "next/navigation";
import { UserRound } from "lucide-react";
import { LogoNinjaPos, LogoNinjaSoft } from "@/components/brand/Logo";
import { ValuePanel } from "@/components/auth/ValuePanel";
import { RememberedBusinessChip } from "@/components/auth/RememberedBusinessChip";
import { cn } from "@/lib/utils/cn";
import { LAST_BUSINESS_KEY } from "@/lib/auth/rememberedBusiness";
import { WITHDRAWAL_LINK_LABEL, WITHDRAWAL_PATH } from "@/lib/legal/arrepentimiento";

// Layout de auth (login, signup, recuperar, blanquear, login interno).
// Desktop (lg+): dos columnas, panel de marca fijo a la izquierda y el
// formulario a la derecha. En signup el panel se angosta (40%) y la columna del
// formulario se ensancha (hasta 720px) para el wizard en grilla; el resto de las
// pantallas mantiene el formulario de 420px. Celular: una columna limpia con el
// logo arriba.
// Sigue el tema del usuario (ninja-dark por defecto, ver ThemeProvider): el
// fondo de la columna del formulario es el plano del tema, sin manchas ni
// degradados (los destellos son sólo del panel de marca, ADR-247).
const LAST_BUSINESS_SCRIPT = `try{var v=JSON.parse(localStorage.getItem(${JSON.stringify(
  LAST_BUSINESS_KEY,
)})||"null");var d=document.documentElement;if(location.pathname==="/login"&&v&&typeof v.name==="string"&&v.name.trim()&&typeof v.logoUrl==="string"&&/^(https?:|data:image\\/)/i.test(v.logoUrl)){d.setAttribute("data-last-business","")}else{d.removeAttribute("data-last-business")}}catch(e){}`;

/** "Ingreso staff": el login propio del panel interno (/login-internal). */
const STAFF_LOGIN_HREF = "/login-internal";

export default function AuthLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const isSignup = pathname === "/signup";
  const isLogin = pathname === "/login";
  const width = isSignup ? "max-w-[420px] sm:max-w-[720px]" : "max-w-[420px]";

  return (
    <div
      className={cn(
        "min-h-screen bg-background text-foreground lg:grid",
        isSignup
          ? "lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
          : "lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]",
      )}
    >
      {/* Antes de pintar (y de hidratar): marca <html data-last-business> si
          este dispositivo recuerda un negocio, para que el panel de /login
          muestre desde el primer cuadro el skeleton y el titular correctos.
          Sólo lee localStorage; la validación real está en
          lib/auth/rememberedBusiness.ts. */}
      <script dangerouslySetInnerHTML={{ __html: LAST_BUSINESS_SCRIPT }} />
      <ValuePanel />

      <div className={cn("flex min-h-screen flex-col px-4 sm:px-8", isSignup && "xl:px-12")}>
        <main
          className={cn(
            "flex flex-1 flex-col justify-center",
            isSignup ? "py-10 lg:py-8" : "py-10 sm:py-14",
          )}
        >
          <div className={cn("mx-auto w-full", width)}>
            <Link
              href="/"
              aria-label="Ninja POS, ir al inicio"
              className="mb-10 flex w-fit rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background lg:hidden"
            >
              <LogoNinjaPos className="h-8 w-auto" priority />
            </Link>
            {/* Celular: el panel de marca no se ve; el negocio recordado va acá. */}
            {isLogin && <RememberedBusinessChip className="-mt-4 mb-8 lg:hidden" />}
            {children}
          </div>
        </main>

        <footer
          className={cn(
            "mx-auto flex w-full flex-wrap items-center justify-center gap-x-4 gap-y-3 border-t border-border text-xs text-muted-foreground lg:justify-between",
            width,
            isSignup ? "py-5" : "py-6",
          )}
        >
          {/* Res. 424/2020 SCI: link "Botón de arrepentimiento" de acceso
              directo desde la página de inicio, sin registro (FIS-055). */}
          <Link
            href={WITHDRAWAL_PATH as Route}
            className="inline-flex items-center gap-1.5 rounded-md px-1 py-1 text-sm font-semibold text-foreground underline underline-offset-4 outline-none transition hover:text-ninja-flameSoft focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Undo2 size={15} aria-hidden />
            {WITHDRAWAL_LINK_LABEL}
          </Link>
          {/* Columna derecha: marca y, en /login, el acceso del staff debajo
              (alineado a la derecha en desktop, centrado en mobile). */}
          <div className="flex flex-col items-center gap-2 lg:items-end">
            <span className="inline-flex items-center gap-2">
              <span>Un producto de</span>
              <a
                href="https://soft.ninja"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Ninja Soft (se abre en una pestaña nueva)"
                className="inline-flex rounded-sm opacity-80 outline-none transition hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                <LogoNinjaSoft className="h-4 w-auto" />
              </a>
            </span>
            {/* Acceso directo al panel interno (staff NinjaSoft): lleva al login
                interno, que al entrar va a /internal en vez del negocio. Sutil a
                propósito: gris, sin borde, sólo se resalta al pasar el mouse. Para
                quien no es staff no abre nada: app/internal/layout.tsx lo manda a /dashboard. */}
            {isLogin && (
              <Link
                href={STAFF_LOGIN_HREF}
                className="inline-flex items-center gap-1.5 rounded-sm text-muted-foreground/70 outline-none transition hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                <UserRound size={14} aria-hidden />
                Ingreso staff
              </Link>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
