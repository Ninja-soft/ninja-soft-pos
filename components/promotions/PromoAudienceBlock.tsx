"use client";

import type { ReactNode } from "react";
import { Input } from "@/components/ui/Input";
import { CHOICE_ON } from "@/components/ui/ChoiceCard";
import { LockedFeatureHint } from "@/components/saas/LockedFeatureHint";
import { cn } from "@/lib/utils/cn";
import type { Promotion } from "@/lib/promotions/engine";
import { FREQUENT_DEFAULT_DAYS, FREQUENT_DEFAULT_MIN } from "@/lib/promotions/engine";
import { AUDIENCE_OPTIONS, audienceOf, audiencePatch, type PromoAudience } from "@/lib/promotions/describe";

// Bloque "Para quién" del asistente de promociones (PRD-05, ADR-289; motor y
// gating en ADR-286). Sin la feature `promociones_segmentos` se ve
// deshabilitado con "Desactivado, debés hacer upgrade al plan X" y un click
// abre el upgrade. Es sólo UI: el trigger `promotions_segments_gate` rechaza
// guardar segmentos sin la feature y el motor descarta esas promos.

export interface AudienceGroup {
  id: string;
  name: string;
}

export interface PromoAudienceBlockProps {
  d: Promotion;
  set: (p: Partial<Promotion>) => void;
  groups: AudienceGroup[];
  /** El plan no incluye `promociones_segmentos`. */
  locked: boolean;
  /** Primer plan que la incluye (texto del bloqueo). */
  planName: string;
  onUpgrade: () => void;
}

function Pill({
  on,
  onClick,
  disabled,
  role,
  children,
}: {
  on: boolean;
  onClick: () => void;
  disabled?: boolean;
  role?: "radio";
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-pressed={role ? undefined : on}
      aria-checked={role ? on : undefined}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "h-9 rounded-md border px-3 text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        on ? CHOICE_ON : "border-border bg-card text-foreground hover:bg-muted",
      )}
    >
      {children}
    </button>
  );
}

const intOrNull = (v: string) => {
  const n = Math.trunc(Number(v));
  return v.trim() === "" || !Number.isFinite(n) ? null : n;
};

export function PromoAudienceBlock({ d, set, groups, locked, planName, onUpgrade }: PromoAudienceBlockProps) {
  const audience: PromoAudience = audienceOf(d);
  const ids = (d.customer_group_ids ?? []).filter(Boolean);
  const how = AUDIENCE_OPTIONS.find((o) => o.value === audience)?.how;

  const toggleGroup = (id: string) => {
    const next = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
    set(audiencePatch("groups", next));
  };

  const body = (
    <div className={cn("space-y-3", locked && "pointer-events-none")}>
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Para quién">
        {AUDIENCE_OPTIONS.map((o) => (
          <Pill
            key={o.value}
            role="radio"
            on={audience === o.value}
            disabled={locked}
            onClick={() => {
              if (o.value === audience) return;
              // "Grupos" arranca vacío: hay que elegir al menos uno para guardar.
              set(audiencePatch(o.value));
            }}
          >
            {o.label}
          </Pill>
        ))}
      </div>
      {how && <p className="text-[11px] text-muted-foreground">{how}</p>}
      {audience === "mixed" && (
        <p className="text-[11px] text-muted-foreground">
          Esta promo combina grupos y segmentos. Queda como está mientras no elijas otra opción.
        </p>
      )}

      {audience === "groups" &&
        (groups.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Todavía no hay grupos de clientes. Crealos en Clientes (por ejemplo VIP o Mayoristas).
          </p>
        ) : (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Grupos de clientes">
            {groups.map((g) => (
              <Pill key={g.id} on={ids.includes(g.id)} disabled={locked} onClick={() => toggleGroup(g.id)}>
                {g.name}
              </Pill>
            ))}
          </div>
        ))}

      {audience === "frequent" && (
        <div className="grid grid-cols-2 gap-3">
          <Input
            label="Compras mínimas"
            type="number"
            inputMode="numeric"
            min="1"
            max="1000"
            disabled={locked}
            value={d.frequent_min_purchases ?? ""}
            placeholder={String(FREQUENT_DEFAULT_MIN)}
            onChange={(e) => set({ frequent_min_purchases: intOrNull(e.target.value) })}
            hint={`Default ${FREQUENT_DEFAULT_MIN}`}
          />
          <Input
            label="En los últimos (días)"
            type="number"
            inputMode="numeric"
            min="1"
            max="3650"
            disabled={locked}
            value={d.frequent_days ?? ""}
            placeholder={String(FREQUENT_DEFAULT_DAYS)}
            onChange={(e) => set({ frequent_days: intOrNull(e.target.value) })}
            hint={`Default ${FREQUENT_DEFAULT_DAYS}. La venta en curso no cuenta.`}
          />
        </div>
      )}

      {audience !== "all" && (
        <p className="text-[11px] text-muted-foreground">Sin cliente elegido en la venta, la promo no se aplica.</p>
      )}
    </div>
  );

  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">Para quién</p>
      <LockedFeatureHint locked={locked} planName={planName} onUpgrade={onUpgrade} className="p-1">
        {body}
      </LockedFeatureHint>
      {locked && audience !== "all" && (
        <p className="text-[11px] text-warning">
          Esta promo tiene segmento de cliente y no se aplica con tu plan actual.
        </p>
      )}
    </div>
  );
}

/** Problema del bloque "Para quién" (null = se puede guardar). */
export function audienceProblem(d: Promotion): string | null {
  const a = audienceOf(d);
  if (a === "groups" && (d.customer_group_ids ?? []).filter(Boolean).length === 0)
    return "Elegí al menos un grupo de clientes en \"Para quién\"";
  if (a === "frequent") {
    const n = d.frequent_min_purchases;
    const days = d.frequent_days;
    // Vacío = el default del motor (3 en 90, ADR-286).
    if (n != null && (n < 1 || n > 1000)) return "Las compras mínimas van de 1 a 1000";
    if (days != null && (days < 1 || days > 3650)) return "Los días van de 1 a 3650";
  }
  return null;
}
