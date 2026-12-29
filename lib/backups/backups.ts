// Backups del negocio (SEC-48 · ADR-247): tipos y textos del panel del dueño.
// El backup lo arma la Edge tenant_backup_run una vez por día; la lista sale
// de la RPC tenant_backups_list() y la descarga de la Edge
// tenant_backup_download (URL firmada de 60 s, queda en la auditoría).

export interface TenantBackup {
  id: string;
  backup_date: string;
  created_at: string;
  size_bytes: number;
  row_counts: Record<string, number>;
  truncated: string[];
}

export interface TenantBackupList {
  retention_days: number;
  backups: TenantBackup[];
}

/** Nombre visible de cada archivo del ZIP (mismas claves que _shared/tenantBackup.ts). */
export const BACKUP_FILE_LABELS: Record<string, string> = {
  productos: "Productos",
  sucursales: "Sucursales",
  stock: "Stock",
  clientes: "Clientes",
  proveedores: "Proveedores",
  ventas: "Ventas",
  ventas_items: "Ítems de venta",
  ventas_pagos: "Pagos",
};

/** "12 productos · 340 ventas · …" con lo más útil primero. */
export function backupSummary(counts: Record<string, number>): string {
  const pick = ["productos", "clientes", "ventas", "proveedores"];
  return pick
    .filter((k) => typeof counts[k] === "number")
    .map((k) => `${(counts[k] ?? 0).toLocaleString("es-AR")} ${(BACKUP_FILE_LABELS[k] ?? k).toLowerCase()}`)
    .join(" · ");
}

/** "lunes 28/12" a partir de AAAA-MM-DD (sin corrimiento de huso). */
export function backupDateLabel(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) return date;
  const dt = new Date(Date.UTC(y, m - 1, d, 12));
  const weekday = dt.toLocaleDateString("es-AR", { weekday: "long", timeZone: "UTC" });
  return `${weekday} ${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}/${y}`;
}

const ERRORS: Record<string, string> = {
  forbidden: "Sólo el dueño o un encargado pueden ver y bajar los backups.",
  feature_not_enabled: "Tu plan no incluye backups. Mejorá el plan para activarlos.",
  backup_not_found: "Ese backup ya no está disponible (se guardan los últimos 7 días).",
  sign_failed: "No pudimos preparar la descarga. Probá de nuevo en un momento.",
};

/** Mensaje para el usuario a partir del error de la RPC o de la Edge. */
export function backupErrorMessage(raw: string | null | undefined): string {
  const s = raw ?? "";
  for (const [code, msg] of Object.entries(ERRORS)) if (s.includes(code)) return msg;
  return "No pudimos completar la operación. Probá de nuevo en un momento.";
}
