// =============================================================================
// Apps autenticadoras para el MFA TOTP del staff (SEC-23 · ADR-186).
//
// TOTP no informa qué app genera el código: el servidor sólo ve el código.
// La app que elige la persona al enrolar se guarda en el `friendly_name` del
// factor de Supabase ("Google Authenticator · 2026-12-28 10:00"). El sello de
// fecha va porque Supabase exige friendly_name único por usuario. Se eligió
// friendly_name (y no user_metadata) porque viaja con el factor: si se borra
// el factor, se va con él, y no hace falta escribir nada más que el enroll.
// Factores viejos ("NinjaSoft 2026-…") no tienen app: se resuelven a null.
// =============================================================================

export type AuthenticatorAppKey =
  | "google_authenticator"
  | "microsoft_authenticator"
  | "authy"
  | "onepassword"
  | "other";

export type AuthenticatorApp = {
  key: AuthenticatorAppKey;
  /** Nombre visible (y prefijo del friendly_name). */
  label: string;
  /** Nombre corto para textos ("Abrí Authy…"). */
  shortName: string;
  /** Logo SVG local, fondo transparente. `other` no tiene: usa un ícono. */
  logo: string | null;
  /** Links de descarga oficiales. */
  downloads: { label: string; href: string }[];
  /** Cómo agregar la cuenta escaneando el QR, en esa app. */
  scanSteps: string;
};

export const AUTHENTICATOR_APPS: readonly AuthenticatorApp[] = [
  {
    key: "google_authenticator",
    label: "Google Authenticator",
    shortName: "Google Authenticator",
    logo: "/images/authenticators/google-authenticator.svg",
    downloads: [
      { label: "App Store", href: "https://apps.apple.com/app/google-authenticator/id388497605" },
      { label: "Google Play", href: "https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2" },
    ],
    scanSteps: "Tocá el botón + y elegí Escanear un código QR.",
  },
  {
    key: "microsoft_authenticator",
    label: "Microsoft Authenticator",
    shortName: "Microsoft Authenticator",
    logo: "/images/authenticators/microsoft-authenticator.svg",
    downloads: [
      { label: "App Store", href: "https://apps.apple.com/app/microsoft-authenticator/id983156458" },
      { label: "Google Play", href: "https://play.google.com/store/apps/details?id=com.azure.authenticator" },
    ],
    scanSteps: "Tocá + → Otra cuenta (Google, Facebook, etc.) y escaneá el código QR.",
  },
  {
    key: "authy",
    label: "Authy (Twilio)",
    shortName: "Authy",
    logo: "/images/authenticators/authy.svg",
    downloads: [
      { label: "App Store", href: "https://apps.apple.com/app/twilio-authy/id494168017" },
      { label: "Google Play", href: "https://play.google.com/store/apps/details?id=com.authy.authy" },
    ],
    scanSteps: "Tocá + (Agregar cuenta) y elegí Escanear código QR.",
  },
  {
    key: "onepassword",
    label: "1Password",
    shortName: "1Password",
    logo: "/images/authenticators/1password.svg",
    downloads: [{ label: "Descargar", href: "https://1password.com/downloads" }],
    scanSteps: "Creá un ítem de inicio de sesión para NinjaSoft, agregá el campo Contraseña de un solo uso y escaneá el QR.",
  },
  {
    key: "other",
    label: "Otra app",
    shortName: "tu app autenticadora",
    logo: null,
    downloads: [],
    scanSteps: "Buscá la opción Agregar cuenta y escaneá el código QR. Sirve cualquier app compatible con TOTP.",
  },
];

/** Las apps con logo (para mostrar "compatible con"). */
export const BRANDED_AUTHENTICATOR_APPS = AUTHENTICATOR_APPS.filter((a) => a.logo !== null);

export function isAuthenticatorAppKey(k: unknown): k is AuthenticatorAppKey {
  return typeof k === "string" && AUTHENTICATOR_APPS.some((a) => a.key === k);
}

export function getAuthenticatorApp(key: AuthenticatorAppKey): AuthenticatorApp {
  return AUTHENTICATOR_APPS.find((a) => a.key === key)!;
}

const SEP = " · ";

/** friendly_name para supabase.auth.mfa.enroll: "<App> · <yyyy-mm-dd hh:mm>". */
export function buildFactorFriendlyName(key: AuthenticatorAppKey, now: Date = new Date()): string {
  const stamp = now.toISOString().slice(0, 16).replace("T", " ");
  const name = key === "other" ? "App autenticadora" : getAuthenticatorApp(key).label;
  return `${name}${SEP}${stamp}`;
}

const ALIASES: { key: Exclude<AuthenticatorAppKey, "other">; re: RegExp }[] = [
  { key: "google_authenticator", re: /google/ },
  { key: "microsoft_authenticator", re: /microsoft|\bms\b/ },
  { key: "authy", re: /authy|twilio/ },
  { key: "onepassword", re: /1\s*password|one\s*password/ },
];

/**
 * App de un factor a partir de su friendly_name, o null si no se sabe
 * (factores creados antes de elegir app, o "App autenticadora").
 */
export function appFromFriendlyName(name: string | null | undefined): Exclude<AuthenticatorAppKey, "other"> | null {
  const n = (name ?? "").toLowerCase();
  if (!n) return null;
  return ALIASES.find((a) => a.re.test(n))?.key ?? null;
}

/** Nombre a mostrar del factor, sin el sello de fecha. */
export function factorDisplayName(name: string | null | undefined): string {
  const app = appFromFriendlyName(name);
  if (app) return getAuthenticatorApp(app).label;
  const base = (name ?? "").split(SEP)[0]?.trim();
  if (!base || /^ninjasoft\b/i.test(base)) return "App autenticadora";
  return base;
}
