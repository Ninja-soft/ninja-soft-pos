// =============================================================================
// Saneador de los SOAP grabados de ARCA (FIS-004 · ADR-233). PURO.
//
// El grabador (scripts/arca-record-fixtures.mjs) pasa cada request y cada
// response por acá antes de escribirlos en tests/fixtures/arca/recorded/. El
// repo es público: nada de lo que identifica al certificado o da acceso puede
// quedar en un fixture.
//
//   Token / Sign / in0 (CMS)   → TOKEN-SANEADO / SIGN-SANEADO / CMS-SANEADO
//   CUIT (11 dígitos válidos)  → la del emisor 20000000001; las demás
//                                20000000028, 20000000036… (siempre válidas,
//                                la misma CUIT original da la misma falsa)
//   DNI en DocNro (7-8 díg.)   → 12345678
//   CAE / CodAutorizacion      → 76000000000001, 76000000000002… (14 dígitos)
//   CAEA                       → 31000000000001…
//   fechas de la sesión        → corridas de mes para que la grabación caiga
//                                en enero de 2026 (mismo día y hora: los
//                                vencimientos y quincenas siguen cerrando)
//   razón social, nombre, apellido, domicilio, CP, CN del certificado
//                              → textos fijos
//   secretos extra (opción)    → SANEADO
//
// La CUIT de ARCA (33693450239, emisora de WSAA) es pública y queda. Las
// fechas de los catálogos (FchDesde / FchHasta de FEParamGet*) no son de la
// sesión y quedan como vienen.
//
// assertClean() falla (sin mostrar el valor) si queda algo; findLeaks() es la
// versión sin estado que usa el test sobre los archivos ya grabados.
// sanitize() se aplica una vez por texto crudo: dos pasadas correrían las
// fechas dos veces.
// =============================================================================
import { decodeEntities } from "../../../supabase/functions/_shared/arca/xml.ts";

export const ARCA_CUIT = "33693450239";
export const TOKEN_PLACEHOLDER = "TOKEN-SANEADO";
export const SIGN_PLACEHOLDER = "SIGN-SANEADO";
export const CMS_PLACEHOLDER = "CMS-SANEADO";
export const SECRET_PLACEHOLDER = "SANEADO";
export const DNI_PLACEHOLDER = "12345678";
/** Mes al que se corren las fechas de la sesión (enero de 2026). */
export const DATE_ANCHOR = { year: 2026, month: 1 } as const;

const WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];

/** Dígito verificador de los 10 primeros dígitos; null si no tiene (resto 1). */
export function cuitCheckDigit(base10: string): number | null {
  if (!/^\d{10}$/.test(base10)) return null;
  const sum = WEIGHTS.reduce((a, w, i) => a + w * Number(base10[i]), 0);
  const r = 11 - (sum % 11);
  if (r === 11) return 0;
  if (r === 10) return null;
  return r;
}

export function isValidCuit(v: string): boolean {
  if (!/^\d{11}$/.test(v)) return false;
  const d = cuitCheckDigit(v.slice(0, 10));
  return d != null && d === Number(v[10]);
}

const FAKE_CUITS: string[] = [];
/** i-ésima CUIT falsa válida: 20000000001, 20000000028, … */
export function fakeCuit(i: number): string {
  let n = FAKE_CUITS.length ? Number(FAKE_CUITS[FAKE_CUITS.length - 1]!.slice(2, 10)) + 1 : 0;
  while (FAKE_CUITS.length <= i) {
    const base = `20${String(n).padStart(8, "0")}`;
    const d = cuitCheckDigit(base);
    if (d != null) FAKE_CUITS.push(base + d);
    n++;
  }
  return FAKE_CUITS[i]!;
}

/** ¿Es una de las CUIT que pone el saneador? */
export function isFakeCuit(v: string): boolean {
  return /^2000000\d{4}$/.test(v) && isValidCuit(v);
}

export const fakeCae = (i: number) => `76${String(i + 1).padStart(12, "0")}`;
export const fakeCaea = (i: number) => `31${String(i + 1).padStart(12, "0")}`;
const isFakeCae = (v: string) => /^7600000\d{7}$/.test(v) || /^3100000\d{7}$/.test(v);

