"use client";

// Clientes → Gift cards (PRD-09 · ADR-301): emitidas, disponibles, usadas y
// vencidas, consulta por código, export XLSX y (dueño o encargado) los días
// de validez de las nuevas. El código nunca se lista: últimos 4.

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Download, Gift } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Switch } from "@/components/ui/Switch";
import { Callout } from "@/components/ui/Callout";
import { Eyebrow, Display } from "@/components/ui/Typography";
import { headerActionsRow } from "@/components/ui/PageHeader";
import { Segmented } from "@/components/ui/Segmented";
import { SpinnerBlock } from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { formatCurrency } from "@/lib/utils/format";
import { exportXlsx } from "@/lib/utils/xlsx";
import { formatSaleNumber } from "@/lib/utils/saleNumber";
import { giftCardExpiry, giftCardStatus, maskGiftCardCode } from "@/lib/giftCards/code";
import {
  filterGiftCards,
  giftCardXlsxRows,
  summarizeGiftCards,
  type GiftCardFilter,
  type GiftCardListRow,
} from "@/lib/giftCards/list";
import { useFeature } from "@/modules/saas/gating";
import { useMyTenant } from "@/modules/tenants/hooks";
import { useSaleNumberFormat } from "@/modules/sales/hooks";
import { useGiftCardList, useGiftCardValidity, useSaveGiftCardValidity } from "@/modules/giftCards/hooks";
import { GiftCardLookupPanel, GiftCardStatusPill } from "./GiftCardLookupPanel";

const FILTERS: { value: GiftCardFilter; label: string }[] = [
  { value: "all", label: "Todas" },
  { value: "active", label: "Disponibles" },
  { value: "redeemed", label: "Usadas" },
  { value: "expired", label: "Vencidas" },
  { value: "void", label: "Anuladas" },
];

function Kpi({ label, count, amount }: { label: string; count: number; amount: number }) {
  return (
    <div className="rounded-lg bg-card p-4 ring-1 ring-border">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 font-price text-xl font-black tabular-nums">{formatCurrency(amount)}</div>
      <div className="text-xs text-muted-foreground">{count === 1 ? "1 gift card" : `${count} gift cards`}</div>
    </div>
  );
}

function ValidityCard() {
  const { toast } = useToast();
  const q = useGiftCardValidity();
  const save = useSaveGiftCardValidity();
  const [days, setDays] = useState("365");
  const [never, setNever] = useState(false);
  useEffect(() => {
    if (q.data === undefined) return;
    setNever(q.data === null);
    setDays(String(q.data ?? 365));
  }, [q.data]);
  const n = Math.floor(Number(days));
  const invalid = !never && !(n >= 1 && n <= 3650);

  async function submit() {
    if (invalid) return;
    try {
      await save.mutateAsync(never ? null : n);
      toast({ title: "Validez de las gift cards guardada", variant: "success" });
    } catch {
      toast({ title: "No se pudo guardar la validez", variant: "error" });
    }
  }

  return (
    <div className="rounded-lg bg-card p-4 ring-1 ring-border">
      <h2 className="text-sm font-semibold">Validez de las gift cards nuevas</h2>
      <p className="mt-1 text-xs text-muted-foreground">
        Corre desde el día de la venta. Las ya vendidas mantienen su vencimiento.
      </p>
      <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="sm:w-40">
          <Input
            label="Días de validez"
            inputMode="numeric"
            value={never ? "" : days}
            disabled={never}
            onChange={(e) => setDays(e.target.value.replace(/\D/g, "").slice(0, 4))}
            error={invalid ? "Entre 1 y 3650 días" : undefined}
          />
        </div>
        <label className="flex h-11 items-center gap-2 text-sm">
          <Switch checked={never} onCheckedChange={setNever} label="Sin vencimiento" />
          Sin vencimiento
        </label>
        <Button className="h-11" onClick={submit} loading={save.isPending} disabled={invalid || q.isLoading}>
          Guardar
        </Button>
      </div>
    </div>
  );
}

