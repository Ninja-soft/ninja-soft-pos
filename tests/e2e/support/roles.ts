import { BASE_URL, QA_TENANT_ID, SUPABASE_REF } from "./env";
import { buildSessionCookies, decodeJwt } from "./session";

// Sesiones del encargado y del solo lectura del tenant QA LOCAL (OPS-28). Las
// exporta scripts/e2e-local-setup.mjs (E2E_MANAGER_* / E2E_VIEWER_*) a partir
// de supabase/seed-e2e.sql. Nada de esto se imprime.

export type QaRole = "manager" | "viewer";

/** Tenant QA de supabase/seed-e2e.sql: el de prod tiene otro id. */
export const LOCAL_QA_TENANT_ID = "e2e00000-0000-4000-8000-000000000001";

const LOCAL_APP = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(BASE_URL);

function tokens(role: QaRole) {
  const p = role === "manager" ? "E2E_MANAGER" : "E2E_VIEWER";
  return {
    access: process.env[`${p}_ACCESS_TOKEN`] ?? "",
    refresh: process.env[`${p}_REFRESH_TOKEN`] ?? "",
  };
}

/**
 * Motivo para saltear, o null si se puede correr: hace falta la sesión del rol,
 * la app local, el tenant QA local y que el token sea de ese tenant. Nunca
 * corre contra producción (ni en el nightly, que no tiene estas sesiones).
 */
export function roleSkipReason(role: QaRole): string | null {
  const t = tokens(role);
  if (!t.access || !t.refresh || !SUPABASE_REF) {
    return `Sin sesión de ${role} (E2E_${role.toUpperCase()}_*): sólo en e2e-full (pnpm e2e:local)`;
  }
  if (!LOCAL_APP) return "Sólo contra la app local (BASE_URL localhost), nunca contra producción";
  if (QA_TENANT_ID !== LOCAL_QA_TENANT_ID) return "Sólo contra el tenant QA local (supabase/seed-e2e.sql)";
  const tenant = (decodeJwt(t.access).app_metadata as { current_tenant_id?: string } | undefined)
    ?.current_tenant_id;
  if (tenant !== LOCAL_QA_TENANT_ID) return `La sesión de ${role} no es del tenant QA local`;
  return null;
}

/** storageState con las cookies de @supabase/ssr del rol (vacío si no hay sesión). */
export function roleStorageState(role: QaRole) {
  if (roleSkipReason(role)) return { cookies: [], origins: [] };
  const t = tokens(role);
  const claims = decodeJwt(t.access);
  const host = new URL(BASE_URL).hostname;
  const cookies = buildSessionCookies(SUPABASE_REF, t.access, t.refresh).map((c) => ({
    ...c,
    domain: host,
    path: "/",
    expires: claims.exp + 7 * 24 * 3600,
    httpOnly: false,
    secure: BASE_URL.startsWith("https://"),
    sameSite: "Lax" as const,
  }));
  return { cookies, origins: [] };
}
