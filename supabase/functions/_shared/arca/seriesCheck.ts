// =============================================================================
// Conciliación periódica de la numeración por serie (FIS-009 · ADR-243).
//
// En modo cron, dentro del tick de `arca_wsfe` y sólo en la ventana de los
// minutos 7-8 y 37-38, se pide a ARCA el último autorizado
// (FECompUltimoAutorizado) de cada serie que devuelve
// arca_series_to_check() y se graba con arca_series_check_record(), que
// clasifica contra el último local (ok / drift_ahead / drift_behind / error),
// avisa al dueño y abre el incidente. SÓLO INFORMA: nunca toca la numeración;
// la próxima emisión ya toma el último de ARCA (worker.ts, paso 4).
//
// Sin dependencias de Supabase ni de red: base, acceso y cliente SOAP se
// inyectan (los tests usan tests/fixtures/arca/fakeArca.ts).
// =============================================================================
import { joinMsgs } from "./errors.ts";
import type { WsfeClient } from "./client.ts";
import type { ArcaEnv } from "./config.ts";
import type { AuthOutcome } from "./worker.ts";

/** Minutos (UTC, y de Argentina: el huso es de horas enteras) en los que el cron despierta para chequear series. */
export const SERIES_WAKE_MINUTE = 7;

/**
 * Ventana del chequeo: el minuto de despertar (arca_any_due) y el siguiente,
 * por si pg_net entrega el pedido unos segundos tarde. Una serie ya chequeada
 * no vuelve a salir por 6 h, así que dos ticks en la ventana no duplican.
 */
export function seriesCheckWindow(now: Date): boolean {
  const m = now.getUTCMinutes() % 30;
  return m === SERIES_WAKE_MINUTE || m === SERIES_WAKE_MINUTE + 1;
}

export interface SeriesToCheck {
  tenant_id: string;
  environment: ArcaEnv;
  pto_vta: number;
  cbte_tipo: number;
  local_last: number;
  auth_mode: string;
}

export type SeriesRecordStatus = "ok" | "drift_ahead" | "drift_behind" | "error" | "busy";

export interface SeriesCheckDeps {
  /** Ticket de acceso del negocio en el ambiente (cacheado por quien llama). */
  auth: (s: SeriesToCheck) => Promise<AuthOutcome>;
  wsfe: (env: ArcaEnv) => Pick<WsfeClient, "ultimo">;
  record: (s: SeriesToCheck, arcaLast: number | null, error: string | null) => Promise<SeriesRecordStatus>;
  /** Epoch ms: no se empieza una serie nueva después de esto. */
  deadline?: number;
  nowMs?: () => number;
}

export interface SeriesCheckSummary {
  checked: number;
  ok: number;
  drift_ahead: number;
  drift_behind: number;
  error: number;
  busy: number;
  skipped: number;
}

/** Último autorizado de ARCA o el motivo del error (nunca lanza). */
export async function askUltimo(
  deps: Pick<SeriesCheckDeps, "auth" | "wsfe">,
  s: SeriesToCheck,
): Promise<{ nro: number } | { error: string }> {
  const a = await deps.auth(s);
  if (!a.ok) return { error: `${a.code}: ${a.message}` };
  const u = await deps.wsfe(s.environment).ultimo(a.auth, s.pto_vta, s.cbte_tipo);
  if (u.transport || !u.parsed) return { error: `sin_respuesta: ${u.error ?? "ARCA no respondió"}` };
  if (u.parsed.errors.length) {
    return { error: `${u.parsed.errors[0]?.code ?? "error"}: ${joinMsgs(u.parsed.errors)}` };
  }
  // Respuesta sin CbteNro: no se asume 0 (daría un drift_behind falso).
  if (u.parsed.nro == null) return { error: "sin_nro: ARCA no devolvió el último número" };
  return { nro: u.parsed.nro };
}

export async function runSeriesChecks(deps: SeriesCheckDeps, series: SeriesToCheck[]): Promise<SeriesCheckSummary> {
  const now = deps.nowMs ?? (() => Date.now());
  const out: SeriesCheckSummary = { checked: 0, ok: 0, drift_ahead: 0, drift_behind: 0, error: 0, busy: 0, skipped: 0 };
  for (const s of series) {
    if (deps.deadline && now() > deps.deadline) {
      out.skipped++;
      continue;
    }
    let r: { nro: number } | { error: string };
    try {
      r = await askUltimo(deps, s);
    } catch (e) {
      r = { error: `excepcion: ${String(e).slice(0, 200)}` };
    }
    let status: SeriesRecordStatus;
    try {
      status = "nro" in r ? await deps.record(s, r.nro, null) : await deps.record(s, null, r.error.slice(0, 300));
    } catch {
      // La base falló al grabar: cuenta como error y sigue con la próxima
      // serie (vuelve a salir en la próxima ventana: checked_at no cambió).
      status = "error";
    }
    out.checked++;
    out[status in out ? status : "error"]++;
  }
  return out;
}
