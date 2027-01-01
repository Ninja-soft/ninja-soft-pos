// Importación de traslados de stock (PRD-16 · H34 / TX-4, ADR-313) en el
// motor único (lib/import, ADR-078). Una fila = una línea: origen, destino,
// producto (SKU o código de barras), cantidad, referencia y nota. Las filas
// con el mismo origen, destino y referencia forman UN documento:
//   • entre sucursales → traslado (transfer_save + transfer_submit): queda
//     programado (o esperando aprobación); despachar y recibir siguen siendo
//     manuales;
//   • dentro de la sucursal (depósitos) → movimiento interno
//     (warehouse_move_create): queda en tránsito; la recepción es manual.
// El servidor (import_stock_transfers) resuelve sucursales, depósitos y
// productos, valida plan, rol y sucursal y, al confirmar, deja un lote que se
// puede deshacer desde el historial.
import { z } from "zod";
import type { ImportDefinition, ImportField, ServerImportResult } from "@/lib/import/types";

export interface StockTransferImportRow {
  origin: string | null;
  dest: string | null;
  sku: string | null;
  barcode: string | null;
  product: string | null;
  qty: number | null;
  reference: string | null;
  notes: string | null;
}

const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

/**
 * Documento al que va la fila: mismo origen, destino y referencia (sin
 * mayúsculas ni espacios de más). El servidor agrupa igual, con los IDs ya
 * resueltos; el cliente lo usa para no partir un documento entre envíos.
 */
export function transferGroupKey(row: Pick<StockTransferImportRow, "origin" | "dest" | "reference">): string {
  return [norm(row.origin), norm(row.dest), norm(row.reference)].join("\u241f");
}

