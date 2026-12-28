"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Checkbox } from "@/components/ui/Checkbox";
import { Callout } from "@/components/ui/Callout";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/Toast";

export interface OpsAlertSettings {
  selected: string[];
  staff: Array<{ user_id: string; email: string; name: string; level: string; selected: boolean }>;
  effective: string[];
  fallback: boolean;
}

const LEVEL: Record<string, string> = { super_admin: "Super admin", admin: "Admin", support: "Soporte" };

// Quién recibe las alertas de incidentes (OPS-36 · ADR-230). Sólo staff
// interno; sin elegidos van a los super_admin. Support ve, no cambia.
export function OpsAlertRecipientsCard({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { data, isLoading, error } = useQuery({
    queryKey: ["ops-alert-settings"],
    queryFn: async () => {
      const { data, error } = await createClient().rpc("ops_alert_settings_get" as never);
      if (error) throw error;
      return data as unknown as OpsAlertSettings;
    },
  });
  const [picked, setPicked] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (data) setPicked(data.selected);
  }, [data]);

  const dirty = !!data && [...picked].sort().join() !== [...data.selected].sort().join();

  async function save() {
    setSaving(true);
    const { data: next, error } = await createClient().rpc("ops_alert_settings_save" as never, { p_user_ids: picked } as never);
    setSaving(false);
    if (error) {
      toast({ title: "No se pudo guardar", description: error.message, variant: "error" });
      return;
    }
    qc.setQueryData(["ops-alert-settings"], next as unknown as OpsAlertSettings);
    toast({ title: "Destinatarios guardados", variant: "success" });
  }

  return (
    <Card className="mt-4 p-4 sm:p-5">
      {isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : error || !data ? (
        <Callout tone="danger" title="No se pudieron leer los destinatarios">
          {(error as Error | null)?.message ?? "Sin datos"}
        </Callout>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {data.fallback ? "Sin elegidos: hoy van a los super admin" : "Hoy van a"}{" "}
            <span className="font-medium text-foreground">
              {data.effective.length ? data.effective.join(", ") : "nadie (no hay super admin con email)"}
            </span>
            .
          </p>
          <ul className="mt-3 grid gap-1 sm:grid-cols-2">
            {data.staff.map((s) => {
              const on = picked.includes(s.user_id);
              return (
                <li key={s.user_id}>
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-muted/50">
                    <Checkbox
                      checked={on}
                      disabled={!canEdit}
                      aria-label={s.email}
                      onCheckedChange={(next) =>
                        setPicked((p) => (next ? [...p, s.user_id] : p.filter((x) => x !== s.user_id)))
                      }
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-foreground">{s.name}</span>
                      <span className="block truncate text-xs text-muted-foreground">{s.email}</span>
                    </span>
                    <Badge tone="neutral">{LEVEL[s.level] ?? s.level}</Badge>
                  </label>
                </li>
              );
            })}
          </ul>
          {canEdit ? (
            <div className="mt-3 flex justify-end">
              <Button size="sm" disabled={!dirty} loading={saving} onClick={save}>
                Guardar destinatarios
              </Button>
            </div>
          ) : null}
        </>
      )}
    </Card>
  );
}
