// Historial de versiones para el cliente (PRD-64 · ADR-194). Los datos viven
// en `history.json`, que escribe `pnpm release:prepare` (scripts/release.mjs)
// con el título y los cambios de cada versión. Las notas son PARA EL CLIENTE:
// lenguaje de negocio, sin ids de tareas, migraciones ni Edge Functions. Lo
// técnico de cada deploy queda en docs/releases/vX.Y.Z.md.
import raw from "./history.json";
import { APP_VERSION } from "@/lib/health";

export interface ReleaseEntry {
  /** Semver X.Y.Z. */
  version: string;
  /** Fecha local de Argentina (AAAA-MM-DD). */
  date: string;
  /** Hora local de Argentina (HH:MM) en que se cortó la versión, si se conoce. */
  time: string | null;
  title: string;
  changes: string[];
}

export const RELEASES: readonly ReleaseEntry[] = raw as ReleaseEntry[];

/** Desde esta versión cada deploy tiene su registro técnico en docs/releases/. */
export const FIRST_RECORDED_VERSION = "0.2.0";

const REPO_URL = "https://github.com/Ninja-soft/ninja-soft-pos";

function semverParts(v: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) throw new Error(`versión inválida: "${v}"`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareVersions(a: string, b: string): number {
  const pa = semverParts(a);
  const pb = semverParts(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
  return 0;
}

/** De la más nueva a la más vieja (no muta la lista). */
export function sortReleases(list: readonly ReleaseEntry[]): ReleaseEntry[] {
  return [...list].sort((a, b) => compareVersions(b.version, a.version));
}

export interface ReleaseView extends ReleaseEntry {
  isCurrent: boolean;
  changeCount: number;
}

/**
 * Historial para la pantalla: ordenado y con la versión actual marcada. Las
 * versiones posteriores a la que está corriendo (notas cargadas pero todavía
 * sin desplegar) no se muestran.
 */
export function releaseTimeline(list: readonly ReleaseEntry[] = RELEASES, current: string = APP_VERSION): ReleaseView[] {
  return sortReleases(list)
    .filter((r) => compareVersions(r.version, current) <= 0)
    .map((r) => ({ ...r, isCurrent: r.version === current, changeCount: r.changes.length }));
}

/** "1 cambio" / "N cambios". */
export function changesLabel(n: number): string {
  return `${n} ${n === 1 ? "cambio" : "cambios"}`;
}

/** Link al registro técnico (sólo staff) o null si la versión no tiene. */
export function technicalRecordUrl(version: string): string | null {
  if (compareVersions(version, FIRST_RECORDED_VERSION) < 0) return null;
  return `${REPO_URL}/blob/main/docs/releases/v${version}.md`;
}

const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

/** "18 nov 2026" (fecha ya local de Argentina: no se convierte de zona). */
export function formatReleaseDate(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}

/** "18/11/2026 14:30 hs", "18/11/2026" si no hay hora, o null sin versión. */
export function formatPublishedAt(entry: Pick<ReleaseEntry, "date" | "time"> | null | undefined): string | null {
  if (!entry) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(entry.date);
  const day = m ? `${m[3]}/${m[2]}/${m[1]}` : entry.date;
  return entry.time ? `${day} ${entry.time} hs` : day;
}

export type EnvironmentTone = "success" | "warning" | "info" | "neutral";

/** Ambiente legible para el cliente (sale de VERCEL_ENV / NODE_ENV). */
export function environmentInfo(env: string | null | undefined): { label: string; tone: EnvironmentTone } {
  switch (env) {
    case "production":
      return { label: "Producción", tone: "success" };
    case "preview":
      return { label: "Prueba", tone: "warning" };
    case "development":
      return { label: "Desarrollo", tone: "info" };
    case "test":
      return { label: "Test", tone: "info" };
    default:
      return { label: env || "Desconocido", tone: "neutral" };
  }
}

// ---------------------------------------------------------------------------
// Búsqueda y paginación del historial (PRD-71 · ADR-246).
// ---------------------------------------------------------------------------

/** Versiones por página en el historial. */
export const RELEASES_PAGE_SIZE = 6;

/** Minúsculas, sin tildes (NFD) y sin espacios de más: "Facturación" ≈ "facturacion". */
export function normalizeSearch(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Versiones que coinciden con la búsqueda. Si coincide la versión o el título
 * quedan todos sus cambios; si no, sólo los cambios que coinciden (y la
 * versión se descarta si no queda ninguno). Sin búsqueda, la lista tal cual.
 */
export function filterReleases<T extends ReleaseEntry>(list: readonly T[], query: string): T[] {
  const q = normalizeSearch(query);
  if (!q) return [...list];
  const out: T[] = [];
  for (const r of list) {
    if (normalizeSearch(`v${r.version} ${r.title}`).includes(q)) {
      out.push(r);
      continue;
    }
    const changes = r.changes.filter((c) => normalizeSearch(c).includes(q));
    if (changes.length) out.push({ ...r, changes });
  }
  return out;
}

/** Página (1-based, acotada a las que existen) de una lista. */
export function paginate<T>(
  list: readonly T[],
  page: number,
  pageSize: number = RELEASES_PAGE_SIZE,
): { items: T[]; page: number; pageCount: number } {
  const pageCount = Math.max(1, Math.ceil(list.length / pageSize));
  const current = Math.min(Math.max(1, Math.floor(page) || 1), pageCount);
  const start = (current - 1) * pageSize;
  return { items: list.slice(start, start + pageSize), page: current, pageCount };
}

/** "NinjaSoft POS · v0.2.8 · d0fcdc7" (sin commit en local). */
export function versionLabel(version: string, commit: string | null | undefined): string {
  return ["NinjaSoft POS", `v${version}`, commit].filter(Boolean).join(" · ");
}
