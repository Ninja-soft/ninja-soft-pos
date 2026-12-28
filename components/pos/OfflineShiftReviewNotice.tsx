"use client";

import Link from "next/link";
import { CloudOff } from "lucide-react";
import { Callout } from "@/components/ui/Callout";
import { offlineShiftReviewText } from "@/lib/pos/offline/shiftReview";

/**
 * PRD-69: aviso de ventas offline del turno que no entraron (o no van a entrar)
 * en el Z: en este dispositivo sin enviar / rechazadas, o en revisión en el
 * servidor. Sólo avisa: no bloquea el cierre ni cambia el Z.
 */
export function OfflineShiftReviewNotice({
  local = 0,
  server = 0,
  context,
  showLink = true,
  className,
}: {
  /** En la cola de este dispositivo (pendientes o retenidas). */
  local?: number;
  /** En la bandeja del servidor con status 'needs_review'. */
  server?: number;
  context: "close" | "z";
  /** La bandeja es de dueño y encargado: al cajero no se le ofrece el link. */
  showLink?: boolean;
  className?: string;
}) {
  const text = offlineShiftReviewText({ local, server, context });
  if (!text) return null;
  return (
    <Callout
      tone="warning"
      icon={CloudOff}
      title={text.title}
      className={className}
      actions={
        showLink ? (
        <Link href="/ventas-offline" className="inline-flex min-h-11 items-center text-sm font-semibold text-foreground underline underline-offset-2">
          Ver ventas offline
        </Link>
        ) : undefined
      }
    >
      <p>{text.body}</p>
    </Callout>
  );
}
