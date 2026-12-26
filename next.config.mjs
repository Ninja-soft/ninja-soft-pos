import { securityHeaders } from "./lib/security/headers.mjs";

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  experimental: {
    typedRoutes: true,
  },
  // Mitigación OPS-56 / ADR-196 (RCE en el optimizador de imágenes de Next 14,
  // GHSA-2xp9-vwfh-vxw4 AVIF y GHSA-2464-fhr4-w9xw SVG) hasta migrar a Next 15:
  // - `/_next/image` sólo acepta los estáticos propios del repo (`public/brand`, `public/images`);
  //   nunca rutas de la app ni archivos subidos que puedan llegar al decodificador.
  // - Sin orígenes remotos, sin SVG y sin salida AVIF (son los defaults: se fijan explícitos
  //   para que nadie los afloje sin pasar por el ADR).
  images: {
    localPatterns: [
      { pathname: "/brand/**", search: "" },
      { pathname: "/images/**", search: "" },
    ],
    remotePatterns: [],
    dangerouslyAllowSVG: false,
    formats: ["image/webp"],
  },
  // SEC-44 / ADR-197: HSTS, nosniff, Referrer-Policy, Permissions-Policy, X-Frame-Options
  // (salvo el catálogo público embebible) y CSP sólo en report-only. Detalle en
  // lib/security/headers.mjs.
  async headers() {
    return securityHeaders({
      supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
      vercelPreview: process.env.VERCEL_ENV === "preview",
    });
  },
};

export default nextConfig;
