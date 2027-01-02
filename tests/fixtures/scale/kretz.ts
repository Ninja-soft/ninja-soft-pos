// Kretz (Report, Novel) · preset "kretz": transmisión continua, kg con 3
// decimales, signo opcional.
//
// Fuente: NO hay manual de comunicación público de Kretz (búsqueda del
// 2027-01-02 sin resultados del fabricante). Las tramas se derivan del preset
// actual ("formato más común de la marca", lib/hardware/scale/protocols.ts).
// Estado: derivado, A CONFIRMAR con equipo real.

import { CR, LF, STX, WRONG_BAUD, type ScaleFixture } from "./types";

export const kretzFixture: ScaleFixture = {
  protocol: "kretz",
  source: "Sin manual público (búsqueda 2027-01-02); derivado del preset actual",
  status: "derivado, A CONFIRMAR con equipo real",
  cases: [
    {
      kind: "estable",
      name: "trama continua con unidad",
      chunks: [`  0.750 kg${CR}${LF}`],
      frames: [{ weightKg: 0.75, stableFlag: null }],
    },
    {
      kind: "estable",
      name: "coma decimal",
      chunks: [`  1,250 kg${CR}${LF}`],
      frames: [{ weightKg: 1.25, stableFlag: null }],
    },
    {
      kind: "inestable",
      name: "tramas continuas que varían",
      chunks: [`  0.740 kg${CR}${LF}  0.761 kg${CR}${LF}  0.752 kg${CR}${LF}`],
      frames: [
        { weightKg: 0.74, stableFlag: null },
        { weightKg: 0.761, stableFlag: null },
        { weightKg: 0.752, stableFlag: null },
      ],
    },
    {
      kind: "negativo",
      name: "signo pegado",
      chunks: [` -0.020 kg${CR}${LF}`],
      frames: [{ weightKg: -0.02, stableFlag: null }],
    },
    {
      kind: "negativo",
      name: "signo separado del número",
      chunks: [`-  0.020 kg${CR}${LF}`],
      frames: [{ weightKg: -0.02, stableFlag: null }],
    },
    {
      kind: "negativo",
      name: "cero con signo queda en 0",
      chunks: [`-  0.000 kg${CR}${LF}`],
      frames: [{ weightKg: 0, stableFlag: null }],
    },
    {
      kind: "sobrecarga",
      name: "OVER (derivada)",
      chunks: [`  OVER${CR}${LF}`],
      frames: [{ error: "overload" }],
    },
    {
      kind: "tara",
      name: "peso con envase (la tara la descuenta el POS)",
      chunks: [`  0.050 kg${CR}${LF}`, `  1.300 kg${CR}${LF}`],
      frames: [
        { weightKg: 0.05, stableFlag: null },
        { weightKg: 1.3, stableFlag: null },
      ],
    },
    {
      kind: "partida",
      name: "trama partida entre el CR y el LF y en el medio del número",
      chunks: [`  1.2`, `50 kg${CR}`, `${LF}`],
      frames: [{ weightKg: 1.25, stableFlag: null }],
    },
    {
      kind: "basura_antes_stx",
      name: "basura antes del STX",
      chunks: [`\x7f\x7f##${STX}  0.420 kg${CR}${LF}`],
      frames: [{ weightKg: 0.42, stableFlag: null }],
    },
    {
      kind: "baudios",
      name: "velocidad equivocada: sin lectura",
      chunks: [`${WRONG_BAUD}${LF}`],
      frames: [{ error: "no_match" }],
    },
  ],
};
