// HW-05 (ADR-318): prueba guiada del visor de cliente. Con un transporte fake,
// el emulador muestra exactamente lo que recibió el transporte en cada paso.
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { PoleDisplayTest } from "@/components/hardware/PoleDisplayTest";
import { DEFAULT_POLE_DEVICE } from "@/lib/hardware/config";
import { DrawerSimulatorTransport } from "@/lib/hardware/devices";
import { decodePole, encodePoleFor, poleLines } from "@/lib/hardware/poleDisplay";
import { POLE_TEST_STEPS } from "@/lib/hardware/poleDriver";

const emulator = () => screen.getByLabelText("Emulador del visor").textContent;

describe("PoleDisplayTest", () => {
  it("sin visor en la caja: lo dice y no ofrece la prueba", () => {
    render(<PoleDisplayTest device={DEFAULT_POLE_DEVICE} registerId="r1" business={null} />);
    expect(screen.getByText(/no tiene visor/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("recorre los 5 pasos: transporte fake y emulador ven las mismas líneas", async () => {
    const t = new DrawerSimulatorTransport();
    const onLog = vi.fn();
    render(
      <PoleDisplayTest
        device={{ ...DEFAULT_POLE_DEVICE, transport: "simulator", protocol: "cd5220" }}
        registerId="r1"
        business="Kiosco"
        onLog={onLog}
        makeTransport={() => t}
      />,
    );
    for (let i = 0; i < POLE_TEST_STEPS.length; i++) {
      await act(async () => {
        fireEvent.click(screen.getByRole("button"));
      });
      const expected = poleLines(POLE_TEST_STEPS[i]!.state, "Kiosco");
      expect(decodePole(t.received[i]!)).toEqual(expected);
      expect(t.received[i]).toEqual(encodePoleFor(expected, "cd5220"));
      expect(emulator()).toBe(expected.join("\n"));
    }
    expect(screen.getByRole("button").textContent).toMatch(/Terminar prueba/);
    await act(async () => {
      fireEvent.click(screen.getByRole("button"));
    });
    expect(onLog).toHaveBeenCalledWith("ok", expect.stringMatching(/5 pasos/));
    expect(t.isOpen).toBe(false);
  });

  it("Web Serial sin emparejar en esta PC: avisa y deshabilita", () => {
    render(
      <PoleDisplayTest device={{ ...DEFAULT_POLE_DEVICE, transport: "webserial" }} registerId="r-x" business={null} />,
    );
    expect(screen.getByRole("button")).toHaveProperty("disabled", true);
  });
});
