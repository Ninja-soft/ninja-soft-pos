// HW-03: indicador de impresiones fallidas en el POS.
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { PrintQueueIndicator } from "@/components/print/PrintQueueIndicator";
import type { PrintJob } from "@/lib/print/queue";

const job = (over: Partial<PrintJob> = {}): PrintJob => ({
  id: "j1",
  doc: "sale_ticket",
  label: "Venta #12",
  printerId: "p1",
  payload: "",
  status: "failed",
  attempts: 3,
  maxAttempts: 3,
  lastError: "El puente local no responde",
  createdAt: 1,
  updatedAt: 1,
  nextAttemptAt: 1,
  ...over,
});

describe("PrintQueueIndicator", () => {
  it("no se ve sin fallidos", () => {
    const { container } = render(<PrintQueueIndicator failed={[]} onRetry={vi.fn()} onCancel={vi.fn()} onWebPrint={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("muestra la cantidad y las acciones de cada trabajo", () => {
    const onRetry = vi.fn();
    const onCancel = vi.fn();
    const onWebPrint = vi.fn();
    render(
      <PrintQueueIndicator
        failed={[job(), job({ id: "j2", doc: "label", label: "Etiquetas ML" })]}
        onRetry={onRetry}
        onCancel={onCancel}
        onWebPrint={onWebPrint}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "2 impresiones fallidas" }));
    expect(screen.getByText("Venta #12")).toBeInTheDocument();
    expect(screen.getAllByText(/3 intentos · El puente local no responde/)).toHaveLength(2);
    // La etiqueta ZPL no se puede imprimir por el navegador.
    const web = screen.getAllByRole("button", { name: /Imprimir por el navegador/ });
    expect(web).toHaveLength(1);
    fireEvent.click(web[0]!);
    expect(onWebPrint).toHaveBeenCalledWith(expect.objectContaining({ id: "j1" }));
    fireEvent.click(screen.getAllByRole("button", { name: /Reimprimir/ })[0]!);
    expect(onRetry).toHaveBeenCalledWith("j1");
    fireEvent.click(screen.getAllByRole("button", { name: /Cancelar/ })[1]!);
    expect(onCancel).toHaveBeenCalledWith("j2");
  });
});
