import { KeyRound } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { getAuthenticatorApp, type AuthenticatorAppKey } from "@/lib/auth/authenticatorApps";

// Logo de una app autenticadora (SEC-23). SVG locales con fondo transparente
// en public/images/authenticators; uso nominativo, sólo para identificar la
// app. "Otra app" no tiene logo: se dibuja una llave en el color del texto.
export function AuthenticatorLogo({
  app,
  size = 32,
  className,
  decorative = false,
}: {
  app: AuthenticatorAppKey;
  size?: number;
  className?: string;
  /** true cuando el nombre ya está escrito al lado (alt vacío). */
  decorative?: boolean;
}) {
  const info = getAuthenticatorApp(app);
  if (!info.logo) {
    return (
      <KeyRound
        width={size}
        height={size}
        strokeWidth={1.5}
        className={cn("shrink-0 text-muted-foreground", className)}
        aria-hidden={decorative || undefined}
        aria-label={decorative ? undefined : info.label}
        role={decorative ? undefined : "img"}
      />
    );
  }
  return (
    // SVG chico y local: <img> evita el pipeline de next/image (no optimiza SVG).
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={info.logo}
      alt={decorative ? "" : info.label}
      width={size}
      height={size}
      className={cn("shrink-0 object-contain", className)}
      style={{ width: size, height: size }}
    />
  );
}
AuthenticatorLogo.displayName = "AuthenticatorLogo";