export function GiftCardsPage() {
  const enabled = useFeature("gift_cards");
  const { data: me } = useMyTenant();
  const list = useGiftCardList();
  const { data: numFmt } = useSaleNumberFormat();
  const [filter, setFilter] = useState<GiftCardFilter>("all");
  const [now] = useState(() => new Date());

  const rows: GiftCardListRow[] = useMemo(
    () =>
      (list.data ?? []).map((r) => ({
        id: r.id,
        code_last4: r.code_last4,
        amount: r.amount,
        status: r.status,
        expires_at: r.expires_at,
        created_at: r.created_at,
        redeemed_at: r.redeemed_at,
        sale_number: r.sales?.number != null ? formatSaleNumber(r.sales.number, numFmt) : null,
        redeemed_by: r.customers?.name ?? null,
      })),
    [list.data, numFmt],
  );
  const summary = useMemo(() => summarizeGiftCards(rows, now), [rows, now]);
  const shown = useMemo(() => filterGiftCards(rows, filter, now), [rows, filter, now]);

  async function exportList() {
    await exportXlsx("gift-cards", [
      {
        name: "Gift cards",
        title: "Gift cards • NinjaPos",
        columns: [
          { header: "Código", key: "code" },
          { header: "Monto", key: "amount", type: "money" },
          { header: "Estado", key: "status" },
          { header: "Vendida", key: "created_at", type: "datetime" },
          { header: "Vence", key: "expires_at", type: "date" },
          { header: "Usada", key: "redeemed_at", type: "datetime" },
          { header: "Venta", key: "sale" },
          { header: "Canjeada por", key: "redeemed_by" },
        ],
        rows: giftCardXlsxRows(shown, now),
        totals: { amount: shown.reduce((a, r) => a + (Number(r.amount) || 0), 0) },
      },
    ]);
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
      <Link href="/clientes" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft size={14} /> Clientes
      </Link>
      <div className="mt-2 flex flex-col gap-4">
        <div className="min-w-0">
          <Eyebrow>Clientes</Eyebrow>
          <Display className="mt-3 break-words text-3xl md:text-4xl">Gift cards</Display>
        </div>
        <div className={headerActionsRow}>
          <Button variant="secondary" onClick={exportList} disabled={shown.length === 0}>
            <Download size={16} /> Exportar XLSX
          </Button>
        </div>
      </div>

      {enabled === false && (
        <Callout tone="neutral" icon={Gift} title="Tu plan no incluye vender gift cards" className="mt-6">
          Las que ya vendiste se siguen consultando y canjeando. Para vender nuevas, mejorá el plan.
        </Callout>
      )}

      <div className="mt-6 grid gap-4 lg:grid-cols-[1fr_22rem]">
        <div className="min-w-0 space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kpi label="Emitidas" count={summary.issued.count} amount={summary.issued.amount} />
            <Kpi label="Disponibles" count={summary.active.count} amount={summary.active.amount} />
            <Kpi label="Usadas" count={summary.redeemed.count} amount={summary.redeemed.amount} />
            <Kpi label="Vencidas" count={summary.expired.count} amount={summary.expired.amount} />
          </div>

          <Segmented value={filter} onChange={setFilter} options={FILTERS} aria-label="Estado" scrollOnMobile />

          {list.isLoading ? (
            <SpinnerBlock className="py-16" />
          ) : list.isError ? (
            <div className="rounded-xl bg-danger/10 p-6 text-center text-sm text-danger">
              No se pudieron cargar las gift cards.{" "}
              <button onClick={() => list.refetch()} className="underline">
                Reintentar
              </button>
            </div>
          ) : shown.length === 0 ? (
            <p className="rounded-xl bg-muted p-6 text-center text-sm text-muted-foreground">
              {rows.length === 0 ? "Todavía no vendiste gift cards." : "No hay gift cards con ese estado."}
            </p>
          ) : (
            <ul aria-label="Gift cards" className="divide-y divide-border rounded-lg bg-card ring-1 ring-border">
              {shown.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm">
                  <span className="min-w-0 flex-1 font-mono font-semibold tracking-wider">{maskGiftCardCode(r.code_last4)}</span>
                  <span className="font-price font-black tabular-nums">{formatCurrency(r.amount)}</span>
                  <GiftCardStatusPill status={giftCardStatus(r, now)} />
                  <span className="basis-full text-xs text-muted-foreground">
                    Vendida {new Date(r.created_at).toLocaleDateString("es-AR")}
                    {r.sale_number ? ` · Venta ${r.sale_number}` : ""} · Vence {giftCardExpiry(r.expires_at)}
                    {r.redeemed_at ? ` · Usada ${new Date(r.redeemed_at).toLocaleDateString("es-AR")}` : ""}
                    {r.redeemed_by ? ` por ${r.redeemed_by}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-4">
          <div className="rounded-lg bg-card p-4 ring-1 ring-border">
            <h2 className="mb-3 text-sm font-semibold">Consultar saldo</h2>
            <GiftCardLookupPanel />
          </div>
          {me?.canManage && <ValidityCard />}
        </div>
      </div>
    </div>
  );
}
