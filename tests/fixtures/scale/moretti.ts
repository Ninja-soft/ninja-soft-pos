// Moretti · preset "moretti": a pedido con "P", contesta kg con 3 decimales.
//
// Fuente: NO hay manual de comunicación público de Moretti (búsqueda del
// 2027-01-02 sin resultados del fabricante; en otras marcas "P" es imprimir o
// cambiar unidad, así que el comando también queda a confirmar). Las tramas
// se derivan del preset actual (lib/hardware/scale/protocols.ts).
// Estado: derivado, A CONFIRMAR con equipo real.

import { CR, ETX, LF, STX, WRONG_BAUD, type ScaleFixture } from "./types";

export const morettiFixture: ScaleFixture = {
  protocol: "moretti",
  source: "Sin manual público (búsqueda 2027-01-02); derivado del preset actual",
  status: "derivado, A CONFIRMAR con equipo real",
  cases: [
    {
      kind: "estable",
      name: "eco del comando y peso con coma",
      chunks: [`P   1,005${CR}`],
      frames: [{ weightKg: 1.005, stableFlag: null }],
    },
    {
      kind: "estable",
      name: "peso con punto entre STX y ETX",
      chunks: [`${STX}  0.350${ETX}`],
      frames: [{ weightKg: 0.35, stableFlag: null }],
    },
    {
      kind: "inestable",
      name: "respuestas sucesivas distintas",
      chunks: [`P   0,980${CR}`, `P   1,012${CR}`],
      frames: [
        { weightKg: 0.98, stableFlag: null },
        { weightKg: 1.012, stableFlag: null },
      ],
    },
    {
      kind: "negativo",
      name: "peso negativo con signo",
      chunks: [`P  -0,015${CR}`],
      frames: [{ weightKg: -0.015, stableFlag: null }],
    },
    {
      kind: "sobrecarga",
      name: "OL (derivada)",
      chunks: [`P   OL${CR}`],
      frames: [{ error: "overload" }],
    },
    {
      kind: "tara",
      name: "bandeja sola y después con producto",
      chunks: [`P   0,120${CR}`, `P   0,870${CR}`],
      frames: [
        { weightKg: 0.12, stableFlag: null },
        { weightKg: 0.87, stableFlag: null },
      ],
    },
    {
      kind: "partida",
      name: "respuesta en tres chunks",
      chunks: [`P  `, ` 2,`, `500${CR}${LF}`],
      frames: [{ weightKg: 2.5, stableFlag: null }],
    },
    {
      kind: "basura_antes_stx",
      name: "ruido antes del STX",
      chunks: [`\xff\xfe99${STX}  0.200${ETX}`],
      frames: [{ weightKg: 0.2, stableFlag: null }],
    },
    {
      kind: "baudios",
      name: "velocidad equivocada: sin lectura",
      chunks: [`${WRONG_BAUD}${CR}`],
      frames: [{ error: "no_match" }],
    },
  ],
};
