// HW-04: acción ZPL de Envíos / Mercado Libre.
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ZebraBatchButton } from "@/components/shipping/ZebraBatchButton";
import type { Printer } from "@/lib/print/printers";

const zebra = (id: string, name: string): Printer => ({
  id,
  store_id: "s1",
  cash_register_id: null,
  name,
  kind: "zpl",
  connection: "network",
  address: "192.168.0.80",
  active: true,
  notes: null,
  last_test_at: null,
  last_test_ok: null,
});

describe("ZebraBatchButton", () => {
  it("sin Zebra registrada ofrece descargar el .zpl", () => {
    const onPrint = vi.fn();
    render(<ZebraBatchButton zebras={[]} printer={null} onChoose={vi.fn()} onPrint={onPrint} />);
    fireEvent.click(screen.getByRole("button", { name: /Descargar ZPL/ }));
    expect(onPrint).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("Zebra")).toBeNull();
  });

  it("con una Zebra: imprime el lote sin selector", () => {
    const z = zebra("z1", "Zebra Depósito");
    const onPrint = vi.fn();
    render(<ZebraBatchButton zebras={[z]} printer={z} onChoose={vi.fn()} onPrint={onPrint} />);
    const btn = screen.getByRole("button", { name: /Imprimir lote en Zebra/ });
    expect(btn).toHaveAttribute("title", expect.stringContaining("Zebra Depósito"));
    fireEvent.click(btn);
    expect(onPrint).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("Zebra")).toBeNull();
  });

  it("con varias: elige cuál y la recuerda el llamador", () => {
    const a = zebra("a", "Zebra A");
    const b = zebra("b", "Zebra B");
    const onChoose = vi.fn();
    render(<ZebraBatchButton zebras={[a, b]} printer={a} onChoose={onChoose} onPrint={vi.fn()} batch={false} />);
    fireEvent.change(screen.getByLabelText("Zebra"), { target: { value: "b" } });
    expect(onChoose).toHaveBeenCalledWith("b");
    expect(screen.getByRole("button", { name: /Imprimir en Zebra/ })).toBeInTheDocument();
  });

  it("deshabilitado sin etiquetas elegidas", () => {
    const z = zebra("z1", "Zebra");
    render(<ZebraBatchButton zebras={[z]} printer={z} onChoose={vi.fn()} onPrint={vi.fn()} disabled />);
    expect(screen.getByRole("button", { name: /Imprimir lote en Zebra/ })).toBeDisabled();
  });
});