// --- fechas ----------------------------------------------------------------------
/** Tags con fechas de la sesión (los de catálogo, FchDesde / FchHasta, no). */
export const DATE_TAGS = [
  "CbteFch",
  "CAEFchVto",
  "FchVto",
  "FchProceso",
  "FchVigDesde",
  "FchVigHasta",
  "FchTopeInf",
  "FchServDesde",
  "FchServHasta",
  "FchVtoPago",
  "FchBaja",
  "CbteFchHsGen",
  "Periodo",
  "fecha",
  "fechaHora",
  "generationTime",
  "expirationTime",
  "periodo",
  "fechaContratoSocial",
  "fechaNacimiento",
  "fechaFallecimiento",
] as const;

const NAME_TAGS: Record<string, string> = {
  razonSocial: "RAZON SOCIAL SANEADA",
  nombre: "NOMBRE SANEADO",
  apellido: "APELLIDO SANEADO",
  direccion: "CALLE SANEADA 123",
  localidad: "LOCALIDAD SANEADA",
  codPostal: "0000",
};

/** Fecha de la grabación en Argentina (UTC-3): año y mes. */
function arYearMonth(d: Date): { year: number; month: number } {
  const t = new Date(d.getTime() - 3 * 3600_000);
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1 };
}

function shiftYmd(y: number, m: number, d: number, deltaMonths: number): [number, number, number] {
  const total = y * 12 + (m - 1) + deltaMonths;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return [ny, nm, Math.min(d, last)];
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** Corre una fecha (AAAAMMDD, AAAAMMDDhhmmss, AAAAMM o ISO) deltaMonths meses. Lo demás queda igual. */
export function shiftDateValue(v: string, deltaMonths: number): string {
  let m: RegExpMatchArray | null;
  if ((m = v.match(/^(\d{4})(\d{2})(\d{2})(\d{6})?$/))) {
    const [y, mo, d] = shiftYmd(Number(m[1]), Number(m[2]), Number(m[3]), deltaMonths);
    return `${y}${p2(mo)}${p2(d)}${m[4] ?? ""}`;
  }
  if ((m = v.match(/^(\d{4})(\d{2})$/))) {
    const [y, mo] = shiftYmd(Number(m[1]), Number(m[2]), 1, deltaMonths);
    return `${y}${p2(mo)}`;
  }
  if ((m = v.match(/^(\d{4})-(\d{2})-(\d{2})(.*)$/s))) {
    const [y, mo, d] = shiftYmd(Number(m[1]), Number(m[2]), Number(m[3]), deltaMonths);
    return `${y}-${p2(mo)}-${p2(d)}${m[4]}`;
  }
  return v;
}

// --- helpers de XML ----------------------------------------------------------------
const PFX = "(?:[A-Za-z_][\\w.-]*:)?";

/** Reemplaza el contenido de cada <tag>…</tag> (con o sin prefijo). */
function replaceTag(xml: string, tag: string, fn: (content: string) => string, flags = "g"): string {
  const re = new RegExp(`(<${PFX}${tag}(?:\\s[^>]*)?>)([\\s\\S]*?)(</${PFX}${tag}\\s*>)`, flags);
  return xml.replace(re, (_all, open: string, content: string, close: string) => open + fn(content) + close);
}

function tagContents(xml: string, tag: string, flags = "g"): string[] {
  const re = new RegExp(`<${PFX}${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${PFX}${tag}\\s*>`, flags);
  return [...xml.matchAll(re)].map((m) => m[1] ?? "");
}

const escapeForXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const replaceAll = (s: string, from: string, to: string) => (from ? s.split(from).join(to) : s);

// --- saneador con estado (una sesión de grabación) ---------------------------------
export interface SanitizeOptions {
  /** CUIT del certificado (emisor): pasa a 20000000001. */
  emitterCuit?: string | null;
  /** Momento de la grabación: define cuántos meses se corren las fechas. */
  recordedAt: Date;
  /** Valores que no pueden quedar en ningún archivo (CN del certificado, etc.). */
  secrets?: string[];
}

export interface Sanitizer {
  sanitize(xml: string): string;
  /** Falla si queda un dato sensible conocido o algo de findLeaks. */
  assertClean(xml: string): void;
  addSecret(...values: (string | null | undefined)[]): void;
  /** Meses que se corrieron las fechas. */
  readonly deltaMonths: number;
}

export function createSanitizer(opts: SanitizeOptions): Sanitizer {
  const cuits = new Map<string, string>();
  const caes = new Map<string, string>();
  const caeas = new Map<string, string>();
  const literals = new Map<string, string>(); // valor original → reemplazo (nombres, CN, secretos)
  const rec = arYearMonth(opts.recordedAt);
  const deltaMonths = DATE_ANCHOR.year * 12 + (DATE_ANCHOR.month - 1) - (rec.year * 12 + (rec.month - 1));

  const emitter = (opts.emitterCuit ?? "").replace(/\D/g, "");
  if (emitter) cuits.set(emitter, fakeCuit(0));
  let nextCuit = 1;

  const addSecret = (...values: (string | null | undefined)[]) => {
    for (const v of values) {
      if (v && v.length >= 6 && !literals.has(v)) literals.set(v, SECRET_PLACEHOLDER);
    }
  };
  addSecret(...(opts.secrets ?? []));

  const mapCuit = (c: string): string => {
    if (c === ARCA_CUIT || isFakeCuit(c) || !isValidCuit(c)) return c;
    let f = cuits.get(c);
    if (!f) {
      f = fakeCuit(nextCuit++);
      cuits.set(c, f);
    }
    return f;
  };

  const mapCode = (map: Map<string, string>, make: (i: number) => string) => (v: string) => {
    const t = v.trim();
    if (!/^\d{14}$/.test(t) || isFakeCae(t)) return v;
    let f = map.get(t);
    if (!f) {
      f = make(map.size);
      map.set(t, f);
    }
    return f;
  };

  function sanitize(xml: string): string {
    let out = xml;

    // 1) XML escapado adentro de loginCmsReturn (ticket de WSAA): se sanea por dentro.
    out = replaceTag(out, "loginCmsReturn", (c) => (c.includes("&lt;") ? escapeForXml(sanitize(decodeEntities(c))) : sanitize(c)));

    // 2) Credenciales.
    out = replaceTag(out, "[Tt]oken", () => TOKEN_PLACEHOLDER);
    out = replaceTag(out, "[Ss]ign", () => SIGN_PLACEHOLDER);
    out = replaceTag(out, "in0", () => CMS_PLACEHOLDER);

    // 3) Nombres y domicilios (y el mismo texto en cualquier otro lado).
    for (const [tag, ph] of Object.entries(NAME_TAGS)) {
      // El texto suelto se busca en el resto del archivo sólo si es largo (un CP o un nombre corto romperían el XML).
      if (tag !== "codPostal") {
        for (const v of tagContents(out, tag, "gi")) {
          if (v.trim().length >= 4 && v !== ph && !literals.has(v)) literals.set(v, ph);
        }
      }
      out = replaceTag(out, tag, (c) => (c.trim() ? ph : c), "gi");
    }
    // CN del certificado en el ticket de WSAA (la fuente, CN=wsaahomo de ARCA, queda).
    out = replaceTag(out, "destination", (c) =>
      c.replace(/CN=([^,<]+)/gi, (_m, cn: string) => {
        if (cn.trim().length >= 3) literals.set(cn.trim(), "certificado-saneado");
        return "CN=certificado-saneado";
      }),
    );

    // 4) CAE y CAEA (mismo original, mismo reemplazo en todos los archivos).
    out = replaceTag(out, "CAE", mapCode(caes, fakeCae));
    out = replaceTag(out, "CodAutorizacion", mapCode(caes, fakeCae));
    out = replaceTag(out, "CAEA", mapCode(caeas, fakeCaea));
    for (const [orig, f] of [...caes, ...caeas]) out = replaceAll(out, orig, f);

    // 5) DNI en DocNro.
    for (const tag of ["DocNro", "numeroDocumento"]) {
      out = replaceTag(out, tag, (c) => (/^\s*\d{7,8}\s*$/.test(c) ? DNI_PLACEHOLDER : c), "gi");
    }

    // 6) CUIT en cualquier lugar (tags, "CUIT 20…" del ticket, mensajes), también con guiones.
    out = out.replace(/(?<!\d)(\d{2})-(\d{8})-(\d)(?!\d)/g, (m, a: string, b: string, c: string) => {
      const f = mapCuit(a + b + c);
      return f === a + b + c ? m : `${f.slice(0, 2)}-${f.slice(2, 10)}-${f.slice(10)}`;
    });
    out = out.replace(/(?<!\d)\d{11}(?!\d)/g, (m) => mapCuit(m));

    // 7) Fechas de la sesión.
    if (deltaMonths !== 0) {
      for (const tag of DATE_TAGS) out = replaceTag(out, tag, (c) => shiftDateValue(c.trim(), deltaMonths));
    }

    // 8) Textos conocidos que hayan quedado en otro lado (mensajes, atributos).
    for (const [orig, ph] of literals) out = replaceAll(out, orig, ph);
    return out;
  }

  function assertClean(xml: string): void {
    const leaks = findLeaks(xml);
    const all = [xml, decodeEntities(xml)];
    const known: [string, Iterable<string>][] = [
      ["cuit", [...cuits.keys()].filter((c) => !isFakeCuit(c))],
      ["cae", [...caes.keys(), ...caeas.keys()]],
      ["texto sensible", literals.keys()],
    ];
    for (const [kind, values] of known) {
      for (const v of values) if (all.some((x) => x.includes(v))) leaks.push(kind);
    }
    if (leaks.length) throw new Error(`Fixture sin sanear (${[...new Set(leaks)].join(", ")}): no se escribe`);
  }

  return { sanitize, assertClean, addSecret, deltaMonths };
}

/**
 * Chequeo sin estado de un archivo ya saneado: credenciales con el
 * placeholder (o *** del redactXml de la Edge) y ninguna CUIT válida que no
 * sea una falsa del saneador o la de ARCA. Devuelve las categorías que fallan.
 */
export function findLeaks(xml: string): string[] {
  const leaks: string[] = [];
  const docs = [xml, decodeEntities(xml)];
  const okCred = (ph: string) => (c: string) => c === ph || c === "***" || c.trim() === "";
  for (const d of docs) {
    if (!tagContents(d, "[Tt]oken").every(okCred(TOKEN_PLACEHOLDER))) leaks.push("token");
    if (!tagContents(d, "[Ss]ign").every(okCred(SIGN_PLACEHOLDER))) leaks.push("sign");
    if (!tagContents(d, "in0").every(okCred(CMS_PLACEHOLDER))) leaks.push("cms");
    const cuits = [...d.matchAll(/(?<!\d)\d{11}(?!\d)/g), ...d.matchAll(/(?<!\d)(\d{2})-(\d{8})-(\d)(?!\d)/g)].map((m) =>
      m[0].replace(/-/g, ""),
    );
    if (cuits.some((c) => isValidCuit(c) && c !== ARCA_CUIT && !isFakeCuit(c))) leaks.push("cuit");
    for (const [tag, ph] of Object.entries(NAME_TAGS)) {
      if (tagContents(d, tag, "gi").some((c) => c.trim() && c !== ph)) leaks.push("nombre");
    }
    for (const tag of ["DocNro", "numeroDocumento"]) {
      if (tagContents(d, tag, "gi").some((c) => /^\s*\d{7,8}\s*$/.test(c) && c.trim() !== DNI_PLACEHOLDER)) leaks.push("dni");
    }
    for (const cn of tagContents(d, "destination")) {
      if ([...cn.matchAll(/CN=([^,<]+)/gi)].some((m) => m[1]!.trim() !== "certificado-saneado")) leaks.push("cn");
    }
    // Credenciales fuera de sus tags: el token de WSAA es base64 de "<?xml" (PD94bWwg) y
    // cualquier tira base64 larga (token, sign, CMS, certificado) es sospechosa.
    if (/PD94bWwg/.test(d) || /[A-Za-z0-9+/]{60,}={0,2}/.test(d)) leaks.push("base64");
    if (tagContents(d, "CAE").some((c) => /^\d{14}$/.test(c) && !isFakeCae(c))) leaks.push("cae");
    if (tagContents(d, "CodAutorizacion").some((c) => /^\d{14}$/.test(c) && !isFakeCae(c))) leaks.push("cae");
  }
  return [...new Set(leaks)];
}