/** Cuántos documentos arma el archivo (predicción local, antes del servidor). */
export function countTransferGroups(rows: Pick<StockTransferImportRow, "origin" | "dest" | "reference">[]): number {
  return new Set(rows.map(transferGroupKey)).size;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Resumen del servidor: "3 traslados y 1 movimiento entre depósitos, con 8 líneas". */
export function transferSummary(r: Pick<ServerImportResult, "transfers" | "moves" | "lines">): string | null {
  const transfers = r.transfers ?? 0;
  const moves = r.moves ?? 0;
  const lines = r.lines ?? 0;
  if (transfers + moves === 0) return null;
  const docs = [
    transfers > 0 ? plural(transfers, "traslado entre sucursales", "traslados entre sucursales") : null,
    moves > 0 ? plural(moves, "movimiento entre depósitos", "movimientos entre depósitos") : null,
  ]
    .filter(Boolean)
    .join(" y ");
  return `${docs}, con ${plural(lines, "línea", "líneas")}`;
}

// Sin lista desplegable en Origen / Destino: aceptan sucursales y depósitos.
const fields = (): ImportField[] => [
    {
      header: "Origen",
      key: "origin",
      type: "text",
      required: true,
      aliases: ["origin", "desde", "sucursal origen", "deposito origen", "from"],
      help: "De dónde sale: nombre o código de la sucursal, o código del depósito. Para un depósito por nombre: «Sucursal / Depósito».",
      width: 24,
    },
    {
      header: "Destino",
      key: "dest",
      type: "text",
      required: true,
      aliases: ["dest", "destination", "hacia", "sucursal destino", "deposito destino", "to"],
      help: "A dónde va. Sucursal → sucursal arma un traslado; depósito → depósito de la misma sucursal arma un movimiento interno (la sucursal sola es su salón de ventas).",
      width: 24,
    },
    { header: "SKU", key: "sku", type: "text", aliases: ["sku", "codigo"], help: "SKU del producto o de la variante. Poné el SKU o el código de barras.", width: 14 },
    { header: "Código de barras", key: "barcode", type: "text", aliases: ["barcode", "ean", "codigo de barras"], help: "Código de barras (EAN) del producto o de la variante.", width: 18 },
    { header: "Producto", key: "product", type: "text", aliases: ["name", "nombre", "descripcion"], help: "Sólo de referencia (no se usa para buscar).", width: 28 },
    {
      header: "Cantidad",
      key: "qty",
      type: "number",
      required: true,
      aliases: ["qty", "cantidad", "unidades"],
      cellType: "number",
      help: "Cuánto se traslada. Mayor a cero.",
      transform: (v: number | null) => (v == null || v > 0 ? { value: v } : { error: "La cantidad tiene que ser mayor a cero." }),
    },
    {
      header: "Referencia",
      key: "reference",
      type: "text",
      aliases: ["reference", "referencia", "remito", "pedido"],
      help: "Opcional. Las filas con el mismo origen, destino y referencia van en el mismo traslado. Con otra referencia se arma otro.",
      width: 16,
    },
    { header: "Nota", key: "notes", type: "text", aliases: ["notes", "nota", "observacion", "comentario"], help: "Opcional, por línea (máx. 200).", width: 28 },
];

export const stockTransferImportDefinition: ImportDefinition<StockTransferImportRow> = {
  entity: "stock_transfers",
  rpc: "import_stock_transfers",
  title: "Traslados de stock",
  singular: "línea de traslado",
  plural: "líneas de traslado",
  sheetName: "Traslados",
  fileSlug: "traslados",
  intro:
    "Armá muchos traslados de una vez: entre sucursales o entre depósitos de la misma sucursal. Quedan enviados; la recepción la confirma quien recibe.",
  matchRule:
    "Las filas con el mismo origen, destino y referencia forman un traslado. El producto se busca por SKU o código de barras. Nada se recibe solo: el stock del destino suma recién al recibir.",
  fields,
  example: (ctx) => {
    const a = ctx.stores?.[0] ?? "Central";
    const b = ctx.stores?.[1] ?? "Norte";
    return [
      { origin: a, dest: b, sku: "COCA500", barcode: "", product: "Coca Cola 500ml", qty: 24, reference: "PED-101", notes: "" },
      { origin: a, dest: b, sku: "", barcode: "7790895000990", product: "Yerba 1 kg", qty: 10, reference: "PED-101", notes: "Frágil" },
      { origin: `${a} / principal`, dest: "FONDO", sku: "COCA500", barcode: "", product: "Coca Cola 500ml", qty: 12, reference: "", notes: "Al depósito del fondo" },
    ];
  },
  schema: () =>
    z
      .object({
        origin: z.string().nullable(),
        dest: z.string().nullable(),
        sku: z.string().nullable(),
        barcode: z.string().nullable(),
        qty: z.number().nullable(),
        reference: z.string().max(60, "La referencia es demasiado larga (máx. 60).").nullable(),
        notes: z.string().max(200, "La nota es demasiado larga (máx. 200).").nullable(),
      })
      .passthrough()
      .superRefine((row, ctx) => {
        if (!row.sku && !row.barcode) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["sku"], message: "Poné el SKU o el código de barras del producto." });
        }
        if (row.origin && row.dest && norm(row.origin) === norm(row.dest)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["dest"], message: "El origen y el destino son el mismo lugar." });
        }
      }),
  preview: [
    { header: "Origen → destino", cell: (r) => `${r.origin ?? ""} → ${r.dest ?? ""}` },
    { header: "Ref.", cell: (r) => r.reference ?? "" },
    { header: "Código", cell: (r) => r.sku ?? r.barcode ?? "" },
    { header: "Producto", cell: (r) => r.product ?? "" },
    { header: "Cantidad", align: "right", cell: (r) => (r.qty == null ? "" : String(r.qty).replace(".", ",")) },
  ],
  toPayload: ({ product: _p, ...rest }) => rest,
  chunkGroup: (r) => transferGroupKey(r),
  actionLabels: { create: "Se traslada" },
  confirmText: (c, done, server) => {
    const docs = server ? transferSummary(server) : null;
    if (done) return docs ? `Se crearon ${docs}.` : `Se importaron ${c.create} líneas.`;
    return docs
      ? `Se van a crear ${docs}. Quedan enviados: el stock del destino suma recién cuando lo reciban.`
      : `Se van a importar ${c.create} líneas.`;
  },
  serverSummary: (r) => {
    const docs = transferSummary(r);
    return docs ? `Se arman ${docs}.` : null;
  },
  invalidate: [["stock-transfers"], ["stock-transfer"], ["warehouse-moves"], ["warehouse-overview"]],
};
