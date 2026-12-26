// Headers de seguridad de toda la app (SEC-44 · ADR-197). Lo usa `next.config.mjs`
// en `headers()`; vive en .mjs para que el config lo importe sin compilar TS.
//
// La CSP va SÓLO como `Content-Security-Policy-Report-Only`: no bloquea nada, manda
// los reportes a `/api/client-error?kind=csp`. Pasar a enforce es otra tarea, después
// de una semana sin reportes (y antes hay que resolver los scripts inline, ver ADR).

/** Ruta que recibe los reportes de violación (la misma del reporte de errores, ADR-098). */
export const CSP_REPORT_PATH = "/api/client-error?kind=csp";

/**
 * Origen https y wss del proyecto de Supabase (REST, Auth, Storage, Edge, Realtime).
 * Sin la variable (build local sin .env) cae al comodín de Supabase.
 * @param {string | undefined} supabaseUrl
 * @returns {string[]}
 */
export function supabaseOrigins(supabaseUrl) {
  try {
    if (!supabaseUrl) throw new Error("sin url");
    const u = new URL(supabaseUrl);
    return [u.origin, `${u.protocol === "http:" ? "ws:" : "wss:"}//${u.host}`];
  } catch {
    return ["https://*.supabase.co", "wss://*.supabase.co"];
  }
}

/**
 * Política CSP armada con lo que la app carga de verdad desde el navegador:
 * - script: propios + Leaflet de unpkg (mapas de reparto/logística). `'unsafe-inline'`
 *   porque Next 14 mete sus propios `<script>` inline (payload RSC `self.__next_f`)
 *   además de los 3 nuestros; con hashes cada página reportaría esos (ADR-197).
 * - style: inline (Next/Radix/estilos en línea) + Google Fonts y la CSS de Leaflet.
 *   Los iframes `srcdoc` (vista previa de emails, etiquetas) heredan esta política.
 * - img: `https:` porque los logos de negocio y las imágenes de producto pueden venir
 *   de cualquier URL https (importaciones, Mercado Libre, Cloudinary, Supabase Storage).
 * - connect: Supabase https + wss (Realtime), cotización de dolarapi.com y el puente
 *   local de terminales/hardware por WebSocket en 127.0.0.1.
 * - frame-ancestors: `'self'` salvo donde la ruta sea embebible (`frameAncestors: false`).
 * @param {{ supabaseUrl?: string, frameAncestors?: boolean, vercelPreview?: boolean }} [opts]
 * @returns {string}
 */
export function buildCsp({ supabaseUrl, frameAncestors = true, vercelPreview = false } = {}) {
  // Toolbar de comentarios de Vercel: sólo en los previews.
  const live = vercelPreview ? ["https://vercel.live"] : [];
  const directives = {
    "default-src": ["'self'"],
    "script-src": ["'self'", "'unsafe-inline'", "https://unpkg.com", ...live],
    "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://unpkg.com"],
    "img-src": ["'self'", "data:", "blob:", "https:"],
    "font-src": ["'self'", "data:", "https://fonts.gstatic.com"],
    "connect-src": [
      "'self'",
      ...supabaseOrigins(supabaseUrl),
      "https://dolarapi.com",
      "ws://127.0.0.1:*",
      "ws://localhost:*",
      ...(vercelPreview ? ["https://vercel.live", "wss://ws-us3.pusher.com"] : []),
    ],
    "media-src": ["'self'", "blob:", "data:"],
    "worker-src": ["'self'", "blob:"],
    "frame-src": ["'self'", "blob:", ...live],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    ...(frameAncestors ? { "frame-ancestors": ["'self'"] } : {}),
    "report-uri": [CSP_REPORT_PATH],
  };
  return Object.entries(directives)
    .map(([k, v]) => `${k} ${v.join(" ")}`)
    .join("; ");
}

/**
 * Rutas embebibles en sitios de terceros: el catálogo público `/c/{slug}` (un negocio
 * puede ponerlo en un iframe de su web). Ahí no va `X-Frame-Options` ni `frame-ancestors`.
 * El resto (POS, panel, /pagar, display y KDS, que se abren con window.open) no se embebe.
 */
export const EMBEDDABLE_SOURCE = "/c/:path*";

/**
 * Entradas para `headers()` de next.config. El orden importa: Next aplica todas las que
 * coinciden y, con la misma clave, gana la última (la CSP de `/c/*` pisa la general).
 * @param {{ supabaseUrl?: string, vercelPreview?: boolean }} [opts]
 */
export function securityHeaders({ supabaseUrl, vercelPreview = false } = {}) {
  const base = [
    { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    // El POS usa la cámara (escáner, DNI) y reparto la ubicación; micrófono no.
    { key: "Permissions-Policy", value: "camera=(self), geolocation=(self), microphone=()" },
  ];
  return [
    {
      source: "/:path*",
      headers: [
        ...base,
        { key: "Content-Security-Policy-Report-Only", value: buildCsp({ supabaseUrl, vercelPreview }) },
      ],
    },
    // Todo menos el catálogo público embebible.
    {
      source: "/((?!c/).*)",
      headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }],
    },
    {
      source: EMBEDDABLE_SOURCE,
      headers: [
        {
          key: "Content-Security-Policy-Report-Only",
          value: buildCsp({ supabaseUrl, vercelPreview, frameAncestors: false }),
        },
      ],
    },
  ];
}
