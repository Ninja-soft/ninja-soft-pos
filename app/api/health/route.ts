import { NextResponse, type NextRequest } from "next/server";
import {
  baseReport,
  deepChecks,
  opsAuthorized,
  opsCheck,
  type OpsCheck,
} from "@/lib/health";

// Healthcheck (roadmap H0, F1.5 · ADR-098). Público y sin sesión (el
// middleware lo deja pasar). Sin secretos ni datos de negocio.
//   GET /api/health          → liveness: el server responde, env y commit.
//   GET /api/health?deep=1   → además Supabase Auth y la base (anon key);
//                              503 si alguno falla. Para el monitor de uptime.
//   GET /api/health?deep=1&ops=1 + header x-health-token = HEALTH_OPS_TOKEN
//                            → además `ops`: conteos de crons y colas
//                              (OPS-32 · ADR-220). Sin token válido, o sin la
//                              env, la respuesta es la pública de siempre.
export const dynamic = "force-dynamic";

// Nunca se cachea (ni el CDN de Vercel ni el navegador): cada chequeo del
// monitor tiene que ver el estado real de ese momento.
const NO_STORE = { "Cache-Control": "no-store" };
// El chequeo profundo es público: se reutiliza 10 s por instancia para que un
// barrido de requests no se multiplique contra Supabase.
const DEEP_TTL_MS = 10_000;
// El de ops pide token, pero igual se reutiliza 30 s: lo llaman probes.
const OPS_TTL_MS = 30_000;
let lastDeep: {
  at: number;
  checks: Awaited<ReturnType<typeof deepChecks>>;
} | null = null;
// Se guarda la promesa (single-flight): probes simultáneos con la caché
// vencida comparten una sola llamada a la RPC.
let lastOps: { at: number; ops: Promise<OpsCheck> } | null = null;

export async function GET(req: NextRequest) {
  const report = baseReport(process.env);
  const params = req.nextUrl.searchParams;
  if (params.get("deep") !== "1")
    return NextResponse.json(report, { headers: NO_STORE });
  const wantOps =
    params.get("ops") === "1" &&
    opsAuthorized(
      req.headers.get("x-health-token"),
      process.env.HEALTH_OPS_TOKEN,
    );

  if (!lastDeep || Date.now() - lastDeep.at > DEEP_TTL_MS) {
    lastDeep = {
      at: Date.now(),
      checks: await deepChecks({
        fetchFn: fetch,
        supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
        anonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      }),
    };
  }
  if (wantOps && (!lastOps || Date.now() - lastOps.at > OPS_TTL_MS)) {
    lastOps = {
      at: Date.now(),
      ops: opsCheck({
        fetchFn: fetch,
        supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
        serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      }),
    };
  }
  const checks = lastDeep.checks;
  // Si falla cualquier chequeo (Auth, base o el bloque ops) el estado es
  // `degraded` y el código HTTP es 503: el monitor de uptime mira el código,
  // no el JSON, así que un error nunca puede viajar con 200.
  const ops = wantOps && lastOps ? await lastOps.ops : undefined;
  const ok = Object.values(checks).every((c) => c.ok) && (ops ? ops.ok : true);
  return NextResponse.json(
    {
      ...report,
      status: ok ? "ok" : "degraded",
      checks,
      ...(ops ? { ops } : {}),
    },
    { status: ok ? 200 : 503, headers: NO_STORE },
  );
}

// HEAD (OPS-31): algunos monitores usan HEAD en vez de GET. Corre exactamente
// el mismo chequeo y devuelve el mismo código y los mismos headers, sin cuerpo.
export async function HEAD(req: NextRequest) {
  const res = await GET(req);
  return new NextResponse(null, { status: res.status, headers: res.headers });
}
