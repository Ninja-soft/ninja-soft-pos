import { NextResponse, type NextRequest } from "next/server";
import { updateSession } from "@/lib/supabase/middleware";
import { legacyHostRedirect } from "@/lib/site";
import { webhookTarget } from "@/lib/hooks";
import { isPublicApiPath } from "@/lib/api-publica/paths";
import { isPublicCatalogPath, limitPublicCatalog } from "@/lib/catalog/edgeLimit";
import { limitWithdrawalPage } from "@/lib/legal/edgeLimit";

const OPEN_ROUTES = new Set(["/api/health", "/api/client-error"]);

function isPrefetch(request: NextRequest): boolean {
  return request.headers.has("next-router-prefetch") || request.headers.get("purpose") === "prefetch";
}

export async function middleware(request: NextRequest) {
  // Webhooks con dominio propio → proxy a la Edge Function (sin sesión).
  const hook = webhookTarget(
    request.headers.get("host"),
    request.nextUrl.pathname,
    request.nextUrl.search,
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
  );
  if (hook === "not_found") return new NextResponse("Not found", { status: 404 });
  if (hook) return NextResponse.rewrite(hook);

  // Alias de producción de Vercel → dominio canónico (los previews no).
  const target = legacyHostRedirect(
    request.headers.get("host"),
    request.nextUrl.pathname + request.nextUrl.search,
  );
  if (target) return NextResponse.redirect(target, 308);
  // Catálogo público y ficha de producto (ADR-215): tope por IP antes de
  // renderizar, porque public_catalog / public_product_sheet no lo tienen en SQL.
  const limited = limitPublicCatalog(request.nextUrl.pathname, request.headers);
  if (limited) return limited;
  // Botón de arrepentimiento público (FIS-055): tope por IP de la página; la
  // RPC tiene además su rate limit en SQL.
  const withdrawalLimited = limitWithdrawalPage(request.nextUrl.pathname, request.headers);
  if (withdrawalLimited) return withdrawalLimited;
  // Los prefetch de /c y /p entran sólo para contar en el tope (si no, con la
  // cabecera de prefetch se esquivaba el límite); no necesitan sesión.
  if (isPrefetch(request) && isPublicCatalogPath(request.nextUrl.pathname)) return NextResponse.next();
  // API pública (ADR-094): sin sesión ni cookies; la credencial es el token.
  if (isPublicApiPath(request.nextUrl.pathname)) return NextResponse.next();
  // Healthcheck y reporte de errores del front (ADR-098): públicos, sin sesión.
  // Sin esto un monitor sin cookies recibía el redirect a /login.
  if (OPEN_ROUTES.has(request.nextUrl.pathname)) return NextResponse.next();
  return updateSession(request);
}

export const config = {
  // Excluye estáticos, imágenes, fuentes y favicon, y los prefetch del router
  // (<Link> prefetchea cada ítem del menú al entrar en pantalla: sin esto cada
  // uno costaba un getUser contra Supabase Auth). La navegación real sí pasa
  // por acá, y el layout del panel vuelve a validar la sesión igual.
  // /sw.js (service worker del POS, H65) tampoco: es estático y sin sesión, y
  // el navegador lo revisa en cada navegación.
  matcher: [
    // En el alias de producción pasa TODO (estáticos, /api, prefetch incluidos)
    // para redirigirlo al dominio canónico.
    {
      source: "/:path*",
      has: [{ type: "host", value: "ninja-soft-pos.vercel.app" }],
    },
    // Host de webhooks: pasa todo (POST de proveedores sin headers de browser).
    {
      source: "/:path*",
      has: [{ type: "host", value: "hooks.soft.ninja" }],
    },
    // Catálogo público y ficha (ADR-215): pasan también los prefetch, para
    // que la cabecera de prefetch no esquive el tope por IP.
    "/c/:path+",
    "/p/:path+",
    {
      source:
        "/((?!_next/static|_next/image|favicon.ico|sw\\.js$|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|otf|txt|xml|webmanifest)$).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
