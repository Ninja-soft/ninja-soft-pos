// Genérico (ASCII) · preset "generic": "ST|US,GS|NT,±0000.000kg", el formato
// de texto más difundido en indicadores de peso (el mismo que emite el
// ScaleSimulatorTransport). No es el protocolo de una marca: se valida con el
// propio simulador y con la pantalla "Probar balanza".
// Fuente: formato del simulador (lib/hardware/devices.ts) y del preset.
// Estado: derivado, A CONFIRMAR con equipo real.

import { CR, LF, STX, WRONG_BAUD, type ScaleFixture } from "./types";

export const genericFixture: ScaleFixture = {
  protocol: "generic",
  source: "Formato del simulador y del preset genérico (lib/hardware/devices.ts, lib/hardware/scale/protocols.ts)",
  status: "derivado, A CONFIRMAR con equipo real",
  cases: [
    {
      kind: "estable",
      name: "ST bruto",
      chunks: [`ST,GS,+0000.352kg${CR}${LF}`],
      frames: [{ weightKg: 0.352, stableFlag: true }],
    },
    {
      kind: "inestable",
      name: "US en movimiento",
      chunks: [`US,GS,+0001.204kg${CR}${LF}`],
      frames: [{ weightKg: 1.204, stableFlag: false }],
    },
    {
      kind: "negativo",
      name: "negativo estable",
      chunks: [`ST,GS,-0000.010kg${CR}${LF}`],
      frames: [{ weightKg: -0.01, stableFlag: true }],
    },
    {
      kind: "negativo",
      name: "-0.000 queda en 0",
      chunks: [`ST,GS,-0000.000kg${CR}${LF}`],
      frames: [{ weightKg: 0, stableFlag: true }],
    },
    {
      kind: "sobrecarga",
      name: "OL en el campo de estado",
      chunks: [`OL,GS,+9999.999kg${CR}${LF}`],
      frames: [{ error: "overload" }],
    },
    {
      kind: "tara",
      name: "tara en la balanza: trama NT con el neto",
      chunks: [`ST,NT,+0000.800kg${CR}${LF}`],
      frames: [{ weightKg: 0.8, stableFlag: true }],
    },
    {
      kind: "partida",
      name: "partida en la coma de los campos",
      chunks: [`ST,G`, `S,+0000.`, `352kg${CR}${LF}`],
      frames: [{ weightKg: 0.352, stableFlag: true }],
    },
    {
      kind: "basura_antes_stx",
      name: "basura antes del STX",
      chunks: [`\x00\x00ST,GS${STX}ST,GS,+0000.100kg${CR}${LF}`],
      frames: [{ weightKg: 0.1, stableFlag: true }],
    },
    {
      kind: "baudios",
      name: "velocidad equivocada: sin lectura",
      chunks: [`${WRONG_BAUD}${CR}${LF}`],
      frames: [{ error: "no_match" }],
    },
  ],
};
