// =============================================================================
// Backup diario de los datos del negocio (SEC-48 · ADR-249). Lógica pura.
//
// La Edge tenant_backup_run arma, por cada negocio con la feature `backup`, un
// ZIP con un CSV por tabla (productos, stock, sucursales, clientes,
// proveedores y las ventas de los últimos 90 días con sus ítems y pagos) más
// un manifest.json y un LEEME.txt. Acá vive lo que no depende de Deno ni de la
// base: qué se exporta, el CSV, la ruta del objeto y qué backups vencieron.
// Se testea con Vitest (tests/unit/tenantBackup.test.ts).
// =============================================================================

export const BACKUP_BUCKET = "tenant-backups";
/** Días que se guardan (hoy incluido). */
export const BACKUP_RETENTION_DAYS = 7;
/** Ventana de ventas, ítems y pagos. */
export const BACKUP_SALES_DAYS = 90;
/** Tope de filas por archivo: acota memoria y tiempo de la Edge. */
export const BACKUP_MAX_ROWS = 50_000;
export const BACKUP_VERSION = 1;

/** Cómo se filtra cada tabla además de tenant_id. */
export type BackupFilter =
  | "not_deleted" // deleted_at is null
  | "recent"; // created_at >= desde (ventana de ventas)

export interface BackupTableSpec {
  /** Nombre del archivo dentro del ZIP (sin .csv) y clave de row_counts. */
  file: string;
  table: string;
  /** Columnas exportadas, en orden. Lista cerrada: nada de metadata ni secretos. */
  columns: readonly string[];
  filter: BackupFilter | null;
  /** Orden estable para paginar (columna única o casi). */
  order: string;
}

export const BACKUP_TABLES: readonly BackupTableSpec[] = [
  {
    file: "productos",
    table: "products",
    columns: ["id", "sku", "barcode", "name", "description", "category_id", "price", "cost", "tax_rate", "unit", "stock", "stock_min", "track_stock", "is_active", "created_at", "updated_at"],
    filter: "not_deleted",
    order: "id",
  },
  {
    file: "sucursales",
    table: "stores",
    columns: ["id", "name", "address", "phone", "is_default", "is_active"],
    filter: "not_deleted",
    order: "id",
  },
  {
    file: "stock",
    table: "product_stock",
    columns: ["store_id", "product_id", "variant_id", "qty", "min_qty", "max_qty", "location", "updated_at"],
    filter: null,
    order: "id",
  },
  {
    file: "clientes",
    table: "customers",
    columns: ["id", "name", "document_type", "document_number", "iva_condition", "email", "phone", "address", "birth_date", "credit_limit", "notes", "is_active", "created_at"],
    filter: "not_deleted",
    order: "id",
  },
  {
    file: "proveedores",
    table: "suppliers",
    columns: ["id", "name", "trade_name", "cuit", "iva_condition", "contact_name", "email", "phone", "whatsapp", "address", "city", "province", "payment_terms_days", "cbu", "alias", "bank_name", "notes", "is_active", "created_at"],
    filter: "not_deleted",
    order: "id",
  },
  {
    file: "ventas",
    table: "sales",
    columns: ["id", "number", "created_at", "store_id", "customer_id", "status", "subtotal", "discount_total", "tax_total", "total", "voided_at", "void_reason"],
    filter: "recent",
    order: "id",
  },
  {
    file: "ventas_items",
    table: "sale_items",
    columns: ["sale_id", "product_id", "variant_id", "sku", "product_name", "quantity", "unit_price", "discount", "subtotal", "returned_qty", "created_at"],
    filter: "recent",
    order: "id",
  },
  {
    file: "ventas_pagos",
    table: "payments",
    columns: ["sale_id", "method", "amount", "reference", "created_at"],
    filter: "recent",
    order: "id",
  },
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fecha Argentina (UTC-3, sin horario de verano) AAAA-MM-DD. Igual que platform_ar_date(). */
export function backupDate(now: Date): string {
  return new Date(now.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
}

/** Suma días a una fecha AAAA-MM-DD (UTC, sin husos). */
export function addDaysIso(date: string, days: number): string {
  if (!DATE_RE.test(date)) throw new Error("backup_bad_date");
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Ruta del objeto en el bucket: <tenant_id>/<AAAA-MM-DD>.zip (la carpeta es del negocio). */
export function backupObjectPath(tenantId: string, date: string): string {
  if (!UUID_RE.test(tenantId)) throw new Error("backup_bad_tenant");
  if (!DATE_RE.test(date)) throw new Error("backup_bad_date");
  return `${tenantId.toLowerCase()}/${date}.zip`;
}

/** Desde cuándo se exportan ventas (inicio del día AR, en ISO UTC). */
export function salesSinceIso(date: string, days = BACKUP_SALES_DAYS): string {
  // 00:00 ART = 03:00 UTC.
  return `${addDaysIso(date, -(days - 1))}T03:00:00.000Z`;
}

/**
 * ¿El backup venció? Se guardan BACKUP_RETENTION_DAYS días contando hoy:
 * con hoy = 10, quedan del 4 al 10 y el 3 se borra.
 */
export function isExpired(backupDay: string, today: string, keep = BACKUP_RETENTION_DAYS): boolean {
  return backupDay <= addDaysIso(today, -keep);
}

/** Celda CSV: separador `;` (Excel en español), comillas dobles si hace falta. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s: string;
  if (typeof v === "string") s = v;
  else if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") s = String(v);
  else s = JSON.stringify(v);
  // Evita que Excel interprete fórmulas (=, +, -, @) en texto libre.
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV con encabezado, CRLF y BOM UTF-8 (para que Excel lea bien los acentos). */
export function toCsv(columns: readonly string[], rows: ReadonlyArray<Record<string, unknown>>): string {
  const lines = [columns.join(";")];
  for (const r of rows) lines.push(columns.map((c) => csvCell(r[c])).join(";"));
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export interface BackupManifest {
  v: number;
  tenant_id: string;
  tenant_name: string;
  backup_date: string;
  generated_at: string;
  sales_since: string;
  max_rows: number;
  files: Array<{ file: string; rows: number; truncated: boolean }>;
}

/** Texto que acompaña al ZIP: qué hay y cómo abrirlo. */
export function readmeText(m: BackupManifest): string {
  const lines = [
    `Backup de ${m.tenant_name} · ${m.backup_date}`,
    "",
    "Generado por NinjaPos. Cada archivo .csv se abre con Excel o Google Sheets",
    "(separador punto y coma, UTF-8).",
    "",
    `Ventas, ítems y pagos: desde ${m.sales_since.slice(0, 10)} (últimos ${BACKUP_SALES_DAYS} días).`,
    `Tope por archivo: ${m.max_rows.toLocaleString("es-AR")} filas.`,
    "",
    ...m.files.map((f) => `- ${f.file}.csv: ${f.rows} filas${f.truncated ? " (llegó al tope, el archivo está cortado)" : ""}`),
    "",
    "Guardalo en un lugar seguro: tiene datos de tus clientes y proveedores.",
  ];
  return `${lines.join("\r\n")}\r\n`;
}
