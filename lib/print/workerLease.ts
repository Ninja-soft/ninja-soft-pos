// Un solo procesador de la cola de impresión por equipo (HW-03 · ADR-101).
//
// La cola vive en localStorage y la puede procesar el POS (en cualquier
// pestaña) o el Diagnóstico de hardware. Para que un trabajo no salga dos
// veces, procesa sólo quien tiene el "turno" (lease) guardado en
// localStorage: dueño + vencimiento, que el dueño renueva mientras está
// montado. Si el dueño cierra la pestaña, el turno vence y lo toma otro.
// El Diagnóstico lo toma con `force` (es la pantalla que el usuario mira).

export const PRINT_WORKER_KEY = "ninja-print-worker";
/** Vigencia del turno: el dueño lo renueva cada ~1/3 de este plazo. */
export const LEASE_TTL_MS = 6_000;

export interface WorkerLease {
  owner: string;
  until: number;
}

export function parseLease(raw: string | null): WorkerLease | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<WorkerLease>;
    return typeof o.owner === "string" && Number.isFinite(o.until) ? { owner: o.owner, until: o.until! } : null;
  } catch {
    return null;
  }
}

export interface LeaseDecision {
  /** Este procesador tiene el turno (y debe guardarse `lease`). */
  held: boolean;
  lease: WorkerLease | null;
  /**
   * Lo tomó recién de un turno vencido o inexistente: lo que quedó
   * "imprimiendo" es de un procesador muerto y se puede recuperar.
   */
  recoverable: boolean;
}

/** Decide (PURO) si `owner` tiene, renueva o toma el turno. */
export function decideLease(
  current: WorkerLease | null,
  owner: string,
  now: number,
  opts: { force?: boolean; ttl?: number } = {},
): LeaseDecision {
  const ttl = opts.ttl ?? LEASE_TTL_MS;
  const next = { owner, until: now + ttl };
  const alive = Boolean(current && current.until > now);
  if (current?.owner === owner) return { held: true, lease: next, recoverable: false };
  if (!alive) return { held: true, lease: next, recoverable: true };
  if (opts.force) return { held: true, lease: next, recoverable: false };
  return { held: false, lease: null, recoverable: false };
}

/** Intenta tener el turno en localStorage. Sin storage: procesa (memoria). */
export function acquireLease(
  owner: string,
  now = Date.now(),
  opts: { force?: boolean } = {},
): LeaseDecision {
  try {
    const d = decideLease(parseLease(window.localStorage.getItem(PRINT_WORKER_KEY)), owner, now, opts);
    if (d.held && d.lease) {
      window.localStorage.setItem(PRINT_WORKER_KEY, JSON.stringify(d.lease));
      // Otra pestaña pudo escribir a la vez: tiene el turno quien quedó guardado.
      if (parseLease(window.localStorage.getItem(PRINT_WORKER_KEY))?.owner !== owner)
        return { held: false, lease: null, recoverable: false };
    }
    return d;
  } catch {
    return { held: true, lease: null, recoverable: false };
  }
}

/** Suelta el turno si es de `owner` (al desmontar). */
export function releaseLease(owner: string): void {
  try {
    const cur = parseLease(window.localStorage.getItem(PRINT_WORKER_KEY));
    if (cur?.owner === owner) window.localStorage.removeItem(PRINT_WORKER_KEY);
  } catch {
    /* sin storage */
  }
}
