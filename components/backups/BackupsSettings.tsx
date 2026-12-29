"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { DatabaseBackup, Download, Lock, ShieldCheck } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/Toast";
import { SettingsCard } from "@/components/settings/Settings";
import { UpgradeModal } from "@/components/saas/UpgradeModal";
import { useFeature } from "@/modules/saas/gating";
import { useRolePermissions } from "@/lib/permissions/useRole";
import { formatBytes } from "@/lib/customers/attachments";
import {
  backupDateLabel,
  backupErrorMessage,
  backupSummary,
  type TenantBackup,
  type TenantBackupList,
} from "@/lib/backups/backups";

// Configuración › Backups (SEC-48 · ADR-247). Lista los últimos 7 backups
// diarios del negocio y los baja con una URL firmada corta. Sólo dueño o
// encargado y con la feature `backup`: la base lo vuelve a validar en
// tenant_backups_list / tenant_backup_authorize_download (la UI no es la
// única barrera) y cada descarga queda en la auditoría.

async function fetchBackups(): Promise<TenantBackupList> {
  const { data, error } = await createClient().rpc("tenant_backups_list" as never);
  if (error) throw new Error(error.message);
  return data as unknown as TenantBackupList;
}

/** Pide la URL firmada a la Edge (que audita) y arranca la descarga. */
async function downloadBackup(id: string): Promise<void> {
  const { data, error } = await createClient().functions.invoke("tenant_backup_download", { body: { backup_id: id } });
  if (error) {
    // Non-2xx: el código estable viene en el cuerpo.
    const ctx = (error as { context?: Response }).context;
    const code = ctx ? ((await ctx.json().catch(() => null)) as { error?: string } | null)?.error : undefined;
    throw new Error(code ?? error.message);
  }
  const url = (data as { url?: string } | null)?.url;
  if (!url) throw new Error("sign_failed");
  // La URL vence en 60 s y trae Content-Disposition: alcanza con navegar.
  window.location.assign(url);
}

export function BackupsSettings() {
  const enabled = useFeature("backup");
  const { role } = useRolePermissions();
  const canManage = role === null || role === "owner" || role === "manager";
  const [upgrade, setUpgrade] = useState(false);

  const q = useQuery({
    queryKey: ["tenant-backups"],
    queryFn: fetchBackups,
    enabled: enabled === true && canManage,
  });

  if (enabled === undefined) return <Skeleton className="h-40 w-full" />;

  // Sin la feature: qué incluye y el CTA de upgrade.
  if (!enabled) {
    return (
      <>
        <Callout
          tone="brand"
          icon={Lock}
          title="Backups diarios de tu negocio"
          actions={
            <Button size="sm" onClick={() => setUpgrade(true)}>
              Ver planes
            </Button>
          }
        >
          Todos los días armamos una copia descargable de tus productos, stock, clientes, proveedores y ventas de los
          últimos 90 días, y guardamos las últimas 7. Está incluido en el plan Enterprise.
        </Callout>
        <UpgradeModal open={upgrade} onOpenChange={setUpgrade} featureKey="backup" featureLabel="Backups" />
      </>
    );
  }

  if (!canManage) {
    return (
      <Callout tone="neutral" icon={ShieldCheck} title="Sólo para el dueño o un encargado">
        Los backups tienen datos de clientes y proveedores: los ve y los baja el dueño o un encargado del negocio.
      </Callout>
    );
  }

  return (
    <div className="space-y-4">
      <Callout tone="info" icon={ShieldCheck}>
        Se genera uno por día, de madrugada. Cada backup es un ZIP con un archivo por tabla (se abre con Excel o
        Google Sheets): productos, stock por sucursal, clientes, proveedores y las ventas de los últimos 90 días con sus
        ítems y pagos. Guardamos los últimos 7 días. Cada descarga queda registrada en la auditoría.
      </Callout>

      <SettingsCard padded>
        {q.isLoading ? (
          <Skeleton className="h-32 w-full" />
        ) : q.error ? (
          <Callout tone="danger" title="No pudimos leer los backups">
            {backupErrorMessage((q.error as Error).message)}
          </Callout>
        ) : (q.data?.backups ?? []).length === 0 ? (
          <EmptyState
            compact
            icon={DatabaseBackup}
            title="Todavía no hay backups"
            description="El primero se genera esta madrugada. Volvé mañana para descargarlo."
          />
        ) : (
          <ul className="divide-y divide-border">
            {(q.data?.backups ?? []).map((b, i) => (
              <BackupRow key={b.id} backup={b} latest={i === 0} />
            ))}
          </ul>
        )}
      </SettingsCard>
    </div>
  );
}

function BackupRow({ backup, latest }: { backup: TenantBackup; latest: boolean }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);

  async function onDownload() {
    setBusy(true);
    try {
      await downloadBackup(backup.id);
    } catch (e) {
      toast({ title: "No se pudo descargar", description: backupErrorMessage((e as Error).message), variant: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 text-sm font-medium capitalize text-foreground">
          {backupDateLabel(backup.backup_date)}
          {latest ? <Badge tone="success">Último</Badge> : null}
          {backup.truncated.length > 0 ? <Badge tone="warning">Parcial</Badge> : null}
        </p>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {backupSummary(backup.row_counts)} · {formatBytes(backup.size_bytes)}
        </p>
      </div>
      <Button
        size="sm"
        variant="secondary"
        className="min-h-11 w-full sm:min-h-0 sm:w-auto"
        loading={busy}
        onClick={onDownload}
        aria-label={`Descargar backup del ${backup.backup_date}`}
      >
        <Download size={16} aria-hidden />
        Descargar
      </Button>
    </li>
  );
}
