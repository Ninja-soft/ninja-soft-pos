"use client";

import { useState } from "react";
import Link from "next/link";
import type { Route } from "next";
import { Gift, Lock, Star } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button, buttonVariants } from "@/components/ui/Button";
import { SpinnerBlock } from "@/components/ui/Spinner";
import { UpgradeModal } from "@/components/saas/UpgradeModal";
import { RedeemPointsModal } from "@/components/loyalty/RedeemPointsModal";
import { cn } from "@/lib/utils/cn";
import { formatCurrency, formatInt } from "@/lib/utils/format";
import { LEDGER_KIND_LABEL, loyaltyRedeemAmount } from "@/lib/loyalty/points";
import { useFeature } from "@/modules/saas/gating";
import { useMyCapabilities } from "@/modules/permissions/hooks";
import { usePointsBalance, usePointsLedger } from "@/modules/loyalty/hooks";

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" });

// Puntos del cliente en la ficha 360 (PRD-07 · ADR-298): saldo disponible,
// nivel, avance al siguiente, botón "Canjear" (pasa a saldo a favor) y los
// últimos movimientos del libro. Sin la feature: candado y planes.
export function C360Loyalty({ customer }: { customer: { id: string; name: string } }) {
  const feature = useFeature("fidelizacion");
  const [upgrade, setUpgrade] = useState(false);
  const [redeemOpen, setRedeemOpen] = useState(false);
  const balance = usePointsBalance(customer.id, feature === true);
  const ledger = usePointsLedger(customer.id, feature === true);
  const { data: caps } = useMyCapabilities(feature === true);
  // Sin respuesta de capacidades se deja intentar: el servidor exige sales.create.
  const canRedeem = !caps || caps.capabilities.includes("sales.create");

  if (feature === undefined) return null;

  if (feature === false) {
    return (
      <section className="rounded-xl border border-border bg-card p-4" aria-labelledby="c360-points">
        <h2 id="c360-points" className="flex items-center gap-2 text-sm font-semibold">
          <Lock size={15} className="text-muted-foreground" aria-hidden /> Puntos de fidelización
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Cada compra suma puntos que el cliente canjea por saldo a favor. Disponible desde el plan Pro.
        </p>
        <Button variant="secondary" size="sm" className="mt-3" onClick={() => setUpgrade(true)}>
          Ver planes
        </Button>
        {upgrade && (
          <UpgradeModal
            open
            onOpenChange={(o) => !o && setUpgrade(false)}
            featureKey="fidelizacion"
            featureLabel="Fidelización con puntos"
          />
        )}
      </section>
    );
  }

  const b = balance.data;
  const program = b?.program ?? null;
  const next = b?.next_tier ?? null;
  const tierFrom = b?.tier?.min_points ?? 0;
  const progress =
    b && next && next.min_points > tierFrom
      ? Math.min(100, Math.max(0, ((b.tier_points - tierFrom) / (next.min_points - tierFrom)) * 100))
      : 100;

  return (
    <section className="rounded-xl border border-border bg-card p-4" aria-labelledby="c360-points">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="c360-points" className="flex items-center gap-2 text-sm font-semibold">
          <Star size={15} className="text-muted-foreground" aria-hidden /> Puntos de fidelización
        </h2>
        {b?.tier && <Badge tone="gold">Nivel {b.tier.name}</Badge>}
      </div>

      {balance.isLoading ? (
        <SpinnerBlock className="py-6" label="Cargando los puntos" />
      ) : !b ? (
        <p className="mt-2 text-sm text-muted-foreground">No pudimos cargar los puntos.</p>
      ) : !program ? (
        <div className="mt-2 space-y-3 text-sm text-muted-foreground">
          <p>Todavía no configuraste el programa de puntos.</p>
          <Link
            href={"/configuracion?seccion=fidelizacion" as Route}
            className={buttonVariants({ variant: "secondary", size: "sm" })}
          >
            Configurar el programa
          </Link>
        </div>
      ) : (
        <>
          <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="font-price text-3xl font-semibold tabular-nums" data-testid="c360-points-available">
                {formatInt(b.available)}
              </p>
              <p className="text-xs text-muted-foreground">
                puntos disponibles · valen {formatCurrency(loyaltyRedeemAmount(b.available, program.point_value))}
              </p>
            </div>
            {canRedeem && (
              <Button
                size="sm"
                disabled={!program.is_active || b.available < Math.max(1, program.min_redeem_points)}
                title={
                  !program.is_active
                    ? "El programa está pausado"
                    : b.available < program.min_redeem_points
                      ? `Canje mínimo: ${formatInt(program.min_redeem_points)} puntos`
                      : undefined
                }
                onClick={() => setRedeemOpen(true)}
              >
                <Gift size={15} aria-hidden /> Canjear
              </Button>
            )}
          </div>

          {next && (
            <div className="mt-3">
              <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
                <div className="h-full rounded-full bg-[var(--pos-solid)]" style={{ width: `${progress}%` }} />
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                Faltan {formatInt(Math.max(0, next.min_points - b.tier_points))} puntos para {next.name}
              </p>
            </div>
          )}

          <dl className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
            <Stat label="Ganados" value={b.earned - b.reversed} />
            <Stat label="Canjeados" value={b.redeemed} />
            <Stat label="Vencidos" value={b.expired} />
          </dl>

          <h3 className="mt-4 text-xs font-medium uppercase tracking-wide text-muted-foreground">Movimientos</h3>
          {ledger.isLoading ? (
            <SpinnerBlock className="py-4" label="Cargando los movimientos" />
          ) : (ledger.data ?? []).length === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">Acá vas a ver los puntos que gane y canjee.</p>
          ) : (
            <ul className="mt-2 max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {(ledger.data ?? []).map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2 text-sm">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{LEDGER_KIND_LABEL[r.kind]}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {fmtDate(r.created_at)}
                      {r.kind === "redeem" && r.amount != null ? ` · ${formatCurrency(r.amount)} de saldo a favor` : ""}
                      {r.reason && r.kind !== "redeem" ? ` · ${r.reason}` : ""}
                    </p>
                  </div>
                  <span
                    className={cn(
                      "shrink-0 font-price font-semibold tabular-nums",
                      r.points > 0 ? "text-success" : "text-muted-foreground",
                    )}
                  >
                    {r.points > 0 ? "+" : ""}
                    {formatInt(r.points)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {redeemOpen && b && (
        <RedeemPointsModal open={redeemOpen} onOpenChange={setRedeemOpen} customer={customer} balance={b} />
      )}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg bg-muted/40 px-2 py-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-price text-sm font-semibold tabular-nums">{formatInt(value)}</dd>
    </div>
  );
}
