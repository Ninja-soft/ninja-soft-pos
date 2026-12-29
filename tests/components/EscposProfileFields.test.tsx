// HW-02: densidad, corte y cajón sólo se muestran si la salida es ESC/POS.
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { EscposProfileFields } from "@/components/config/EscposProfileFields";
import { defaultProfile } from "@/lib/print/profiles";

describe("EscposProfileFields", () => {
  it("con salida web oculta densidad, corte y cajón", () => {
    render(<EscposProfileFields profile={defaultProfile("sale")} label="Ticket" onPatch={vi.fn()} />);
    expect(screen.getByLabelText("Salida de Ticket")).toBeTruthy();
    expect(screen.queryByLabelText("Densidad de Ticket")).toBeNull();
    expect(screen.queryByLabelText("Corte de Ticket")).toBeNull();
  });

  it("con salida ESC/POS muestra los controles y parchea el perfil", () => {
    const onPatch = vi.fn();
    render(
      <EscposProfileFields profile={{ ...defaultProfile("sale"), output: "escpos" }} label="Ticket" onPatch={onPatch} />,
    );
    fireEvent.change(screen.getByLabelText("Densidad de Ticket"), { target: { value: "7" } });
    expect(onPatch).toHaveBeenLastCalledWith({ density: 7 });
    fireEvent.change(screen.getByLabelText("Densidad de Ticket"), { target: { value: "" } });
    expect(onPatch).toHaveBeenLastCalledWith({ density: null });
    fireEvent.change(screen.getByLabelText("Corte de Ticket"), { target: { value: "none" } });
    expect(onPatch).toHaveBeenLastCalledWith({ cut: "none" });
  });

  it("cambiar la salida parchea output", () => {
    const onPatch = vi.fn();
    render(<EscposProfileFields profile={defaultProfile("sale")} label="Ticket" onPatch={onPatch} />);
    fireEvent.change(screen.getByLabelText("Salida de Ticket"), { target: { value: "escpos" } });
    expect(onPatch).toHaveBeenCalledWith({ output: "escpos" });
  });
});
