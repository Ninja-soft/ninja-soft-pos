"use client";

import { useEffect, useState } from "react";
import { Lock, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { Input } from "@/components/ui/Input";
import { Segmented } from "@/components/ui/Segmented";
import { SpinnerBlock } from "@/components/ui/Spinner";
import { Switch } from "@/components/ui/Switch";
import { useToast } from "@/components/ui/Toast";
import { SettingRow, SettingsCard, SettingsNotice } from "@/components/settings/Settings";
import { UpgradeModal } from "@/components/saas/UpgradeModal";
import { formatCurrency, formatInt } from "@/lib/utils/format";
import {
  DEFAULT_PROGRAM,
  loyaltyErrorMessage,
  loyaltyPointsFor,
  loyaltyProgramErrors,
  loyaltyRedeemAmount,
  type LoyaltyProgramDraft,
  type LoyaltyRounding,
} from "@/lib/loyalty/points";
import { useFeature } from "@/modules/saas/gating";
import { useMyCapabilities } from "@/modules/permissions/hooks";
import { useLoyaltyProgram, useSaveLoyaltyProgram } from "@/modules/loyalty/hooks";

const ROUNDING: { value: LoyaltyRounding; label: string }[] = [
  { value: "floor", label: "Hacia abajo" },
  { value: "round", label: "Al más cercano" },
  { value: "ceil", label: "Hacia arriba" },
];

const num = (v: string) => (v.trim() === "" ? NaN : Number(v.replace(",", ".")));

// Configuración → Fidelización (PRD-07 · ADR-298): cuántos puntos suma cada
// compra, cuánto vale un punto al canjearlo por saldo a favor, el canje mínimo,
// el vencimiento y los niveles. Guarda con loyalty_program_save (config.edit,
// feature `fidelizacion`, auditado). Sin la feature: candado y planes.
export function LoyaltyProgramCard() {
  const feature = useFeature("fidelizacion");
  const { toast } = useToast();
  const [upgrade, setUpgrade] = useState(false);
  const program = useLoyaltyProgram(feature === true);
  const save = useSaveLoyaltyProgram();
  const { data: caps } = useMyCapabilities(feature === true);
  const canEdit = !caps || caps.capabilities.includes("config.edit");
  const [d, setD] = useState<LoyaltyProgramDraft>(DEFAULT_PROGRAM);
  // Campos numéricos como texto: se puede borrar y tipear sin que salte a 0.
  const [txt, setTxt] = useState({ amount: "100", step: "1", value: "1", min: "1", days: "365" });

  useEffect(() => {
    const p = program.data;
    if (!p) return;
    setD({
      is_active: p.is_active,
      amount_per_point: p.amount_per_point,
      points_per_step: p.points_per_step,
      rounding: p.rounding,
      expiry_days: p.expiry_days,
      point_value: p.point_value,
      min_redeem_points: p.min_redeem_points,
      tiers: p.tiers,
    });
    setTxt({
      amount: String(p.amount_per_point),
      step: String(p.points_per_step),
      value: String(p.point_value),
      min: String(p.min_redeem_points),
      days: String(p.expiry_days ?? 365),
    });
  }, [program.data]);

  if (feature === false) {
    return (
      <SettingsCard padded>
        <div className="flex flex-col items-start gap-3">
          <span className="grid h-10 w-10 place-items-center rounded-lg bg-muted text-muted-foreground">
            <Lock size={18} aria-hidden />
          </span>
          <div>
            <p className="font-semibold">La fidelización con puntos es del plan Pro</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Cada compra con cliente suma puntos y el cliente los canjea por saldo a favor en el POS.
            </p>
          </div>
          <Button onClick={() => setUpgrade(true)}>Ver planes</Button>
        </div>
        {upgrade && (
          <UpgradeModal
            open
            onOpenChange={(o) => !o && setUpgrade(false)}
            featureKey="fidelizacion"
            featureLabel="Fidelización con puntos"
          />
        )}
      </SettingsCard>
    );
  }

  if (feature === undefined || program.isLoading) {
    return <SpinnerBlock className="py-12" label="Cargando el programa de puntos" />;
  }

  const draft: LoyaltyProgramDraft = {
    ...d,
    amount_per_point: num(txt.amount),
    points_per_step: num(txt.step),
    point_value: num(txt.value),
    min_redeem_points: num(txt.min),
    expiry_days: d.expiry_days === null ? null : num(txt.days),
  };
  const errors = loyaltyProgramErrors(draft);
  const valid = Object.keys(errors).length === 0;
  const example = valid ? loyaltyPointsFor(10_000, { amountPerPoint: draft.amount_per_point, pointsPerStep: draft.points_per_step, rounding: draft.rounding }) : 0;

  async function submit() {
    if (!valid) return;
    try {
      await save.mutateAsync(draft);
      toast({ title: "Programa de puntos guardado.", variant: "success" });
    } catch (e) {
      toast({ title: loyaltyErrorMessage(e, "No se pudo guardar el programa."), variant: "error" });
    }
  }

  const setTier = (i: number, patch: Partial<{ name: string; min_points: number }>) =>
    setD((x) => ({ ...x, tiers: x.tiers.map((t, j) => (j === i ? { ...t, ...patch } : t)) }));

  return (
    <div className="space-y-4">
      {!canEdit && (
        <Callout tone="neutral" icon={Lock}>
          Sólo el dueño cambia el programa. Podés ver cómo está configurado.
        </Callout>
      )}
      {!program.data && (
        <Callout tone="info" title="Programa sin configurar">
          Elegí cuántos puntos suma cada compra y cuánto vale un punto. Al guardar, las ventas con cliente empiezan a sumar.
        </Callout>
      )}

      <SettingsCard title="Programa">
        <SettingRow label="Programa activo" description="Pausado, las ventas no suman puntos y no se canjea. Los puntos ganados se conservan.">
          <Switch
            checked={d.is_active}
            onCheckedChange={(v) => setD((x) => ({ ...x, is_active: v }))}
            disabled={!canEdit}
            label="Programa activo"
          />
        </SettingRow>
        <SettingRow
          label="Cuánto suma cada compra"
          description={valid ? `Una compra de ${formatCurrency(10_000)} suma ${formatInt(example)} puntos.` : "Sobre lo cobrado, sin contar lo pagado con saldo a favor."}
        >
          <div className="grid grid-cols-2 gap-3">
            <Input
              label="Cada ($)"
              inputMode="decimal"
              value={txt.amount}
              onChange={(e) => setTxt((t) => ({ ...t, amount: e.target.value }))}
              error={errors.amount_per_point}
              disabled={!canEdit}
            />
            <Input
              label="Suma (puntos)"
              inputMode="numeric"
              value={txt.step}
              onChange={(e) => setTxt((t) => ({ ...t, step: e.target.value }))}
              error={errors.points_per_step}
              disabled={!canEdit}
            />
          </div>
        </SettingRow>
        <SettingRow label="Redondeo" description="Qué pasa con los pesos que no llegan a un tramo completo.">
          <Segmented
            aria-label="Redondeo"
            value={d.rounding}
            options={ROUNDING}
            onChange={(v) => canEdit && setD((x) => ({ ...x, rounding: v }))}
            size="sm"
          />
        </SettingRow>
      </SettingsCard>

      <SettingsCard title="Canje a saldo a favor">
        <SettingRow
          label="Valor del punto"
          description={
            valid
              ? `${formatInt(100)} puntos = ${formatCurrency(loyaltyRedeemAmount(100, draft.point_value))} de saldo a favor.`
              : "Pesos de saldo a favor por cada punto canjeado."
          }
        >
          <Input
            label="Pesos por punto"
            inputMode="decimal"
            value={txt.value}
            onChange={(e) => setTxt((t) => ({ ...t, value: e.target.value }))}
            error={errors.point_value}
            disabled={!canEdit}
          />
        </SettingRow>
        <SettingRow label="Canje mínimo" description="Menos puntos que esto no se pueden canjear.">
          <Input
            label="Puntos"
            inputMode="numeric"
            value={txt.min}
            onChange={(e) => setTxt((t) => ({ ...t, min: e.target.value }))}
            error={errors.min_redeem_points}
            disabled={!canEdit}
          />
        </SettingRow>
        <SettingRow label="Vencimiento" description="Los puntos vencen a los días de ganarlos. Se descuentan primero los más viejos.">
          <div className="space-y-3">
            <Switch
              checked={d.expiry_days !== null}
              onCheckedChange={(v) => setD((x) => ({ ...x, expiry_days: v ? num(txt.days) || 365 : null }))}
              disabled={!canEdit}
              label="Los puntos vencen"
            />
            {d.expiry_days !== null && (
              <Input
                label="Días"
                inputMode="numeric"
                value={txt.days}
                onChange={(e) => setTxt((t) => ({ ...t, days: e.target.value }))}
                error={errors.expiry_days}
                disabled={!canEdit}
              />
            )}
          </div>
        </SettingRow>
      </SettingsCard>

      <SettingsCard
        title="Niveles"
        description="Por puntos ganados (canjear no baja de nivel). Se ven en la ficha del cliente y en el POS."
        actions={
          canEdit && d.tiers.length < 10 ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                setD((x) => ({
                  ...x,
                  tiers: [...x.tiers, { name: "", min_points: (x.tiers.at(-1)?.min_points ?? -500) + 500 }],
                }))
              }
            >
              <Plus size={15} aria-hidden /> Agregar nivel
            </Button>
          ) : undefined
        }
      >
        {d.tiers.length === 0 ? (
          <SettingsNotice>
            <p className="text-sm text-muted-foreground">Sin niveles. Por ejemplo: Bronce desde 0, Plata desde 500, Oro desde 2.000.</p>
          </SettingsNotice>
        ) : (
          <SettingsNotice className="space-y-3">
            {d.tiers.map((t, i) => (
              <div key={i} className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <Input
                    label={i === 0 ? "Nombre" : undefined}
                    aria-label={`Nombre del nivel ${i + 1}`}
                    value={t.name}
                    maxLength={40}
                    onChange={(e) => setTier(i, { name: e.target.value })}
                    disabled={!canEdit}
                  />
                </div>
                <div className="w-28 shrink-0 sm:w-36">
                  <Input
                    label={i === 0 ? "Desde (puntos)" : undefined}
                    aria-label={`Puntos del nivel ${i + 1}`}
                    inputMode="numeric"
                    value={Number.isFinite(t.min_points) ? String(t.min_points) : ""}
                    onChange={(e) => setTier(i, { min_points: num(e.target.value) })}
                    disabled={!canEdit}
                  />
                </div>
                {canEdit && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Quitar el nivel ${i + 1}`}
                    onClick={() => setD((x) => ({ ...x, tiers: x.tiers.filter((_, j) => j !== i) }))}
                  >
                    <Trash2 size={15} aria-hidden />
                  </Button>
                )}
              </div>
            ))}
            {errors.tiers && <p className="text-sm text-danger">{errors.tiers}</p>}
          </SettingsNotice>
        )}
      </SettingsCard>

      {canEdit && (
        <div className="flex justify-end">
          <Button loading={save.isPending} disabled={!valid} onClick={submit}>
            Guardar
          </Button>
        </div>
      )}
    </div>
  );
}
