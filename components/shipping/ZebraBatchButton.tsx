"use client";

import { Download, Printer as PrinterIcon } from "lucide-react";
import { Button } from "@/components/ui/Button";
import type { Printer } from "@/lib/print/printers";

// HW-04: acción ZPL de Envíos y Mercado Libre. Con una Zebra registrada,
// "Imprimir lote en Zebra" (y un selector si hay más de una); sin Zebra,
// "Descargar ZPL" (el archivo, como antes).
export function ZebraBatchButton({
  zebras,
  printer,
  onChoose,
  onPrint,
  loading,
  disabled,
  batch = true,
  size = "sm",
}: {
  zebras: Printer[];
  printer: Printer | null;
  onChoose: (id: string) => void;
  onPrint: () => void;
  loading?: boolean;
  disabled?: boolean;
  /** Lote (Envíos, ML) o una sola etiqueta (detalle del envío). */
  batch?: boolean;
  size?: "sm" | "md";
}) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {zebras.length > 1 && (
        <select
          className="h-9 rounded-lg border border-border bg-card px-2 text-sm"
          aria-label="Zebra"
          value={printer?.id ?? ""}
          onChange={(e) => onChoose(e.target.value)}
        >
          {zebras.map((z) => (
            <option key={z.id} value={z.id}>
              {z.name}
            </option>
          ))}
        </select>
      )}
      <Button
        size={size}
        variant="secondary"
        onClick={onPrint}
        loading={loading}
        disabled={disabled}
        title={printer ? `Sale por ${printer.name} (puente local), sin diálogo` : "No hay una Zebra registrada: se descarga el archivo .zpl"}
      >
        {printer ? <PrinterIcon size={15} /> : <Download size={15} />}
        {printer ? (batch ? "Imprimir lote en Zebra" : "Imprimir en Zebra") : "Descargar ZPL"}
      </Button>
    </span>
  );
}
