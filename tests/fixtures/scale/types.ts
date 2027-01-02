// Tramas de referencia de balanza por preset (HW-09, ADR-063).
//
// Cada fixture declara de dónde salen sus tramas (`source`) y si están
// confirmadas contra un equipo real (`status`). Mientras no haya manual del
// fabricante ni captura de un equipo, el estado es "derivado": sirven para
// que ningún preset cambie su parser sin que falle un test, no como
// especificación de la marca.

import type { FrameResult, ScaleProtocol } from "@/lib/hardware/scale/protocols";

export type FixtureStatus = "confirmado" | "derivado, A CONFIRMAR con equipo real";

export type CaseKind =
  | "estable"
  | "inestable"
  | "negativo"
  | "sobrecarga"
  | "tara"
  | "partida"
  | "basura_antes_stx"
  | "baudios";

export interface ScaleFrameCase {
  kind: CaseKind;
  name: string;
  /** Chunks crudos tal como llegan por el puerto (latin1: un byte por carácter). */
  chunks: string[];
  /** Resultado de `parseFrame` para cada trama que arma el FrameSplitter, en orden. */
  frames: FrameResult[];
}

export interface ScaleFixture {
  protocol: ScaleProtocol;
  /** Manual / documento del que salen las tramas (URL y versión o fecha). */
  source: string;
  status: FixtureStatus;
  cases: ScaleFrameCase[];
}

export const STX = "\x02";
export const ETX = "\x03";
export const CR = "\r";
export const LF = "\n";
/** Lo que se ve al leer a otra velocidad (p. ej. 9600 leído a 4800/19200): bytes altos sin sentido. */
export const WRONG_BAUD = "\xf8\x80\xfe\x9e\xe0\x86\xf8\x00\x80\xfc";
