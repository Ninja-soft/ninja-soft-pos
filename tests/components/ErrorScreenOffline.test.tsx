// PRD-67: un chunk que no carga sin conexión no es "versión nueva" y no deja
// recargar hasta que vuelve la red.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { ErrorScreen } from "@/components/errors/ErrorScreen";

function setOnLine(v: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => v });
}

const chunkError = () => Object.assign(new Error("Loading chunk 593 failed."), { name: "ChunkLoadError" });

describe("ErrorScreen sin conexión (PRD-67)", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  });
  afterEach(() => {
    setOnLine(true);
    vi.restoreAllMocks();
  });

  it("offline: muestra Sin conexión y espera la red antes de recargar", async () => {
    setOnLine(false);
    render(<ErrorScreen error={chunkError()} reset={() => {}} boundary="panel" />);
    expect(await screen.findByText("Sin conexión")).toBeTruthy();
    expect(screen.queryByText(/versión nueva/)).toBeNull();
    const btn = screen.getByRole("button", { name: "Esperando conexión" });
    expect((btn as HTMLButtonElement).disabled).toBe(true);

    setOnLine(true);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    // Sigue el aviso offline (el chunk fallido necesita recargar) y ahora deja.
    expect(screen.getByText("Sin conexión")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Probar de nuevo" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("online: el chunk que no carga sigue siendo versión nueva", async () => {
    setOnLine(true);
    render(<ErrorScreen error={chunkError()} reset={() => {}} boundary="panel" />);
    expect(await screen.findByText(/versión nueva/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Recargar" })).toBeTruthy();
  });
});
