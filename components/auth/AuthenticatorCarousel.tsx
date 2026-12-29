import { BRANDED_AUTHENTICATOR_APPS } from "@/lib/auth/authenticatorApps";
import { AuthenticatorLogo } from "@/components/auth/AuthenticatorLogo";
import { cn } from "@/lib/utils/cn";

// Apps autenticadoras compatibles en /login/mfa, estilo "foco en fila"
// (elegido por Lucas): los 4 logos en fila y se enciende uno por vez con su
// nombre debajo. Animación en globals.css (.mfa-spot-*), 2 s por logo; con
// prefers-reduced-motion quedan los 4 plenos y sin nombre rotando.
const STEP_S = 2;

export function AuthenticatorCarousel({ className }: { className?: string }) {
  const apps = BRANDED_AUTHENTICATOR_APPS;
  return (
    <div className={cn("flex flex-col items-center gap-3.5", className)}>
      <p className="sr-only">
        Funciona con {apps.map((a) => a.shortName).join(", ")} y otras apps.
      </p>
      <div aria-hidden className="flex flex-col items-center gap-3.5">
        <ul className="flex items-center gap-[26px]">
          {apps.map((a, i) => (
            <li key={a.key} className="mfa-spot-logo" style={{ animationDelay: `${i * STEP_S}s` }}>
              <AuthenticatorLogo app={a.key} size={46} decorative />
            </li>
          ))}
        </ul>
        <div className="mfa-spot-names relative h-[18px] w-full min-w-[16rem]">
          {apps.map((a, i) => (
            <span
              key={a.key}
              className="mfa-spot-name absolute inset-0 text-center text-[13px] leading-[18px] text-foreground"
              style={{ animationDelay: `${i * STEP_S}s` }}
            >
              {a.shortName}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
