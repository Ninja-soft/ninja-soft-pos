// Systel (Cuora, Croma, Clipse) · preset "systel": poll con ENQ (0x05), peso
// en gramos, 5-6 dígitos ASCII.
//
// Fuente: NO hay manual de comunicación público de Systel. Lo único público
// es de un tercero (software de facturación, no el fabricante):
//   YoFacturo, "Systel Croma: características y conexión al sistema",
//   https://yo-facturo.com/blog/systel-croma-caracteristicas-y-conexion-al-sistema/
//   (publicado 2026-09-05, consultado 2027-01-02): 9600 8N1, pedido con ENQ,
//   en modo a pedido "unos pocos bytes de peso en formato ASCII con un byte de
//   verificación al final"; en continuo "una cadena de texto con el peso y la
//   unidad". No dice STX/ETX, cantidad de dígitos ni algoritmo del checksum.
// El marco STX…ETX y los 5 dígitos en gramos salen del preset actual.
// Estado: derivado, A CONFIRMAR con equipo real.

import { CR, ETX, STX, WRONG_BAUD, type ScaleFixture } from "./types";

export const systelFixture: ScaleFixture = {
  protocol: "systel",
  source:
    "YoFacturo (tercero), https://yo-facturo.com/blog/systel-croma-caracteristicas-y-conexion-al-sistema/ (2026-09-05) + preset actual",
  status: "derivado, A CONFIRMAR con equipo real",
  cases: [
    {
      kind: "estable",
      name: "respuesta a ENQ con 5 dígitos en gramos",
      chunks: [`${STX}00350${ETX}`],
      frames: [{ weightKg: 0.35, stableFlag: null }],
    },
    {
      kind: "inestable",
      name: "lecturas que cambian (la balanza no informa estabilidad)",
      chunks: [`${STX}00310${ETX}`, `${STX}00362${ETX}`, `${STX}00348${ETX}`],
      frames: [
        { weightKg: 0.31, stableFlag: null },
        { weightKg: 0.362, stableFlag: null },
        { weightKg: 0.348, stableFlag: null },
      ],
    },
    {
      kind: "negativo",
      name: "signo delante de los dígitos",
      chunks: [`${STX}-00020${ETX}`],
      frames: [{ weightKg: -0.02, stableFlag: null }],
    },
    {
      kind: "negativo",
      name: "cero negativo no queda como -0",
      chunks: [`${STX}-00000${ETX}`],
      frames: [{ weightKg: 0, stableFlag: null }],
    },
    {
      kind: "sobrecarga",
      name: "marca OL (derivada: formato de sobrecarga no documentado)",
      chunks: [`${STX}OL${ETX}`],
      frames: [{ error: "overload" }],
    },
    {
      kind: "tara",
      name: "6 dígitos: envase + producto (la tara la descuenta el POS)",
      chunks: [`${STX}012345${ETX}`],
      frames: [{ weightKg: 12.345, stableFlag: null }],
    },
    {
      kind: "partida",
      name: "la respuesta llega en dos chunks (bytes con pausa entre medio)",
      chunks: [`${STX}003`, `50${ETX}`],
      frames: [{ weightKg: 0.35, stableFlag: null }],
    },
    {
      kind: "basura_antes_stx",
      name: "ruido sin terminador antes del STX se descarta",
      chunks: [`zz9912${STX}00500${ETX}`],
      frames: [{ weightKg: 0.5, stableFlag: null }],
    },
    {
      kind: "basura_antes_stx",
      name: "checksum no numérico al final no cambia el peso",
      chunks: [`${STX}00350#${ETX}`],
      frames: [{ weightKg: 0.35, stableFlag: null }],
    },
    {
      // LIMITACIÓN CONOCIDA, A CONFIRMAR: si el byte de verificación cae en
      // un dígito ASCII, la expresión (\d{5,6}) lo toma como sexto dígito.
      // Se fija el comportamiento actual para que un cambio de parser lo
      // haga visible; con el equipo real se decide si la regex se ancla.
      kind: "basura_antes_stx",
      name: "checksum que cae en dígito se lee como sexto dígito (limitación conocida)",
      chunks: [`${STX}003507${ETX}`],
      frames: [{ weightKg: 3.507, stableFlag: null }],
    },
    {
      kind: "baudios",
      name: "puerto a otra velocidad: bytes sin sentido no dan lectura",
      chunks: [`${WRONG_BAUD}${CR}`],
      frames: [{ error: "no_match" }],
    },
  ],
};
