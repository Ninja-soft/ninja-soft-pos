"use client";

// Cobro contra entrega de la hoja en el panel (PLT-60 · H171): total, cobrado
// y pendiente, lo cobrado por medio y la rendición. Rendir la hoja (cerrada)
// arma un recibo de cuenta corriente por cliente y pasa el efectivo a la
// cuenta de Tesorería elegida o a la "A rendir" del chofer; sin Tesorería en
// el plan, el efectivo entra a la caja abierta de quien rinde.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Banknote } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import { createClient } from "@/lib/supabase/client";
import {
  COLLECT_METHODS,
  COLLECT_METHOD_LABEL,
  moneyLabel,
  normalizeRouteCollections,
} from "@/lib/logistics/collections";
import { logisticsErrorMessage, type RouteStatus } from "@/lib/logistics/logic";

interface Destination {
  id: string;
  name: string;
  kind: string;
}

export function RouteCollectionsCard({
  routeId,
  routeNumber,
  status,
}: {
  routeId: string;
  routeNumber: number;
  status: RouteStatus;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [account, setAccount] = useState<string>("");

  const q = useQuery({
    queryKey: ["logistics", "route-collections", routeId],
    queryFn: async () => {
      const { data, error } = await createClient().rpc(
        "route_collections" as never,
        { p_route: routeId } as never,
      );
      if (error) throw error;
      return normalizeRouteCollections(data);
    },
  });
  const c = q.data;
  const canSettle = status === "cerrada" && Boolean(c) && !c?.settled_at;

  const dest = useQuery({
    queryKey: ["logistics", "settle-destinations"],
    enabled: canSettle,
    queryFn: async () => {
      const { data, error } = await createClient().rpc(
        "treasury_drop_destinations" as never,
      );
      if (error) throw error;
      return ((data ?? []) as unknown as Destination[]).filter(
        (d) => d.kind === "cash" || d.kind === "bank",
      );
    },
  });

  const settle = useMutation({
    mutationFn: async () => {
      const { data, error } = await createClient().rpc(
        "route_settle" as never,
        { p_route: routeId, p_account: account || null } as never,
      );
      if (error) throw error;
      return data as { settlement?: { total?: number } };
    },
    onSuccess: async (data) => {
      await qc.invalidateQueries({ queryKey: ["logistics"] });
      toast({
        title: `Hoja N° ${routeNumber} rendida`,
        description: moneyLabel(Number(data?.settlement?.total ?? 0)),
        variant: "success",
      });
      setConfirming(false);
    },
    onError: (e) =>
      toast({
        title: "No se pudo rendir la hoja",
        description: logisticsErrorMessage(e),
        variant: "error",
      }),
  });

  if (!c || (c.total <= 0 && c.collected <= 0)) return null;
  const s = c.settlement;
  return (
    <section
      className="space-y-3 rounded-lg bg-card p-4 ring-1 ring-border"
      aria-label="Cobro contra entrega"
    >
      <h3 className="flex items-center gap-2 font-semibold">
        <Banknote size={17} aria-hidden /> Cobro contra entrega
      </h3>
      <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
        <span>
          <span className="block text-xs text-muted-foreground">A cobrar</span>
          <span className="font-semibold tabular-nums">
            {moneyLabel(c.total)}
          </span>
        </span>
        <span>
          <span className="block text-xs text-muted-foreground">Cobrado</span>
          <span className="font-semibold tabular-nums text-success">
            {moneyLabel(c.collected)}
          </span>
        </span>
        <span>
          <span className="block text-xs text-muted-foreground">Pendiente</span>
          <span className="font-semibold tabular-nums text-warning">
            {moneyLabel(c.pending)}
          </span>
        </span>
        <span>
          <span className="block text-xs text-muted-foreground">A rendir</span>
          <span className="font-semibold tabular-nums">
            {moneyLabel(c.to_settle)}
          </span>
        </span>
      </div>
      {COLLECT_METHODS.some((m) => c.by_method[m]) && (
        <p className="text-xs text-muted-foreground">
          {COLLECT_METHODS.filter((m) => c.by_method[m])
            .map(
              (m) =>
                `${COLLECT_METHOD_LABEL[m]} ${moneyLabel(c.by_method[m] ?? 0)}`,
            )
            .join(" · ")}
        </p>
      )}
      {c.settled_at && s ? (
        <p className="rounded-lg bg-success/10 p-3 text-sm">
          Rendida:{" "}
          {s.receipts.length === 1
            ? "1 recibo"
            : `${s.receipts.length} recibos`}{" "}
          por {moneyLabel(s.total)}
          {s.cash > 0
            ? s.cash_to === "tesoreria"
              ? ` · efectivo a ${s.treasury_account_name ?? "Tesorería"}`
              : " · efectivo a la caja del turno"
            : ""}
          .
        </p>
      ) : canSettle ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          {(dest.data?.length ?? 0) > 0 && (
            <label className="flex-1 text-sm">
              <span className="mb-1 block text-xs text-muted-foreground">
                Efectivo a
              </span>
              <select
                className="h-10 w-full rounded-md bg-muted/50 px-3 text-sm ring-1 ring-border"
                value={account}
                onChange={(e) => setAccount(e.target.value)}
              >
                <option value="">Cuenta “A rendir” del chofer</option>
                {dest.data!.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Button onClick={() => setConfirming(true)}>Rendir la hoja</Button>
        </div>
      ) : status !== "cerrada" ? (
        <p className="text-xs text-muted-foreground">
          Se rinde cuando el repartidor cierra la hoja.
        </p>
      ) : null}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Rendir la hoja N° ${routeNumber}`}
        description={`Se emite un recibo de cuenta corriente por cliente por ${moneyLabel(c.to_settle)} y baja su deuda.`}
        confirmLabel="Rendir"
        loading={settle.isPending}
        onConfirm={() => settle.mutate()}
      />
    </section>
  );
}
RouteCollectionsCard.displayName = "RouteCollectionsCard";
