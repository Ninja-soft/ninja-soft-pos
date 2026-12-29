"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { sendSummary, zeroWarning } from "@/lib/mercadolibre/gestor";
import { useRolePermissions } from "@/lib/permissions/useRole";
import { useMlMutations, useMlWritesPreview } from "@/modules/mercadolibre/hooks";

// PLT-55: una cuenta nueva arranca en sólo lectura. El dueño revisa los
// vínculos y habilita la escritura; antes de confirmar ve cuántas
// publicaciones quedarían con 0 en Mercado Libre. La base revalida el rol
// (ml_account_set_writes, sólo dueño) y lo deja auditado.

export function MlWritesEnable({ accountId }: { accountId: string }) {
  const { role } = useRolePermissions();
  const isOwner = role === "owner";
  const [confirming, setConfirming] = useState(false);
  const { data: preview, isError, error, refetch } = useMlWritesPreview(accountId, confirming);
  const { setWrites } = useMlMutations();

  if (role === null) return null;
  if (!isOwner) {
    return <p className="mt-1 text-xs text-muted-foreground">Sólo el dueño del negocio puede habilitar la escritura.</p>;
  }

  if (!confirming) {
    return (
      <div className="mt-1 flex flex-wrap gap-2">
        <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => setConfirming(true)}>
          Habilitar escritura
        </Button>
      </div>
    );
  }

  return (
    <div className="mt-2 space-y-2 rounded-md bg-card p-2" role="group" aria-label="Confirmar la escritura en Mercado Libre">
      {isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-destructive" role="alert">
            No se pudo calcular qué se va a mandar: {error instanceof Error ? error.message : "error"}
          </p>
          <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => void refetch()}>
            Reintentar
          </Button>
        </div>
      ) : !preview ? (
        <p className="text-xs text-muted-foreground">Calculando qué se va a mandar…</p>
      ) : (
        <>
          <p className="text-xs">{sendSummary(preview.linked, preview.stock_sync, preview.price_sync)}</p>
          {preview.stock_sync && (
            <p className={preview.zero > 0 ? "text-xs font-medium text-warning" : "text-xs text-muted-foreground"}>
              {zeroWarning(preview.zero)}
            </p>
          )}
          {preview.unlinked > 0 && (
            <p className="text-xs text-muted-foreground">
              {preview.unlinked} sin vincular: no se tocan.
            </p>
          )}
        </>
      )}
      {setWrites.error && (
        <p className="text-xs text-destructive" role="alert">
          No se pudo habilitar: {setWrites.error instanceof Error ? setWrites.error.message : "error"}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          className="h-7 px-2"
          disabled={!preview || setWrites.isPending}
          onClick={() => setWrites.mutate({ accountId, enabled: true })}
        >
          {preview && preview.stock_sync && preview.zero > 0 ? `Habilitar igual (${preview.zero} con 0)` : "Habilitar escritura"}
        </Button>
        <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => setConfirming(false)}>
          Cancelar
        </Button>
      </div>
    </div>
  );
}
