// =============================================================================
// _shared/channels/writeGate.ts (PLT-56 · ADR-255, sobre PLT-55 · ADR-253).
// PURO.
//
// Sólo lectura por defecto, como propiedad de la capa de canales: un trabajo
// que escribe en el canal (stock, precio y lo que cada canal declare) no sale
// si la cuenta no tiene la escritura habilitada. Termina `done` con la nota
// `writes_disabled`, sin llamar al canal. Sólo `true` habilita: null, un objeto
// o cualquier otra respuesta = sólo lectura. Si la consulta falla, la
// excepción sube y el trabajo se reintenta (nunca escribe ni se da por hecho).
//
// Lo usan el worker genérico (./worker.ts, `channel_account_writes_enabled`) y
// el de Mercado Libre (../mercadolibre/worker.ts, `ml_account_writes_enabled`),
// que conserva su conjunto de trabajos (stock_push, price_push, item_status).
// =============================================================================

export const WRITES_DISABLED_NOTE = "writes_disabled" as const;

export type WriteGateBlocked = { status: "done"; note: typeof WRITES_DISABLED_NOTE };

/** Trabajos de la capa genérica que escriben en el canal. */
export const CHANNEL_WRITE_KINDS: ReadonlySet<string> = new Set(["stock_push", "price_push"]);

/**
 * null = el trabajo puede seguir. Si `kind` no escribe, no consulta nada.
 * Si escribe, consulta `isEnabled()` y sólo un `true` estricto lo deja pasar.
 */
export async function writeGate(
  kind: string,
  writeKinds: ReadonlySet<string>,
  isEnabled: () => Promise<unknown>,
): Promise<WriteGateBlocked | null> {
  if (!writeKinds.has(kind)) return null;
  if ((await isEnabled()) === true) return null;
  return { status: "done", note: WRITES_DISABLED_NOTE };
}
