// =============================================================================
// _shared/cronAuth.ts: autenticación del cron interno (pg_cron + pg_net →
// header X-Cron-Secret == platform_secrets('internal_cron').token).
//
// OPS-58: si la lectura de platform_secrets FALLA (base saturada, timeout), la
// Edge respondía 403 "forbidden" porque trataba el token como vacío: una caída
// de la base se veía como un problema de credenciales. Ahora un error de la
// consulta responde 503 { error: "secret_lookup_failed" } (y queda en el log);
// el 403 queda sólo para un secreto ausente o que no coincide.
// Comparación en tiempo constante (safeEqual).
// Sin dependencias de Deno: se testea con Vitest (tests/unit/cronAuth.test.ts).
// =============================================================================

/** Comparación de strings en tiempo constante (para igual largo). */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export type CronAuthResult =
  | { ok: true }
  | { ok: false; status: 403; error: "forbidden" }
  | { ok: false; status: 503; error: "secret_lookup_failed" };

/** Resultado crudo de la consulta a platform_secrets ({ data, error } de supabase-js). */
export interface SecretLookup {
  data: { secrets?: unknown } | null;
  error: { message?: string } | null;
}

/** Decisión pura: secreto recibido + resultado de la consulta → ok / 403 / 503. */
export function cronAuthDecision(provided: string, lookup: SecretLookup): CronAuthResult {
  if (lookup.error) return { ok: false, status: 503, error: "secret_lookup_failed" };
  const token = String(((lookup.data?.secrets ?? null) as { token?: string } | null)?.token ?? "");
  if (!provided || !token || !safeEqual(provided, token)) return { ok: false, status: 403, error: "forbidden" };
  return { ok: true };
}

/** Lo mínimo del cliente service_role que usa verifyCronSecret. */
export interface CronSecretClient {
  from(table: string): {
    select(cols: string): {
      eq(col: string, value: string): { maybeSingle(): PromiseLike<SecretLookup> };
    };
  };
}

/**
 * Lee platform_secrets('internal_cron') y valida el X-Cron-Secret recibido.
 * Una excepción del cliente cuenta como error de lectura (503), no como 403.
 */
export async function verifyCronSecret(admin: CronSecretClient, provided: string, fn: string): Promise<CronAuthResult> {
  let lookup: SecretLookup;
  try {
    lookup = await admin.from("platform_secrets").select("secrets").eq("key", "internal_cron").maybeSingle();
  } catch (e) {
    lookup = { data: null, error: { message: e instanceof Error ? e.message : String(e) } };
  }
  const res = cronAuthDecision(provided, lookup);
  if (!res.ok && res.status === 503) {
    console.error(JSON.stringify({ fn, mode: "cron", error: "secret_lookup_failed", detail: lookup.error?.message ?? null }));
  }
  return res;
}
