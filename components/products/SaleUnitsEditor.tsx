"use client";

// F24 · H163 (ADR-177): unidades de venta con coeficiente (bulto, caja, pack).
// Vender 1 bulto = vender N unidades (el stock baja N). Precio propio o
// derivado de N × precio unitario con un descuento opcional.

import { useState } from "react";
import { Boxes, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Switch";
import { useToast } from "@/components/ui/Toast";
import { formatCurrency } from "@/lib/utils/format";
import { useListPackPrices, useSetListPackPrice } from "@/modules/products/hooks";
import { usePriceLists } from "@/modules/prices/hooks";
import { useFeature } from "@/modules/saas/gating";
import {
  SALE_UNIT_LABELS,
  saleUnitError,
  saleUnitLabel,
  saleUnitPrice,
  type SaleUnit,
} from "@/lib/products/catalogCodes";

const field =
  "h-10 w-full min-w-0 rounded-lg border-0 bg-muted px-3 text-sm text-foreground outline-none transition placeholder:text-muted-foreground focus:bg-secondary";

const num = (v: string): number | null => {
  if (!v.trim()) return null;
  const n = Number(v.replace(",", "."));
  return Number.isFinite(n) ? n : null;
};

export function SaleUnitsEditor({
  value,
  onChange,
  unitPrice,
  product,
  allowDiscount,
}: {
  value: SaleUnit[];
  onChange: (next: SaleUnit[]) => void;
  unitPrice: number;
  product: { unit?: string | null; has_variants?: boolean | null; is_serialized?: boolean | null; is_service?: boolean | null };
  allowDiscount: boolean;
}) {
  const blocked =
    (product.unit ?? "un") === "kg"
      ? "Un artículo pesable se vende por kilo: no lleva bultos."
      : product.has_variants || product.is_serialized
        ? "Los artículos con variantes o serializados no se venden por bulto."
        : null;
  const update = (i: number, patch: Partial<SaleUnit>) => onChange(value.map((u, j) => (j === i ? { ...u, ...patch } : u)));

  if (blocked && value.length === 0) {
    return <p className="rounded-lg bg-muted p-3 text-xs text-muted-foreground">{blocked}</p>;
  }

  return (
    <div className="space-y-3">
      {blocked && <p className="text-xs text-danger">{blocked} Quitá los bultos para guardar.</p>}
      {value.map((u, i) => {
        const err = saleUnitError(u, product);
        const price = saleUnitPrice(u, unitPrice, allowDiscount);
        return (
          <div key={u.id ?? `new-${i}`} className="space-y-2 rounded-lg bg-muted p-3">
            <div className="flex items-center gap-2">
              <Boxes size={16} className="shrink-0 text-muted-foreground" />
              <p className="flex-1 text-sm font-semibold">{saleUnitLabel(u)}</p>
              <span className="font-mono text-sm tabular-nums">{formatCurrency(price)}</span>
              <button
                type="button"
                onClick={() => onChange(value.filter((_, j) => j !== i))}
                aria-label={`Quitar ${saleUnitLabel(u)}`}
                className="rounded-md p-1.5 text-muted-foreground transition hover:bg-secondary hover:text-danger"
              >
                <X size={15} />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <label className="space-y-1 text-xs text-muted-foreground">
                Nombre
                <input
                  className={field + " bg-background"}
                  list="sale-unit-labels"
                  value={u.label}
                  maxLength={20}
                  onChange={(e) => update(i, { label: e.target.value })}
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Unidades
                <input
                  className={field + " bg-background"}
                  inputMode="numeric"
                  value={Number.isFinite(u.units) ? String(u.units) : ""}
                  onChange={(e) => update(i, { units: Math.round(num(e.target.value) ?? 0) })}
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Precio del bulto
                <input
                  className={field + " bg-background"}
                  inputMode="decimal"
                  placeholder={formatCurrency(saleUnitPrice({ ...u, price: null }, unitPrice, allowDiscount))}
                  value={u.price == null ? "" : String(u.price)}
                  onChange={(e) => update(i, { price: num(e.target.value) })}
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Descuento %
                <input
                  className={field + " bg-background"}
                  inputMode="decimal"
                  disabled={u.price != null || !allowDiscount}
                  value={u.discountPct ? String(u.discountPct) : ""}
                  placeholder="0"
                  onChange={(e) => update(i, { discountPct: num(e.target.value) ?? 0 })}
                />
              </label>
            </div>
            <div className="grid grid-cols-[1fr_auto] items-end gap-2">
              <label className="space-y-1 text-xs text-muted-foreground">
                Código del bulto (opcional)
                <input
                  className={field + " bg-background font-mono"}
                  value={u.barcode}
                  maxLength={60}
                  placeholder="DUN-14 o el que traiga la caja"
                  onChange={(e) => update(i, { barcode: e.target.value })}
                />
              </label>
              <label className="flex h-10 items-center gap-2 text-xs text-muted-foreground">
                Activo
                <Switch checked={u.isActive} onCheckedChange={(v) => update(i, { isActive: v })} />
              </label>
            </div>
            {u.id && <ListPackPrices saleUnitId={u.id} />}
            {err && <p className="text-xs text-danger">{err}</p>}
            {!err && !allowDiscount && (u.price != null || u.discountPct > 0) && (
              <p className="text-xs text-muted-foreground">
                Sin descuentos en este artículo: el bulto se cobra a {u.units} × precio unitario.
              </p>
            )}
          </div>
        );
      })}
      <datalist id="sale-unit-labels">
        {SALE_UNIT_LABELS.map((l) => (
          <option key={l} value={l} />
        ))}
      </datalist>
      {!blocked && (
        <Button
          type="button"
          variant="secondary"
          onClick={() =>
            onChange([...value, { id: null, label: "Caja", units: 12, price: null, discountPct: 0, barcode: "", isActive: true }])
          }
        >
          <Plus size={15} /> Agregar bulto o caja
        </Button>
      )}
    </div>
  );
}

// PLT-61: precio del bulto en cada lista de precios (opcional). Se graba al
// tocar Guardar del renglón (RPC price_list_sale_unit_price_set, con la
// feature listas_precios y el rol en el servidor). Vacío = derivado.
function ListPackPrices({ saleUnitId }: { saleUnitId: string }) {
  const { toast } = useToast();
  const enabled = useFeature("listas_precios") !== false;
  const { data: lists = [] } = usePriceLists();
  const { data: prices } = useListPackPrices(enabled);
  const setPrice = useSetListPackPrice();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const live = lists.filter((l) => l.is_active && !l.deleted_at);
  if (!enabled || live.length === 0) return null;

  async function save(listId: string) {
    const raw = (draft[listId] ?? "").trim();
    const value = raw ? num(raw) : null;
    if (raw && !(value != null && value > 0)) {
      toast({ title: "El precio del bulto tiene que ser mayor a 0", variant: "error" });
      return;
    }
    try {
      await setPrice.mutateAsync({ priceListId: listId, saleUnitId, price: value });
      setDraft((d) => {
        const n = { ...d };
        delete n[listId];
        return n;
      });
      toast({ title: value == null ? "Precio por bulto quitado de la lista" : "Precio por bulto guardado", variant: "success" });
    } catch (e) {
      toast({ title: "No se pudo guardar el precio", description: e instanceof Error ? e.message : String(e), variant: "error" });
    }
  }

  return (
    <details className="rounded-md bg-background/60 p-2 text-xs">
      <summary className="cursor-pointer text-muted-foreground">Precio por lista</summary>
      <div className="mt-2 space-y-1.5">
        {live.map((l) => {
          const saved = prices?.get(`${l.id}|${saleUnitId}`);
          const val = draft[l.id] ?? (saved != null ? String(saved) : "");
          const dirty = draft[l.id] !== undefined && draft[l.id]!.trim() !== (saved != null ? String(saved) : "");
          return (
            <div key={l.id} className="grid grid-cols-[1fr_8rem_auto] items-center gap-2">
              <span className="truncate">{l.name}</span>
              <input
                aria-label={`Precio del bulto en ${l.name}`}
                className={field + " h-9 bg-background"}
                inputMode="decimal"
                placeholder="Derivado"
                value={val}
                onChange={(e) => setDraft((d) => ({ ...d, [l.id]: e.target.value }))}
              />
              <Button type="button" size="sm" variant="secondary" disabled={!dirty || setPrice.isPending} onClick={() => save(l.id)}>
                Guardar
              </Button>
            </div>
          );
        })}
        <p className="text-muted-foreground">
          Vacío: el bulto se cobra con su precio o derivado del unitario de la lista. Nunca más que las unidades sueltas.
        </p>
      </div>
    </details>
  );
}
