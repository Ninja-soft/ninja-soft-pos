"use client";

import { useState } from "react";
import { BadgeCheck, Lock, Package, Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { Switch } from "@/components/ui/Switch";
import { useToast } from "@/components/ui/Toast";
import { formatCurrency } from "@/lib/utils/format";
import { useProducts } from "@/modules/products/hooks";
import {
  useServicePacks,
  useServicePackMutations,
} from "@/modules/packs/hooks";
import type { MembershipPeriod, ServicePack } from "@/modules/packs/api";
import { describePack, isMembershipPack, membershipErrorMessage, packShapeFromForm } from "@/modules/packs/membership";
import { useFeatureGate } from "@/components/saas/GatedAction";
import { cn } from "@/lib/utils/cn";
import { SpinnerBlock } from "@/components/ui/Spinner";
import { EmptyState } from "@/components/ui/EmptyState";

function PackModal({
  open,
  onOpenChange,
  pack,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  pack: ServicePack | null;
}) {
  const { toast } = useToast();
  const { create, update } = useServicePackMutations();
  // Productos del tenant para elegir el servicio que el pack cubre (opcional).
  const { data: products } = useProducts("");
  const [name, setName] = useState("");
  const [productId, setProductId] = useState<string>("");
  const [sessions, setSessions] = useState("");
  const [price, setPrice] = useState("");
  const [validityDays, setValidityDays] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [notes, setNotes] = useState("");
  // PRD-30: tipo de paquete. Membresía = pack con período (ADR-339); gateada
  // por la feature membresias (el trigger service_packs_membership_gate es la
  // barrera real; acá se ve con candado y abre el upsell).
  const [kind, setKind] = useState<"pack" | "membership">("pack");
  const [period, setPeriod] = useState<MembershipPeriod>("month");
  const [sessionsPerPeriod, setSessionsPerPeriod] = useState("");
  const [renewable, setRenewable] = useState(true);
  const membershipGate = useFeatureGate("membresias", "Membresías");
  const isMembership = kind === "membership";

  function sync() {
    setName(pack?.name ?? "");
    setProductId(pack?.product_id ?? "");
    setSessions(pack?.sessions != null ? String(pack.sessions) : "");
    setPrice(pack?.price != null ? String(pack.price) : "");
    setValidityDays(pack?.validity_days != null ? String(pack.validity_days) : "");
    setIsActive(pack?.is_active ?? true);
    setNotes(pack?.notes ?? "");
    const mem = pack ? isMembershipPack(pack) : false;
    setKind(mem ? "membership" : "pack");
    setPeriod(pack?.period ?? "month");
    setSessionsPerPeriod(pack?.sessions_per_period != null ? String(pack.sessions_per_period) : "");
    setRenewable(pack?.renewable ?? true);
  }

  function pickKind(k: "pack" | "membership") {
    if (k === "membership") membershipGate.run(() => setKind("membership"));
    else setKind("pack");
  }

  async function save() {
    if (!name.trim()) {
      toast({ title: "Poné un nombre", variant: "error" });
      return;
    }
    const shape = packShapeFromForm({ kind, sessions, validityDays, period, sessionsPerPeriod, renewable });
    if (!shape.ok) {
      toast({ title: shape.error, variant: "error" });
      return;
    }
    const p = Number(price);
    if (!Number.isFinite(p) || p < 0) {
      toast({ title: "Precio inválido", variant: "error" });
      return;
    }
    const payload = {
      name: name.trim(),
      product_id: productId || null,
      ...shape.value,
      price: p,
      is_active: isActive,
      notes: notes.trim() || null,
    };
    try {
      if (pack) {
        await update.mutateAsync({ id: pack.id, patch: payload });
        toast({ title: "Paquete actualizado", variant: "success" });
      } else {
        await create.mutateAsync(payload);
        toast({ title: "Paquete creado", variant: "success" });
      }
      onOpenChange(false);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String((e as { message?: string } | null)?.message ?? "");
      toast({
        title: "No se pudo guardar",
        description: membershipErrorMessage(msg) ?? (msg || undefined),
        variant: "error",
      });
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={(o) => {
        if (o) sync();
        onOpenChange(o);
      }}
      title={pack ? "Editar paquete" : "Nuevo paquete"}
      description={
        isMembership
          ? "Una membresía se paga por período (mes o semana); cada venta suma un período y cada visita consume una sesión."
          : "Un pack acredita sesiones al cliente al comprarlo; cada visita consume una."
      }
    >
      <div className="space-y-4">
        {/* Tipo (PRD-30). Al editar no se cambia: los clientes ya tienen saldo de ese tipo. */}
        <div role="radiogroup" aria-label="Tipo de paquete" className="grid grid-cols-2 gap-2">
          {(
            [
              { k: "pack", label: "Pack de sesiones", Icon: Package },
              { k: "membership", label: "Membresía", Icon: BadgeCheck },
            ] as const
          ).map(({ k, label, Icon }) => {
            const selected = kind === k;
            const locked = k === "membership" && membershipGate.locked && !selected;
            return (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={Boolean(pack) && !selected}
                onClick={() => pickKind(k)}
                title={locked ? "Membresías: función no incluida en tu plan" : undefined}
                className={cn(
                  "flex h-11 items-center justify-center gap-2 rounded-lg border text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                  selected
                    ? "border-ninja-flameSoft bg-ninja-flameSoft/10 text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted",
                  locked && "opacity-60",
                )}
              >
                {locked ? <Lock size={14} aria-hidden /> : <Icon size={15} aria-hidden />}
                {label}
              </button>
            );
          })}
        </div>
        {pack && (
          <p className="-mt-2 text-xs text-muted-foreground">
            El tipo no se cambia al editar: creá otro paquete.
          </p>
        )}
        <Input
          label="Nombre"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          placeholder="Ej. 4 cortes, 10 sesiones de estética"
        />
        <div>
          <label className="mb-2 block text-sm font-medium text-muted-foreground">
            Servicio que cubre (opcional)
          </label>
          <select
            value={productId}
            onChange={(e) => setProductId(e.target.value)}
            className="h-11 w-full rounded-lg border border-input bg-background px-4 text-sm text-foreground outline-none focus:border-ninja-flameSoft focus:ring-4 focus:ring-ninja-flameSoft/15"
          >
            <option value="">Genérico (cualquier servicio)</option>
            {(products ?? []).map((p) => (
              <option key={p.id} value={p.id} className="bg-popover text-popover-foreground">
                {p.name}
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-muted-foreground">
            Si elegís un servicio, el POS ofrece usar una sesión sólo cuando se
            cobra ese servicio. Genérico = sirve para cualquier línea.
          </p>
        </div>
        {isMembership ? (
          <>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="pack-period" className="mb-2 block text-sm font-medium text-muted-foreground">
                  Período
                </label>
                <select
                  id="pack-period"
                  value={period}
                  onChange={(e) => setPeriod(e.target.value as MembershipPeriod)}
                  className="h-11 w-full rounded-lg border border-input bg-background px-4 text-sm text-foreground outline-none focus:border-ninja-flameSoft focus:ring-4 focus:ring-ninja-flameSoft/15"
                >
                  <option value="month">Mensual</option>
                  <option value="week">Semanal</option>
                </select>
              </div>
              <Input
                label="Sesiones por período"
                type="number"
                step="1"
                min="1"
                value={sessionsPerPeriod}
                onChange={(e) => setSessionsPerPeriod(e.target.value)}
                placeholder="Vacío = ilimitadas"
              />
            </div>
            <Input
              label="Precio por período"
              type="number"
              step="0.01"
              min="0"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              placeholder="Ej. 25000"
            />
            <label className="flex items-center justify-between gap-2 text-sm">
              <span>
                Se puede renovar antes de que venza
                <span className="block text-xs text-muted-foreground">
                  Apagado: no se vuelve a vender mientras esté vigente.
                </span>
              </span>
              <Switch checked={renewable} onCheckedChange={setRenewable} label="Renovable" />
            </label>
            <p className="text-xs text-muted-foreground">
              Las sesiones no usadas no pasan al período siguiente. Se renueva vendiéndola de nuevo en el POS.
            </p>
          </>
        ) : (
        <>
        <div className="grid grid-cols-2 gap-3">
          <Input
            label="Sesiones"
            type="number"
            step="1"
            min="1"
            value={sessions}
            onChange={(e) => setSessions(e.target.value)}
            placeholder="Ej. 4"
          />
          <Input
            label="Precio del pack"
            type="number"
            step="0.01"
            min="0"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            placeholder="Ej. 16000"
          />
        </div>
        <Input
          label="Validez en días (opcional)"
          type="number"
          step="1"
          min="1"
          value={validityDays}
          onChange={(e) => setValidityDays(e.target.value)}
          placeholder="Vacío = sin vencimiento"
        />
        </>
        )}
        <Input
          label="Notas (opcional)"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Condiciones, observaciones…"
        />
        <label className="flex items-center justify-between gap-2 text-sm">
          <span>Activo (disponible para vender)</span>
          <Switch checked={isActive} onCheckedChange={setIsActive} label="Activo" />
        </label>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button onClick={save} loading={create.isPending || update.isPending}>
            {pack ? "Guardar" : "Crear"}
          </Button>
        </div>
      </div>
      {membershipGate.modal}
    </Modal>
  );
}

// Gestión de paquetes (packs de sesiones): alta/edición/baja. El saldo por
// cliente se acredita al vender el pack en el POS y se consume al cobrar el
// servicio cubierto. Sólo escritura RLS-permitida (la policy de service_packs
// acota por tenant; la UI no es la única barrera).
export function ServicePacksManager() {
  const { toast } = useToast();
  const { data: packs, isLoading } = useServicePacks();
  const { remove } = useServicePackMutations();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ServicePack | null>(null);

  function openNew() {
    setEditing(null);
    setModalOpen(true);
  }
  function openEdit(p: ServicePack) {
    setEditing(p);
    setModalOpen(true);
  }

  async function del(p: ServicePack) {
    try {
      await remove.mutateAsync(p.id);
      toast({ title: "Paquete eliminado", variant: "success" });
    } catch {
      toast({ title: "No se pudo eliminar", variant: "error" });
    }
  }

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-sm font-semibold">
          <Package size={16} className="text-ninja-flameSoft" /> Paquetes de sesiones
        </span>
        <Button size="sm" variant="secondary" onClick={openNew}>
          <Plus size={15} /> Nuevo paquete
        </Button>
      </div>

      {isLoading ? (
        <SpinnerBlock className="py-6" />
      ) : (packs ?? []).length === 0 ? (
        <div className="rounded-xl bg-muted/50">
          <EmptyState compact icon={Package} title="Todavía no hay paquetes" description="Creá bonos de sesiones (4 cortes, 10 sesiones de estética) para que el cliente los use en sus próximas visitas." />
        </div>
      ) : (
        <div className="space-y-2">
          {packs!.map((p) => (
            <div
              key={p.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2"
            >
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium text-foreground">
                  {isMembershipPack(p) && (
                    <BadgeCheck size={14} className="mr-1 inline text-ninja-flameSoft" aria-label="Membresía" />
                  )}
                  {p.name}
                  {!p.is_active && (
                    <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase text-muted-foreground">
                      inactivo
                    </span>
                  )}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {describePack(p)} · {formatCurrency(p.price)}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => openEdit(p)}
                  className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
                  aria-label="Editar"
                >
                  <Pencil size={15} />
                </button>
                <button
                  type="button"
                  onClick={() => del(p)}
                  className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-danger"
                  aria-label="Eliminar"
                >
                  <Trash2 size={15} />
                </button>
              </span>
            </div>
          ))}
        </div>
      )}

      <PackModal open={modalOpen} onOpenChange={setModalOpen} pack={editing} />
    </div>
  );
}
