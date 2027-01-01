// =============================================================================
// _shared/shipping/soap.ts  (ADR-103 · LOG-02 · ADR-323)
//
// Cliente SOAP 1.1 mínimo para web services ASMX (.NET) como OCA e-Pak: el
// sobre se arma a mano y la respuesta se lee con un parser XML liviano, sin
// dependencias (corre igual en Deno y en Vitest). PURO (recibe el fetch).
//
// Seguridad del parser: no resuelve entidades externas ni DTD (un <!DOCTYPE>
// o <!ENTITY> se rechaza), sólo decodifica las 5 entidades XML y las
// referencias numéricas; tope de tamaño y de profundidad.
// =============================================================================
import { errorFromResponse, httpCall } from "./http.ts";
import { CarrierError, type FetchLike } from "./types.ts";

export const MAX_XML_BYTES = 16 * 1024 * 1024;
const MAX_DEPTH = 64;

export interface XmlNode {
  /** Nombre local (sin prefijo de namespace). */
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  /** Texto propio (concatenado, sin los hijos). */
  text: string;
}

// ---------------------------------------------------------------------------
// Escape y decodificación
// ---------------------------------------------------------------------------
export function xmlEscape(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

export function xmlDecode(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,4});/g, (m, ref: string) => {
    if (ref[0] === "#") {
      const cp = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    return NAMED[ref] ?? m;
  });
}

const localName = (qname: string) => {
  const i = qname.indexOf(":");
  return i >= 0 ? qname.slice(i + 1) : qname;
};

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------
const ATTR = /([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;

/** Parsea un documento XML. Lanza CarrierError("unknown") si no es XML válido. */
export function parseXml(xml: string): XmlNode {
  if (xml.length > MAX_XML_BYTES) throw new CarrierError("unknown", "La respuesta de la logística es demasiado grande.");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new CarrierError("unknown", "La respuesta de la logística trae un DTD: se rechaza.");
  const bad = () => new CarrierError("unknown", "La logística respondió un XML inválido.");
  const root: XmlNode = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      stack[stack.length - 1]!.text += xmlDecode(xml.slice(i));
      break;
    }
    if (lt > i) stack[stack.length - 1]!.text += xmlDecode(xml.slice(i, lt));
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end < 0) throw bad();
      i = end + 3;
    } else if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end < 0) throw bad();
      stack[stack.length - 1]!.text += xml.slice(lt + 9, end);
      i = end + 3;
    } else if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end < 0) throw bad();
      i = end + 2;
    } else if (xml.startsWith("</", lt)) {
      const end = xml.indexOf(">", lt + 2);
      if (end < 0) throw bad();
      const name = localName(xml.slice(lt + 2, end).trim());
      const top = stack.pop();
      if (!top || top === root || top.name !== name) throw bad();
      i = end + 1;
    } else {
      // Etiqueta de apertura: buscar el ">" fuera de comillas.
      let j = lt + 1;
      let q: string | null = null;
      for (; j < n; j++) {
        const c = xml[j]!;
        if (q) {
          if (c === q) q = null;
        } else if (c === '"' || c === "'") q = c;
        else if (c === ">") break;
      }
      if (j >= n) throw bad();
      let body = xml.slice(lt + 1, j);
      const selfClose = body.endsWith("/");
      if (selfClose) body = body.slice(0, -1);
      const m = /^([A-Za-z_][\w.:-]*)/.exec(body);
      if (!m) throw bad();
      const node: XmlNode = { name: localName(m[1]!), attrs: {}, children: [], text: "" };
      for (const a of body.slice(m[1]!.length).matchAll(ATTR)) {
        const k = a[1]!;
        if (k === "xmlns" || k.startsWith("xmlns:")) continue;
        node.attrs[localName(k)] = xmlDecode(a[3] ?? a[4] ?? "");
      }
      stack[stack.length - 1]!.children.push(node);
      if (!selfClose) {
        if (stack.length > MAX_DEPTH) throw bad();
        stack.push(node);
      }
      i = j + 1;
    }
  }
  if (stack.length !== 1) throw bad();
  const doc = root.children[0];
  if (!doc || root.children.length !== 1) throw bad();
  return doc;
}

export function child(node: XmlNode | null | undefined, name: string): XmlNode | null {
  if (!node) return null;
  const lower = name.toLowerCase();
  return node.children.find((c) => c.name.toLowerCase() === lower) ?? null;
}

/** Primer descendiente (en profundidad) con ese nombre local, sin distinguir mayúsculas. */
export function find(node: XmlNode | null | undefined, name: string): XmlNode | null {
  if (!node) return null;
  const lower = name.toLowerCase();
  const walk = (x: XmlNode): XmlNode | null => {
    for (const c of x.children) {
      if (c.name.toLowerCase() === lower) return c;
      const r = walk(c);
      if (r) return r;
    }
    return null;
  };
  return walk(node);
}

/** Texto de un hijo, recortado (las respuestas de OCA vienen con espacios de relleno). */
export function textOf(node: XmlNode | null | undefined, name: string): string {
  return (child(node, name)?.text ?? "").trim();
}

