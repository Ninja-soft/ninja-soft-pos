// =============================================================================
// lib/shipping/manifest.ts  (Envíos · LOG-05, ADR-325) · PURO
// Manifiesto diario de retiro: la lista de envíos que la logística elegida
// retira de una sucursal un día dado, con los bultos, el peso y el valor
// declarado, más la firma de quien retira. Se arma sólo con lo que ya está
// guardado en `shipments` (lectura por RLS del negocio y la sucursal); no
// llama a la API del carrier ni agenda el retiro (decisión por defecto: el
// "retiro programado" necesita una integración por carrier).
//
// Qué entra:
//   · la logística (`provider_key`) y la sucursal (`store_id`) elegidas;
//   · creados ese día calendario en hora de Argentina (UTC-3, sin horario de
//     verano) — [00:00, 24:00) del día;
//   · sin baja lógica y en un estado que sale físicamente: quedan afuera los
//     borradores/cotizados (nunca se generaron), los cancelados y los que
//     terminaron con error.
// La consulta ya filtra en la base; `buildManifest` vuelve a filtrar para que
// el documento nunca liste un envío de otro día, logística o sucursal.
// =============================================================================

/** Lo mínimo de `shipments` que usa el manifiesto. */
export interface ManifestShipment {
  id: string;
  store_id: string;
  provider_key: string | null;
  status: string;
  created_at: string;
  deleted_at?: string | null;
  tracking_number: string | null;
  order_ref: string | null;
  service_type: "door" | "branch";
  pickup_point: { id: string; name?: string } | null;
  recipient: { name: string } | null;
  destination: { street?: string; number?: string; city?: string; province?: string; postal_code?: string } | null;
  package_count: number | null;
  total_weight_kg: number | null;
  declared_value: number | null;
}

export interface ManifestFilter {
  provider: string;
  storeId: string;
  /** Día del manifiesto, `YYYY-MM-DD` (hora de Argentina). */
  date: string;
}

export interface ManifestRow {
  n: number;
  id: string;
  tracking: string;
  orderRef: string;
  recipient: string;
  destination: string;
  service: string;
  packages: number;
  weightKg: number;
  declared: number;
}

export interface Manifest {
  filter: ManifestFilter;
  rows: ManifestRow[];
  totals: { shipments: number; packages: number; weightKg: number; declared: number };
}

/** Estados que no se entregan al carrier y nunca van al manifiesto. */
export const MANIFEST_EXCLUDED_STATUSES = ["draft", "quoted", "cancelled", "error"] as const;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isManifestDate(date: string): boolean {
  if (!DATE_RE.test(date)) return false;
  const d = new Date(`${date}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

/** Rango [from, to) del día en hora de Argentina, en ISO con zona. */
export function manifestDayRange(date: string): { from: string; to: string } {
  if (!isManifestDate(date)) throw new Error("invalid_date");
  const next = new Date(`${date}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return { from: `${date}T00:00:00-03:00`, to: `${next.toISOString().slice(0, 10)}T00:00:00-03:00` };
}

/** Hoy en Argentina, `YYYY-MM-DD`. */
export function todayAr(now: Date = new Date()): string {
  return new Date(now.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
}

/** `dd/mm/aaaa` a partir de `YYYY-MM-DD`. */
export function manifestDateLabel(date: string): string {
  const [y, m, d] = date.split("-");
  return `${d}/${m}/${y}`;
}

function destinationText(s: ManifestShipment): string {
  if (s.service_type === "branch") return s.pickup_point?.name ?? s.pickup_point?.id ?? "Sucursal del carrier";
  const d = s.destination ?? {};
  const street = [d.street, d.number].filter(Boolean).join(" ");
  const place = [d.postal_code, d.city].filter(Boolean).join(" ");
  return [street, place, d.province].filter(Boolean).join(", ");
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function inManifest(s: ManifestShipment, f: ManifestFilter): boolean {
  if (s.deleted_at) return false;
  if (s.provider_key !== f.provider || s.store_id !== f.storeId) return false;
  if ((MANIFEST_EXCLUDED_STATUSES as readonly string[]).includes(s.status)) return false;
  const { from, to } = manifestDayRange(f.date);
  const t = new Date(s.created_at).getTime();
  return t >= new Date(from).getTime() && t < new Date(to).getTime();
}

/** Arma el manifiesto: filtra, ordena por hora de alta y suma bultos. */
export function buildManifest(list: ManifestShipment[], f: ManifestFilter): Manifest {
  const picked = list
    .filter((s) => inManifest(s, f))
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const rows: ManifestRow[] = picked.map((s, i) => ({
    n: i + 1,
    id: s.id,
    tracking: s.tracking_number ?? "Sin número",
    orderRef: s.order_ref ?? "",
    recipient: s.recipient?.name ?? "",
    destination: destinationText(s),
    service: s.service_type === "branch" ? "A sucursal" : "A domicilio",
    packages: Math.max(1, Math.trunc(Number(s.package_count ?? 1)) || 1),
    weightKg: round2(Number(s.total_weight_kg ?? 0) || 0),
    declared: round2(Number(s.declared_value ?? 0) || 0),
  }));
  return {
    filter: f,
    rows,
    totals: {
      shipments: rows.length,
      packages: rows.reduce((a, r) => a + r.packages, 0),
      weightKg: round2(rows.reduce((a, r) => a + r.weightKg, 0)),
      declared: round2(rows.reduce((a, r) => a + r.declared, 0)),
    },
  };
}

/** Renglones por hoja A4 (la primera lleva encabezado; la última, la firma). */
export const MANIFEST_ROWS_PER_PAGE = 22;

export function manifestPages(count: number): [number, number][] {
  if (count === 0) return [[0, 0]];
  const out: [number, number][] = [];
  for (let i = 0; i < count; i += MANIFEST_ROWS_PER_PAGE) out.push([i, Math.min(count, i + MANIFEST_ROWS_PER_PAGE)]);
  return out;
}

export function manifestFileName(providerName: string, storeName: string, date: string): string {
  const slug = (s: string) =>
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
  return `manifiesto-${slug(providerName) || "logistica"}-${slug(storeName) || "sucursal"}-${date}.pdf`;
}
