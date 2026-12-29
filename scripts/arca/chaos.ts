// =============================================================================
// Modo caos para el runner de homologación (FIS-008 · ADR-240).
//
// Con `--chaos` el runner de FIS-006 arma el cliente WSFE con timeouts muy
// cortos: el FECAESolicitar se corta antes de que llegue la respuesta y queda
// el caso incierto real (ARCA pudo haber autorizado el número). La cola
// tiene que recuperarlo con FECompConsultar sin duplicar ni saltear números,
// igual que en el banco en proceso (tests/unit/arcaChaos.test.ts).
//
// Sólo para homologación: el runner ya corta cualquier URL que no lo sea
// (assertHomologacion, scripts/arca/recorder.ts).
// =============================================================================
import type { WsfeClientOpts } from "../../supabase/functions/_shared/arca/client.ts";

export type WsfeTimeouts = Required<Pick<WsfeClientOpts, "queryTimeoutMs" | "emitTimeoutMs">>;

/** Los de la Edge (client.ts): 15 s las consultas, 30 s el pedido de CAE. */
export const DEFAULT_TIMEOUTS: WsfeTimeouts = { queryTimeoutMs: 15_000, emitTimeoutMs: 30_000 };

/**
 * Caos: un FECAESolicitar de 250 ms busca cortarse después de que ARCA lo
 * procesó (ajustable con --chaos-emit-ms según lo que tarde homologación).
 * Las consultas (último autorizado, consultar) tienen margen para que la
 * recuperación pueda completarse.
 */
export const CHAOS_TIMEOUTS: WsfeTimeouts = { queryTimeoutMs: 4_000, emitTimeoutMs: 250 };

/** Timeouts del runner según sus argumentos (`--chaos`, `--chaos-emit-ms=N`). */
export function wsfeTimeoutsFromArgs(argv: readonly string[]): WsfeTimeouts & { chaos: boolean } {
  if (!argv.includes("--chaos")) return { ...DEFAULT_TIMEOUTS, chaos: false };
  const custom = argv.map((a) => a.match(/^--chaos-emit-ms=(\d+)$/)?.[1]).find(Boolean);
  const emit = custom ? Number(custom) : CHAOS_TIMEOUTS.emitTimeoutMs;
  if (!Number.isFinite(emit) || emit < 50 || emit > DEFAULT_TIMEOUTS.emitTimeoutMs) {
    throw new Error(`--chaos-emit-ms tiene que estar entre 50 y ${DEFAULT_TIMEOUTS.emitTimeoutMs}`);
  }
  return { queryTimeoutMs: CHAOS_TIMEOUTS.queryTimeoutMs, emitTimeoutMs: emit, chaos: true };
}