/** Registro plano de un nodo: hijo → texto recortado. */
export function record(node: XmlNode): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of node.children) if (!(c.name in out)) out[c.name] = c.text.trim();
  return out;
}

/**
 * Filas de un DataSet de .NET (xs:schema + diffgr:diffgram): las filas son los
 * hijos del primer hijo del diffgram. `table` filtra por nombre de tabla.
 */
export function dataSetRows(result: XmlNode | null | undefined, table?: string): Record<string, string>[] {
  const dg = find(result, "diffgram");
  const ds = dg?.children[0];
  if (!ds) return [];
  const lower = table?.toLowerCase();
  return ds.children.filter((r) => !lower || r.name.toLowerCase() === lower).map(record);
}

// ---------------------------------------------------------------------------
// Sobre y llamada
// ---------------------------------------------------------------------------
export type SoapParam = string | number | boolean | null | undefined;

/** Sobre SOAP 1.1: <Method xmlns="ns"><param>valor</param>…</Method>. null/undefined se omite. */
export function soapEnvelope(ns: string, method: string, params: [string, SoapParam][]): string {
  const inner = params
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `<${k}>${xmlEscape(typeof v === "boolean" ? (v ? "true" : "false") : v)}</${k}>`)
    .join("");
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">` +
    `<soap:Body><${method} xmlns="${xmlEscape(ns)}">${inner}</${method}></soap:Body></soap:Envelope>`
  );
}

export interface SoapFault {
  code: string;
  message: string;
}

/** SOAP Fault del sobre (o null). El mensaje queda legible: sin el prefijo de .NET. */
export function soapFault(doc: XmlNode): SoapFault | null {
  const f = find(doc, "Fault");
  if (!f) return null;
  const code = localName(textOf(f, "faultcode") || textOf(child(f, "Code"), "Value"));
  const raw = textOf(f, "faultstring") || textOf(child(f, "Reason"), "Text") || "Error sin detalle";
  const message = raw
    .replace(/^System\.Web\.Services\.Protocols\.SoapException:\s*/i, "")
    .replace(/^Server was unable to (process|read) request\.\s*-+>\s*/i, "")
    .replace(/^[\w.]+Exception:\s*/, "")
    .split(/\r?\n\s+at /)[0]!
    .trim()
    .slice(0, 300);
  return { code: code || "Server", message: message || "Error sin detalle" };
}

export interface SoapCall {
  url: string;
  ns: string;
  method: string;
  params: [string, SoapParam][];
  /** true = la operación escribe en el carrier (un corte la deja en duda). */
  write: boolean;
  /** Nombre legible para los mensajes ("Cotización de OCA"). */
  what: string;
  timeoutMs?: number;
  /** Fault → CarrierError propio del carrier (null = el genérico). */
  mapFault?: (f: SoapFault) => CarrierError | null;
}

/** Llama al método y devuelve el nodo <MethodResult>. */
export async function soapCall(fetchFn: FetchLike, call: SoapCall): Promise<XmlNode> {
  let res: Response;
  try {
    res = await httpCall(fetchFn, {
      method: "POST",
      url: call.url,
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        SOAPAction: `"${call.ns}/${call.method}"`,
      },
      body: soapEnvelope(call.ns, call.method, call.params),
      timeoutMs: call.timeoutMs,
    });
  } catch (e) {
    // SOAP siempre es POST: una consulta cortada no escribió nada y se reintenta.
    if (!call.write && e instanceof CarrierError) {
      throw new CarrierError(e.code, e.message, { retryable: true, httpStatus: e.httpStatus });
    }
    throw e;
  }
  let text = "";
  try {
    text = await res.clone().text();
  } catch {
    text = "";
  }
  let doc: XmlNode | null = null;
  if (/^\s*</.test(text)) {
    try {
      doc = parseXml(text);
    } catch {
      doc = null;
    }
  }
  // ASMX responde un Fault con HTTP 500: es una respuesta definitiva (el
  // servidor procesó y rechazó), no un corte: no queda en duda.
  const fault = doc ? soapFault(doc) : null;
  if (fault) {
    const mapped = call.mapFault?.(fault);
    if (mapped) throw mapped;
    const client = /client|sender/i.test(fault.code);
    throw new CarrierError(client ? "validation" : call.write ? "unknown" : "carrier_unavailable", `${call.what}: ${fault.message}`, {
      retryable: !client && !call.write,
      httpStatus: res.status,
    });
  }
  const method = call.method.replace(/\W/g, "");
  if (!res.ok) throw await errorFromResponse(res, call.write ? "POST" : "GET", call.what);
  if (!doc || doc.name !== "Envelope") {
    throw new CarrierError("carrier_unavailable", `${call.what}: la respuesta no es un sobre SOAP.`, {
      retryable: !call.write,
      uncertain: call.write,
      httpStatus: res.status,
    });
  }
  const result = find(doc, `${method}Result`);
  const response = find(doc, `${method}Response`);
  if (!response) {
    throw new CarrierError("unknown", `${call.what}: respuesta SOAP sin ${method}Response.`, { uncertain: call.write, retryable: !call.write });
  }
  return result ?? { name: `${method}Result`, attrs: {}, children: [], text: "" };
}
