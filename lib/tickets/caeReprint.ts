// Reimpresión con CAE (FIS-002 · ADR-232). Marca LOCAL (localStorage del
// equipo; "impreso" = se mandó a imprimir: el navegador no avisa si el
// usuario cancela el diálogo) de "el último ticket impreso de esta venta no tenía CAE": un
// provisorio pedido a mano mientras ARCA tardaba, o el ticket OFF-… de una
// venta hecha sin conexión. Cuando el comprobante queda aprobado se ofrece
// "Reimprimir con CAE". Nunca se reimprime solo (no gastar papel ni duplicar
// tickets en el mostrador). No es un dato de negocio: si se pierde, sólo se
// pierde la sugerencia.

/** Lo que hace falta del comprobante fiscal para saber si ya tiene CAE. */
export interface CaeDocLike {
  status: string;
  cae?: string | null;
  cbte_nro?: number | null;
}

export interface ProvisionalPrintMark {
  /** Cuándo se imprimió el último ticket sin CAE. */
  provisionalAt: string;
  /** El ticket sin CAE fue el OFF-… de una venta offline. */
  offline?: boolean;
  /** Cuándo se reimprimió con CAE (después del provisorio). */
  caeAt?: string | null;
}

const KEY = "ninja:fis002:provisional-prints";
/** Máximo de ventas recordadas y antigüedad: es una sugerencia, no historial. */
const MAX_ENTRIES = 300;
const MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000;

type Store = Record<string, ProvisionalPrintMark>;

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function read(): Store {
  const s = storage();
  if (!s) return {};
  try {
    const raw = s.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Store) : {};
  } catch {
    return {};
  }
}

/** Poda por antigüedad y tamaño (las más viejas primero). PURO. */
export function pruneMarks(store: Store, now = Date.now()): Store {
  const entries = Object.entries(store).filter(([, m]) => {
    const t = Date.parse(m?.provisionalAt ?? "");
    return Number.isFinite(t) && now - t <= MAX_AGE_MS;
  });
  entries.sort((a, b) => Date.parse(b[1].provisionalAt) - Date.parse(a[1].provisionalAt));
  return Object.fromEntries(entries.slice(0, MAX_ENTRIES));
}

function write(store: Store) {
  const s = storage();
  if (!s) return;
  try {
    s.setItem(KEY, JSON.stringify(pruneMarks(store)));
  } catch {
    // Cuota llena o modo privado: la sugerencia es opcional.
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CAE_REPRINT_EVENT));
}

/** Se dispara al cambiar las marcas (para refrescar listas abiertas). */
export const CAE_REPRINT_EVENT = "ninja:cae-reprint";

export function getProvisionalMark(saleId: string | null | undefined): ProvisionalPrintMark | null {
  if (!saleId) return null;
  return read()[saleId] ?? null;
}

export function getProvisionalMarks(): Store {
  return read();
}

/** Se imprimió un ticket SIN CAE de esta venta (provisorio u OFF-…). */
export function markProvisionalPrint(saleId: string, opts: { offline?: boolean; at?: Date } = {}) {
  const store = read();
  const prev = store[saleId];
  store[saleId] = {
    provisionalAt: (opts.at ?? new Date()).toISOString(),
    offline: Boolean(opts.offline || prev?.offline),
    caeAt: null,
  };
  write(store);
}

/** Se imprimió el ticket CON CAE: ya no hace falta sugerir la reimpresión. */
export function markCaeReprint(saleId: string, at: Date = new Date()) {
  const store = read();
  const prev = store[saleId];
  if (!prev) return;
  store[saleId] = { ...prev, caeAt: at.toISOString() };
  write(store);
}

// Ticket OFF-… impreso sin conexión: todavía no hay sale_id, se recuerda el
// client_sale_id y al sincronizar pasa a la marca de la venta.
const OFFLINE_KEY = "ninja:fis002:offline-printed";

function readOffline(): Record<string, string> {
  const s = storage();
  try {
    const parsed = s ? (JSON.parse(s.getItem(OFFLINE_KEY) ?? "{}") as unknown) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeOffline(m: Record<string, string>) {
  const s = storage();
  if (!s) return;
  const now = Date.now();
  const kept = Object.entries(m)
    .filter(([, at]) => now - Date.parse(at) <= MAX_AGE_MS)
    .slice(-MAX_ENTRIES);
  try {
    s.setItem(OFFLINE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // opcional
  }
}

/** Se imprimió el ticket OFF-… de una venta offline (sin CAE). */
export function markOfflineTicketPrinted(clientSaleId: string, at: Date = new Date()) {
  const m = readOffline();
  m[clientSaleId] = at.toISOString();
  writeOffline(m);
}

/**
 * La venta offline se registró: si su ticket OFF-… se imprimió en este
 * equipo, la venta queda marcada con "último ticket impreso sin CAE".
 */
export function offlineSaleSynced(clientSaleId: string, saleId: string) {
  const m = readOffline();
  const at = m[clientSaleId];
  if (!at) return;
  delete m[clientSaleId];
  writeOffline(m);
  markProvisionalPrint(saleId, { offline: true, at: new Date(at) });
}

/** ¿El comprobante fiscal ya tiene CAE (o CAEA) y número? PURO. */
export function docHasCae(doc: CaeDocLike | null | undefined): boolean {
  return Boolean(doc && doc.status === "aprobado" && doc.cae && doc.cbte_nro != null);
}

/**
 * ¿Se ofrece "Reimprimir con CAE"? PURO. Sí cuando el último ticket impreso de
 * la venta en este equipo no tenía CAE (provisorio u OFF-…) y el comprobante
 * ya está aprobado, salvo que ya se haya reimpreso con CAE.
 */
export function needsCaeReprint(input: {
  mark: ProvisionalPrintMark | null | undefined;
  /** El comprobante (o, en listas, si ya tiene CAE). */
  doc?: CaeDocLike | null;
  hasCae?: boolean;
}): boolean {
  const { mark, doc } = input;
  if (!(input.hasCae ?? docHasCae(doc))) return false;
  return Boolean(mark && !mark.caeAt);
}

// ---------------------------------------------------------------------------
// Polling del estado fiscal (useFiscalDocStatus).

/** Cada cuánto se mira el comprobante en camino, y hasta cuándo. */
export const FISCAL_POLL_MS = 5_000;
export const FISCAL_POLL_MAX_MS = 2 * 60_000;

/**
 * Próxima consulta del comprobante (ms) o `false` para dejar de mirar. PURO.
 * Sólo mientras hay un comprobante en la cola o enviándose; los primeros
 * `fastForMs` cada `fastMs` (ticket recién cobrado, ADR-111), después cada
 * `intervalMs`, y pasados `maxMs` se deja de mirar: queda el botón manual.
 */
export function fiscalPollDelay(input: {
  docs: { status: string; origin?: string }[] | null | undefined;
  elapsedMs: number;
  intervalMs?: number;
  fastMs?: number;
  fastForMs?: number;
  maxMs?: number;
}): number | false {
  const { docs, elapsedMs } = input;
  const intervalMs = input.intervalMs ?? FISCAL_POLL_MS;
  const maxMs = input.maxMs ?? FISCAL_POLL_MAX_MS;
  // Sólo el comprobante de la venta (una NC de devolución en camino no cuenta).
  if (!docs?.some((d) => (d.origin ?? "sale") === "sale" && (d.status === "pendiente" || d.status === "enviando"))) {
    return false;
  }
  if (elapsedMs >= maxMs) return false;
  if (input.fastMs && elapsedMs < (input.fastForMs ?? 0)) return input.fastMs;
  return intervalMs;
}
