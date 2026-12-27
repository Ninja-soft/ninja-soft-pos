import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { MAX_REPORT_BYTES, redact } from "@/lib/errors/clientError";
import { parseCspReport } from "@/lib/security/cspReport";
import {
  BodyTooLargeError,
  createIpLimiter,
  readTextLimited,
} from "@/supabase/functions/_shared/requestGuard";
// En Vercel la IP confiable es x-forwarded-for (Vercel la sobrescribe); el
// clientIp de las Edges usa cf-connecting-ip, que acá no existe (SEC-51).
import { clientIp } from "@/lib/api/ipRateLimit";
import {
  clientIncidentKey,
  clientIncidentSample,
  CLIENT_INCIDENT_THRESHOLD,
  createIncidentCounter,
  upsertOpsIncident,
} from "@/lib/ops/incidents";

// Reporte de errores del front (ADR-098). Lo mandan los error boundaries con
// sendBeacon; queda como una línea JSON `event: "client_error"` en los logs de
// Vercel (Functions). Público y sin sesión (falla también en /login), así que:
// mismo origen, cuerpo chico, esquema cerrado y tope por IP.
// OPS-35 (ADR-229): si el mismo error (digest, o nombre + path) se repite
// CLIENT_INCIDENT_THRESHOLD veces en 10 min en esta instancia, además abre o
// suma a un incidente `client_error` en ops_incidents con el service role
// (server-only; dormido sin SUPABASE_SERVICE_ROLE_KEY). La muestra no lleva el
// mensaje (texto libre): nombre, boundary, path sin ids y digest.
export const dynamic = "force-dynamic";

const limiter = createIpLimiter(20, 60_000);
// Reportes de la CSP report-only (SEC-44): un navegador puede mandar varios por página.
const cspLimiter = createIpLimiter(60, 60_000);
const incidents = createIncidentCounter();

const schema = z
  .object({
    boundary: z.string().max(40),
    kind: z.enum(["update", "network", "unknown"]),
    name: z.string().max(80),
    message: z.string().max(500),
    digest: z.string().max(64).nullable(),
    path: z.string().max(200),
    stack: z.string().max(2000).nullable(),
    release: z.string().max(40).nullable(),
  })
  .strict();

function sameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true; // sendBeacon de algunos navegadores no lo manda
  try {
    return new URL(origin).host === req.headers.get("host");
  } catch {
    return false;
  }
}

// `?kind=csp`: violación de la CSP en report-only (SEC-44 · ADR-197). Queda como
// `event: "csp_violation"` en los logs, sin query strings ni muestras de código.
async function cspReport(req: NextRequest): Promise<NextResponse> {
  if (!cspLimiter.hit(clientIp(req.headers))) return new NextResponse(null, { status: 429, headers: { "Retry-After": "60" } });
  let text: string;
  try {
    text = await readTextLimited(req, MAX_REPORT_BYTES);
  } catch (e) {
    return new NextResponse(null, { status: e instanceof BodyTooLargeError ? 413 : 400 });
  }
  let violation;
  try {
    violation = parseCspReport(JSON.parse(text));
  } catch {
    violation = null;
  }
  if (!violation) return new NextResponse(null, { status: 400 });
  console.warn(
    JSON.stringify({
      level: "warn",
      event: "csp_violation",
      env: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
      ua: (req.headers.get("user-agent") ?? "").slice(0, 200),
      ...violation,
      blocked: violation.blocked ? redact(violation.blocked) : null,
      source: violation.source ? redact(violation.source) : null,
    }),
  );
  return new NextResponse(null, { status: 204 });
}

export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) return new NextResponse(null, { status: 403 });
  if (req.nextUrl.searchParams.get("kind") === "csp") return cspReport(req);
  if (!limiter.hit(clientIp(req.headers))) return new NextResponse(null, { status: 429, headers: { "Retry-After": "60" } });
  let text: string;
  try {
    text = await readTextLimited(req, MAX_REPORT_BYTES);
  } catch (e) {
    return new NextResponse(null, { status: e instanceof BodyTooLargeError ? 413 : 400 });
  }
  let parsed: z.infer<typeof schema>;
  try {
    parsed = schema.parse(JSON.parse(text));
  } catch {
    return new NextResponse(null, { status: 400 });
  }
  console.error(
    JSON.stringify({
      level: "error",
      event: "client_error",
      env: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
      ua: (req.headers.get("user-agent") ?? "").slice(0, 200),
      ...parsed,
      // El cliente ya lo limpia; se repite acá porque el cuerpo no es confiable.
      message: redact(parsed.message),
      stack: parsed.stack ? redact(parsed.stack) : null,
    }),
  );
  if (incidents.hit(clientIncidentKey(parsed))) {
    await upsertOpsIncident(
      {
        fetchFn: fetch,
        supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
        serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      },
      {
        source: "client_error",
        key: clientIncidentKey(parsed),
        severity: "medium",
        sample: clientIncidentSample(parsed),
        count: CLIENT_INCIDENT_THRESHOLD,
      },
    );
  }
  return new NextResponse(null, { status: 204 });
}
