// =============================================================================
// ARCA falso en proceso (FIS-004 · ADR-233): un FetchLike que contesta WSAA,
// WSFEv1 y el padrón A5 con los sobres sintéticos de tests/fixtures/arcaSoap.ts
// y padronA5.ts. Lleva la numeración por punto de venta y tipo (un número
// que no es el último + 1 da 10016, como ARCA) y recuerda los CAE emitidos
// para FECompConsultar.
//
// Lo usan el dry-run del grabador (scripts/arca-record-fixtures.mjs) y sus
// tests; FIS-006 (runner) y FIS-008 (caos) lo extienden con enqueue(): la
// próxima llamada a una operación devuelve lo encolado (otro XML, un HTTP 5xx
// o un timeout). Nunca sale a la red.
//
// FIS-008 (ADR-240): `{ timeout: true, commit: true }` es el caso incierto
// real: ARCA procesa el pedido (autoriza el número) y la respuesta no llega.
// `issued` y `informed` dejan ver lo que ARCA tiene, para la invariante de
// numeración del banco de caos (tests/unit/arcaChaos.test.ts).
//
// FIS-006 (runner de 100 comprobantes, ADR-241) suma, sin cambiar lo que ya
// hacía: `approveA` (la Factura A se aprueba como cualquier otra en vez de
// rechazarse con observaciones) y `echoConsulta` (FECompConsultar devuelve la
// fecha y el documento del comprobante pedido).
// =============================================================================
import type { FetchLike } from "../../../supabase/functions/_shared/arca/client.ts";
import * as F from "../arcaSoap.ts";
import * as P from "../padronA5.ts";

export type FakeReply =
  | { xml: string; status?: number }
  | { status: number; body: string }
  /** Sin respuesta hasta el abort del cliente. commit: ARCA procesó el pedido igual. */
  | { timeout: true; commit?: boolean };

export interface FakeArcaCall {
  url: string;
  op: string;
  body: string;
}

export interface FakeArca {
  fetch: FetchLike;
  calls: FakeArcaCall[];
  /** Último número autorizado por "pv-tipo". */
  last: Map<string, number>;
  /** CAE que ARCA autorizó, por "pv-tipo-nro". */
  issued: Map<string, { cae: string; total: string; fch?: string | null; docNro?: string }>;
  /** Comprobantes CAEA informados (FECAEARegInformativo aprobado), por "pv-tipo-nro" → veces. */
  informed: Map<string, number>;
  /** La próxima llamada a `op` (FECAESolicitar, loginCms, getPersona_v2…) devuelve esto. */
  enqueue(op: string, reply: FakeReply): void;
}

const tagNum = (xml: string, tag: string): number | null => {
  const m = xml.match(new RegExp(`<(?:\\w+:)?${tag}>\\s*(-?\\d+)\\s*</(?:\\w+:)?${tag}>`));
  return m ? Number(m[1]) : null;
};

