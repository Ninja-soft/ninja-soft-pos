"use client";

import { useState } from "react";
import Link from "next/link";
import {
  ArrowDownCircle,
  ArrowLeft,
  ArrowUpCircle,
  Download,
  Lock,
  MonitorDot,
  Printer,
  Receipt,
  ShoppingCart,
  Wallet,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { ThemeToggle } from "@/components/ui/ThemeToggle";
import { InfoHint } from "@/components/ui/InfoHint";
import { Card, CardContent } from "@/components/ui/Card";
import { useToast } from "@/components/ui/Toast";
import { Isotype } from "@/components/brand/Logo";
import { useDefaultRegister, useOpenShift } from "@/modules/pos/hooks";
import { locationLabel } from "@/modules/branches/logic";
import { useShiftMovements, useAddMovement } from "@/modules/cash/hooks";
import { useDropDestinations } from "@/modules/treasury/hooks";
import { summarize } from "@/modules/cash/api";
import { ZClosuresHistory } from "@/components/cash/ZClosuresHistory";
import { usePrintProfiles, usePrintTarget, useTicketBranding } from "@/modules/tickets/hooks";
import { webPrintCopies } from "@/lib/print/webPrint";
import { escposPrinterFor, zReportLines } from "@/lib/print/documentJobs";
import { enqueueDocument } from "@/lib/print/printDocument";
import { brandDisplayName } from "@/lib/branding/businessName";
import { formatCurrency } from "@/lib/utils/format";
import { exportXlsx } from "@/lib/utils/xlsx";
import { PAYMENT_METHOD_LABELS as METHOD_LABELS } from "@/lib/utils/paymentMethods";
import { format } from "date-fns";
import { PageHeader, SectionHeader, headerActionsRow } from "@/components/ui/PageHeader";
import { cn } from "@/lib/utils/cn";
import { EmptyState } from "@/components/ui/EmptyState";
import { Callout } from "@/components/ui/Callout";
import { useBranchScope } from "@/modules/branches/hooks";
import { useStaffPeople } from "@/modules/staff/hooks";
import { cashErrorMessage, registerSituation } from "@/lib/cash/ownership";
import { SupervisorCancelled } from "@/modules/security/supervisor";
import { capitalizeName } from "@/lib/utils/format";

export default function CajaPage() {
  const { toast } = useToast();
  const { data: shift } = useOpenShift();
  // F17 · H90: la caja de este dispositivo ("Centro · Caja 1").
  const { data: register, store: registerStore } = useDefaultRegister();
  const where = locationLabel(registerStore, register);
  const { data: movements } = useShiftMovements(shift?.id ?? null);
  const addMovement = useAddMovement();
  const [destination, setDestination] = useState("");
  const { data: destinations } = useDropDestinations(Boolean(shift));
  // Perfil de impresión del "cierre Z" (H22): copias configuradas por el negocio.
  const { data: printProfiles } = usePrintProfiles();
  const zCopies = printProfiles?.z_close.copies ?? 1;
  // HW-03: con el perfil del Z en ESC/POS y una impresora directa, va a la
  // cola del equipo; si no, el diálogo del navegador como siempre.
  const zTarget = usePrintTarget("z_close");
  const { data: brand } = useTicketBranding(true);
  const zEscpos = Boolean(escposPrinterFor(zTarget));

  const [modalType, setModalType] = useState<"income" | "expense" | null>(null);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");

  const summary = shift
    ? summarize(shift.opening_amount, movements ?? [])
    : null;

  // ADR-051 (H114): la caja es de quien la abrió. Si este dispositivo mira el
  // turno de otra persona, se ve pero no se opera.
  const scope = useBranchScope();
  const me = scope.data?.userId ?? null;
  const isManager = scope.data?.role === "owner" || scope.data?.role === "manager";
  const { data: people } = useStaffPeople(Boolean(shift));
  const situation = registerSituation(shift, me);
  const foreign = situation === "foreign";
  const openerName = (() => {
    const p = (people ?? []).find((x) => x.user_id === shift?.opened_by);
    return p ? capitalizeName(p.name) : "otra persona";
  })();

  async function submitMovement() {
    if (!shift || !modalType) return;
    const amt = Number(amount) || 0;
    if (amt <= 0) {
      toast({ title: "Monto inválido", variant: "error" });
      return;
    }
    try {
      await addMovement.mutateAsync({
        shiftId: shift.id,
        type: modalType,
        amount: amt,
        reason: reason.trim(),
        treasuryAccountId: destination || null,
      });
      toast({ title: "Movimiento registrado", variant: "success" });
      setModalType(null);
      setAmount("");
      setReason("");
      setDestination("");
    } catch (e) {
      if (e instanceof SupervisorCancelled) return;
      toast({
        title: "No se pudo registrar",
        description: cashErrorMessage(e) ?? (e instanceof Error ? e.message : undefined),
        variant: "error",
      });
    }
  }

  function printZ() {
    if (zEscpos && shift && summary) {
      const queued = enqueueDocument({
        doc: "z_report",
        label: `Cierre Z · turno ${shift.id.slice(0, 8)}`,
        lines: zReportLines({
          business: brandDisplayName(brand ?? null),
          where,
          shiftId: shift.id,
          openedAt: shift.opened_at,
          printedAt: new Date(),
          ...summary,
        }),
        target: zTarget,
      });
      if (queued) {
        toast({ title: "Cierre Z enviado a la impresora", variant: "success" });
        return;
      }
    }
    webPrintCopies(zCopies);
  }

  async function exportZ() {
    if (!shift || !summary) return;
    await exportXlsx(`reporte-z-${format(new Date(), "yyyy-MM-dd")}`, [
      {
        name: "Reporte Z",
        title: `Reporte Z · ${where ? `${where} · ` : ""}turno ${shift.id.slice(0, 8)}`,
        columns: [
          { header: "Concepto", key: "k", width: 22 },
          { header: "Monto", key: "v", type: "money", width: 18 },
        ],
        rows: [
          { k: "Apertura", v: summary.opening },
          { k: "Ventas netas", v: summary.salesTotal },
          { k: "Ingresos manuales", v: summary.income },
          { k: "Egresos manuales", v: summary.expense },
          { k: "Efectivo esperado", v: summary.cashExpected },
        ],
      },
      {
        name: "Por medio de pago",
        columns: [
          { header: "Medio", key: "method", width: 18 },
          { header: "Monto", key: "amount", type: "money" },
        ],
        rows: Object.entries(summary.byMethod).map(([k, v]) => ({
          method: METHOD_LABELS[k] ?? k,
          amount: v,
        })),
        totals: {
          amount: Object.values(summary.byMethod).reduce(
            (a, v) => a + (v as number),
            0,
          ),
        },
      },
    ]);
  }

  return (
    <>
      <div className="mx-auto w-full max-w-5xl px-4 pb-[calc(2.5rem+env(safe-area-inset-bottom))] pt-6 sm:px-6 sm:pt-8">
        <PageHeader
          eyebrow="Operación"
          title="Caja"
          description={where || undefined}
          icon={Wallet}
          help={<InfoHint section="caja" size={18} />}
          actions={
            isManager ? (
              <Link href="/caja/monitor" className={buttonVariants({ size: "sm", variant: "secondary" })}>
                <MonitorDot size={16} /> Cajas abiertas
              </Link>
            ) : undefined
          }
        />

        {!shift ? (
          <Card className="mt-6">
            <EmptyState
              icon={Wallet}
              title="No hay una caja abierta"
              description="Abrila desde el punto de venta para registrar ingresos, egresos y el cierre Z."
              action={
                <Link href="/pos" className={buttonVariants({ size: "sm" })}>
                  <ShoppingCart size={16} /> Ir al punto de venta
                </Link>
              }
            />
          </Card>
        ) : (
          <>
            {foreign && (
              <Callout
                tone="warning"
                icon={Lock}
                className="mt-6"
                title={`Esta caja la tiene abierta ${openerName}`}
                actions={
                  isManager ? (
                    <Link href="/caja/monitor" className={buttonVariants({ size: "sm", variant: "secondary" })}>
                      <MonitorDot size={16} /> Ver en Cajas abiertas
                    </Link>
                  ) : undefined
                }
              >
                Desde las {new Date(shift.opened_at).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" })}.
                Sólo quien la abrió registra ingresos, egresos y la cierra. Para vender, abrí tu propia caja en el
                punto de venta{isManager ? "; si quedó abierta por error, cerrala con un cierre forzado." : "."}
              </Callout>
            )}
            <div className={cn(headerActionsRow, "mt-6 gap-3 sm:mt-6")}>
              {!foreign && (
              <>
              <Button onClick={() => setModalType("income")}>
                <ArrowDownCircle size={16} /> Ingreso
              </Button>
              <Button variant="secondary" onClick={() => setModalType("expense")}>
                <ArrowUpCircle size={16} /> Egreso
              </Button>
              </>
              )}
              <Button variant="secondary" onClick={exportZ}>
                <Download size={16} /> Exportar Z (XLSX)
              </Button>
              <Button
                variant="secondary"
                onClick={printZ}
                title={zCopies > 1 ? `Imprimir Z (${zCopies} copias)` : "Imprimir Z"}
              >
                <Printer size={16} /> Imprimir Z
                {zCopies > 1 ? ` (${zCopies})` : ""}
              </Button>
            </div>

            {/* Reporte Z imprimible */}
            <div className="ticket-print mt-6 grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
              <SummaryCard label="Apertura" value={summary!.opening} />
              <SummaryCard label="Ventas netas" value={summary!.salesTotal} />
              <SummaryCard label="Ingresos manuales" value={summary!.income} />
              <SummaryCard label="Egresos manuales" value={summary!.expense} />
              <SummaryCard
                label="Efectivo esperado"
                value={summary!.cashExpected}
                highlight
              />
            </div>

            <SectionHeader className="mt-8" title="Ventas por medio de pago" />
            <Card className="mt-3">
              <CardContent className="p-4">
                {Object.keys(summary!.byMethod).length === 0 ? (
                  <EmptyState compact icon={Receipt} title="Sin ventas en este turno" />
                ) : (
                  <ul className="divide-y divide-border">
                    {Object.entries(summary!.byMethod).map(([k, v]) => (
                      <li key={k} className="flex justify-between py-2 text-sm">
                        <span>{METHOD_LABELS[k] ?? k}</span>
                        <span className="font-semibold">{formatCurrency(v)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>

            <SectionHeader className="mt-8" title="Movimientos" />
            <Card className="mt-3">
              <CardContent className="p-0">
                <ul className="divide-y divide-border">
                  {(movements ?? []).map((m) => (
                    <li
                      key={m.id}
                      className="flex items-center justify-between gap-3 px-4 py-3 text-sm"
                    >
                      <div className="min-w-0 flex-1 break-words">
                        <span className="font-medium">
                          {m.type === "income"
                            ? "Ingreso"
                            : m.type === "expense"
                              ? "Egreso"
                              : m.type === "sale"
                                ? "Venta"
                                : m.type === "account_payment"
                                  ? "Cobro cuenta corriente"
                                  : m.type === "account_payment_void"
                                    ? "Anulación cobro cuenta corriente"
                                    : m.type === "deposit_in"
                                      ? "Seña de turno"
                                      : m.type === "deposit_out"
                                        ? "Devolución de seña"
                                        : "Anulación"}
                        </span>
                        {m.reason && (
                          <span className="ml-2 text-muted-foreground">{m.reason}</span>
                        )}
                        <div className="text-xs text-muted-foreground">
                          {new Date(m.created_at).toLocaleString("es-AR")}
                          {m.payment_method
                            ? ` · ${METHOD_LABELS[m.payment_method] ?? m.payment_method}`
                            : ""}
                        </div>
                      </div>
                      <span
                        className={cn(
                          "shrink-0 whitespace-nowrap",
                          m.type === "expense" ||
                          m.type === "sale_void" ||
                          m.type === "account_payment_void" ||
                          m.type === "deposit_out"
                            ? "text-danger"
                            : "text-success",
                        )}
                      >
                        {formatCurrency(m.amount)}
                      </span>
                    </li>
                  ))}
                  {(movements ?? []).length === 0 && (
                    <li>
                      <EmptyState
                        compact
                        icon={ArrowDownCircle}
                        title="Sin movimientos"
                        description="Los ingresos y egresos manuales aparecen acá."
                      />
                    </li>
                  )}
                </ul>
              </CardContent>
            </Card>
          </>
        )}

        <div className="mt-10">
          <ZClosuresHistory />
        </div>
      </div>

      <Modal
        open={modalType !== null}
        onOpenChange={(o) => !o && setModalType(null)}
        title={modalType === "income" ? "Registrar ingreso" : "Registrar egreso"}
      >
        <div className="space-y-4">
          <Input
            label="Monto"
            type="number"
            step="0.01"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <Input
            label="Motivo"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={modalType === "expense" ? "Compra de bolsas" : "Aporte"}
          />
          {(destinations ?? []).length > 0 && (
            <label className="block">
              <span className="mb-1 block text-sm font-medium text-muted-foreground">
                {modalType === "expense" ? "¿A dónde va la plata?" : "¿De dónde sale la plata?"}
              </span>
              <select
                className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground outline-none focus:border-ninja-flameSoft"
                value={destination}
                onChange={(e) => setDestination(e.target.value)}
              >
                <option value="" className="bg-popover text-popover-foreground">
                  {modalType === "expense" ? "Es un gasto o un retiro sin destino" : "Aporte de afuera"}
                </option>
                {(destinations ?? []).map((d) => (
                  <option key={d.id} value={d.id} className="bg-popover text-popover-foreground">
                    {d.kind === "bank" ? "Banco" : "Caja"} · {d.name}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-xs text-muted-foreground">
                {modalType === "expense"
                  ? "Si lo guardás en la caja fuerte o lo depositás, elegí la cuenta: suma ahí solo en Tesorería."
                  : "Si traés cambio de la caja fuerte o del banco, elegí la cuenta: se resta de ahí en Tesorería."}
              </span>
            </label>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setModalType(null)}>
              Cancelar
            </Button>
            <Button loading={addMovement.isPending} onClick={submitMovement}>
              Registrar
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}

function SummaryCard({
  label,
  value,
  highlight,
}: {
  label: string;
  value: number;
  highlight?: boolean;
}) {
  return (
    <Card>
      <CardContent className="p-4 sm:p-5">
        <p className="text-xs text-muted-foreground sm:text-sm">{label}</p>
        <p
          className={
            highlight
              ? "price-hl mt-1.5 font-price tabular-nums text-xl font-black sm:mt-2 sm:text-2xl"
              : "mt-1.5 font-price tabular-nums text-xl font-bold sm:mt-2 sm:text-2xl"
          }
        >
          {formatCurrency(value)}
        </p>
      </CardContent>
    </Card>
  );
}
