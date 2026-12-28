// Límite por IP de la página pública del botón de arrepentimiento (FIS-055 ·
// ADR-237), mismo patrón que el catálogo (SEC-34b · ADR-215): en memoria de
// cada instancia de Edge, antes de renderizar. La RPC
// public_withdrawal_request tiene además su propio rate limit en SQL (por IP
// cf-connecting-ip, por email y global), que es la barrera real.

import { NextResponse } from "next/server";
import { clientIp, IpRateLimiter, rateHeaders } from "@/lib/api/ipRateLimit";
import { tooManyRequestsHtml } from "@/lib/catalog/edgeLimit";
import { WITHDRAWAL_PATH } from "@/lib/legal/arrepentimiento";

export const WITHDRAWAL_PAGE_IP_LIMIT_PER_MIN = 60;

export function isWithdrawalPath(pathname: string): boolean {
  return pathname === WITHDRAWAL_PATH || pathname === `${WITHDRAWAL_PATH}/`;
}

const limiter = new IpRateLimiter(WITHDRAWAL_PAGE_IP_LIMIT_PER_MIN);

export function limitWithdrawalPage(
  pathname: string,
  headers: { get(name: string): string | null },
  nowMs: number = Date.now(),
  l: IpRateLimiter = limiter,
): NextResponse | null {
  if (!isWithdrawalPath(pathname)) return null;
  const d = l.hit(clientIp(headers), nowMs);
  if (d.allowed) return null;
  return new NextResponse(tooManyRequestsHtml(d.retryAfter ?? d.reset), {
    status: 429,
    headers: {
      ...rateHeaders(d),
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