function opOf(url: string, body: string, action: string): string {
  if (/loginCms/i.test(body) || /LoginCms/.test(url)) return "loginCms";
  if (/getPersona_v2/.test(body)) return "getPersona_v2";
  const a = action.replace(/"/g, "");
  return a.slice(a.lastIndexOf("/") + 1) || "desconocida";
}

export interface FakeArcaOpts {
  initialLast?: Record<string, number>;
  /** FIS-006: la Factura A (tipo 1) se aprueba en vez de rechazarse con observaciones. */
  approveA?: boolean;
  /** FIS-006: FECompConsultar devuelve la fecha y el documento del comprobante (sin esto, los fijos de siempre). */
  echoConsulta?: boolean;
}

export function createFakeArca(opts: FakeArcaOpts = {}): FakeArca {
  const calls: FakeArcaCall[] = [];
  const last = new Map<string, number>(Object.entries(opts.initialLast ?? {}));
  const issued = new Map<string, { cae: string; total: string; fch?: string | null; docNro?: string }>();
  const informed = new Map<string, number>();
  const queue = new Map<string, FakeReply[]>();
  let caeSeq = 0;

  const answer = (op: string, body: string): string => {
    const pv = tagNum(body, "PtoVta") ?? 1;
    const tipo = tagNum(body, "CbteTipo") ?? 6;
    const key = `${pv}-${tipo}`;
    switch (op) {
      case "loginCms":
        return F.WSAA_LOGIN_OK();
      case "getPersona_v2":
        return P.RI_JURIDICA;
      case "FEDummy":
        return F.FEDUMMY_OK;
      case "FECompUltimoAutorizado":
        return F.ULTIMO(last.get(key) ?? 0, pv, tipo);
      case "FECAESolicitar": {
        const nro = tagNum(body, "CbteDesde") ?? 0;
        if (nro !== (last.get(key) ?? 0) + 1) return F.CAE_NUMERACION;
        // Factura A: rechazo con observaciones (el caso que más cuesta provocar en homologación).
        if (tipo === 1 && !opts.approveA) return F.CAE_RECHAZADO_OBS(nro);
        last.set(key, nro);
        const cae = `7641${String(++caeSeq).padStart(10, "0")}`;
        const total = body.match(/<(?:\w+:)?ImpTotal>([\d.]+)</)?.[1] ?? "0";
        const fch = body.match(/<(?:\w+:)?CbteFch>(\d{8})</)?.[1] ?? null;
        const docNro = body.match(/<(?:\w+:)?DocNro>(\d+)</)?.[1] ?? "0";
        issued.set(`${key}-${nro}`, { cae, total, fch, docNro });
        return F.CAE_APROBADO(nro, cae);
      }
      case "FECompConsultar": {
        const nro = tagNum(body, "CbteNro") ?? 0;
        const hit = issued.get(`${key}-${nro}`);
        if (!hit) return F.ULTIMO_ERR("602", "No existen datos en nuestros registros para los parametros ingresados.");
        if (!opts.echoConsulta) return F.CONSULTA(nro, hit.cae, hit.total);
        const xml = F.CONSULTA(nro, hit.cae, hit.total, hit.docNro ?? "0");
        return hit.fch ? xml.replace("<CbteFch>20261013</CbteFch>", `<CbteFch>${hit.fch}</CbteFch>`) : xml;
      }
      case "FEParamGetPtosVenta":
        return F.PTOS_VENTA;
      case "FEParamGetTiposIva":
        return F.TIPOS_IVA;
      case "FECAEAConsultar":
        return F.CAEA_CONSULTA(tagNum(body, "Periodo") ?? 202610, tagNum(body, "Orden") ?? 1);
      case "FECAEASolicitar":
        return F.CAEA_OTORGADO(tagNum(body, "Periodo") ?? 202610, tagNum(body, "Orden") ?? 1);
      case "FECAEARegInformativo": {
        const nro = tagNum(body, "CbteDesde") ?? 0;
        const k = `${key}-${nro}`;
        informed.set(k, (informed.get(k) ?? 0) + 1);
        return F.CAEA_INFORMADO(nro);
      }
      default:
        return "";
    }
  };

  const fetch: FetchLike = async (url, init) => {
    const op = opOf(url, init.body, init.headers.SOAPAction ?? "");
    calls.push({ url, op, body: init.body });
    const q = queue.get(op);
    const reply = q?.shift();
    if (reply) {
      if ("timeout" in reply) {
        // ARCA lo procesó (autorizó el número) pero la respuesta se pierde.
        if (reply.commit) answer(op, init.body);
        // Como un servidor que no contesta: espera al abort del cliente.
        await new Promise<void>((_, reject) => {
          const err = Object.assign(new Error("aborted"), { name: "AbortError" });
          if (init.signal?.aborted) reject(err);
          init.signal?.addEventListener("abort", () => reject(err));
        });
      }
      if ("xml" in reply) return { status: reply.status ?? 200, text: async () => reply.xml };
      if ("body" in reply) return { status: reply.status, text: async () => reply.body };
    }
    const xml = answer(op, init.body);
    return xml ? { status: 200, text: async () => xml } : { status: 500, text: async () => "operación no simulada" };
  };

  return {
    fetch,
    calls,
    last,
    issued,
    informed,
    enqueue(op, reply) {
      const q = queue.get(op) ?? [];
      q.push(reply);
      queue.set(op, q);
    },
  };
}
