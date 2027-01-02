"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { Route } from "next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Percent,
  CircleDollarSign,
  PackageMinus,
  Barcode,
  Lock,
  UserCheck,
  Hash,
  ClipboardCheck,
  Mail,
  Rows3,
  Users,
  IdCard,
  ScanLine,
  TrendingUp,
  ShieldCheck,
  CreditCard,
  Banknote,
  Timer,
  Gift,
  Utensils,
  Bike,
  ChevronDown,
  BriefcaseBusiness,
} from "lucide-react";
import {
  CUSTOMER_FIELDS,
  type CustomerRequired,
} from "@/modules/customers/schemas";
import { useHasCatalog } from "@/modules/catalog/hooks";
import { formatSaleNumber } from "@/lib/utils/saleNumber";
import { createClient } from "@/lib/supabase/client";
import { useToast } from "@/components/ui/Toast";
import { Card, CardContent } from "@/components/ui/Card";
import { Switch } from "@/components/ui/Switch";
import { Button } from "@/components/ui/Button";
import { ChoiceCard, ChoiceDot } from "@/components/ui/ChoiceCard";
import {
  CATALOG_MODES,
  CATALOG_MODE_INFO,
  effectiveCatalogMode,
  type CatalogMode,
} from "@/lib/catalog/mode";
import { useMyTenant } from "@/modules/tenants/hooks";
import { CATALOG_MODE_KEY } from "@/modules/services/hooks";
import { fetchMyMembership } from "@/lib/tenant/myMembership";

type PluMode = "random" | "incremental";

type Settings = {
  max_discount: Record<string, number>;
  rounding_multiple: number;
  allow_negative_stock: boolean;
  sku_auto: boolean;
  sku_prefix: string;
  require_close_reason: boolean;
  close_tolerance: number;
  /** H160: redondeo admitido en un recibo de cuenta corriente con varios medios. */
  receipt_rounding_tolerance?: number;
  require_customer: boolean;
  sale_prefix: string;
  sale_pad: number;
  customer_required: CustomerRequired;
  auto_email_receipt: boolean;
  account_due_days: number;
  page_size: number;
  require_customer_doc: boolean;
  plu_enabled: boolean;
  plu_mode: PluMode;
  show_catalog_price_hints: boolean;
  offer_warranty: boolean;
  require_card_voucher: boolean;
  allow_free_sale: boolean;
  // Tope de venta libre por rol y por venta (ADR-056). Sin clave = sin tope.
  max_free_sale?: Record<string, number>;
  staff_sees_own_only: boolean;
  // PRD-20 (ADR-333): medir segundos y toques por venta en el POS.
  measure_sale_timing?: boolean;
  // PRD-25 (ADR-335): repartir la propina entre varios profesionales.
  tip_split_enabled?: boolean;
  dining_enabled: boolean;
  delivery_enabled: boolean;
  // ADR-116: qué vende el negocio (null = según el rubro).
  catalog_mode?: string | null;
};

// Vista del card: el mismo settings/save se reparte en dos secciones de la
// pantalla de Configuración. "operacion" muestra reglas de cobro + productos;
// "clientes" muestra los datos del cliente, c/c y comprobante por email.
type View = "operacion" | "clientes";

// page_size aún no vive en los tipos generados (no se regeneran). Acotamos la
// lectura/escritura a este rango; la DB también lo valida con un CHECK.
const PAGE_SIZE_MIN = 10;
const PAGE_SIZE_MAX = 100;
const PAGE_SIZE_DEFAULT = 20;

const ROLES: { key: string; label: string }[] = [
  { key: "owner", label: "Dueño" },
  { key: "manager", label: "Encargado" },
  { key: "cashier", label: "Cajero" },
];

// Vacío = sin tope; un número = tope en $ por venta (el dueño nunca tiene tope).
function freeCapPayload(cap: { manager: string; cashier: string }): Record<string, number> {
  const out: Record<string, number> = {};
  for (const role of ["manager", "cashier"] as const) {
    const v = cap[role].trim();
    if (v !== "" && Number.isFinite(Number(v))) out[role] = Math.max(0, Number(v));
  }
  return out;
}

const numCls =
  "h-9 w-24 rounded-md border border-input bg-background px-2 text-right text-sm outline-none focus:border-ninja-flameSoft";

export function OperationSettingsCard({ view = "operacion" }: { view?: View }) {
  const supabase = createClient();
  const qc = useQueryClient();
  const { toast } = useToast();

  const { data: ctx } = useQuery({
    queryKey: ["op-settings-ctx"],
    queryFn: async (): Promise<{ tenantId: string; role: string } | null> => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return null;
      const mem = await fetchMyMembership<{ tenant_id: string; role: string }>(supabase, user, "tenant_id, role");
      if (!mem) return null;
      return { tenantId: mem.tenant_id, role: mem.role };
    },
  });
  const tenantId = ctx?.tenantId ?? "";

  const { data: settings } = useQuery({
    queryKey: ["pos-settings", tenantId],
    enabled: !!tenantId,
    queryFn: async (): Promise<Settings> => {
      // select("*") incluye page_size (aún no tipado): casteamos vía unknown.
      const { data } = await supabase
        .from("pos_settings")
        .select("*")
        .eq("tenant_id", tenantId)
        .maybeSingle();
      return (
        (data as unknown as Settings) ?? {
          max_discount: { owner: 100, manager: 100, cashier: 100, viewer: 100 },
          rounding_multiple: 0,
          allow_negative_stock: true,
          sku_auto: false,
          sku_prefix: "",
          require_close_reason: false,
          close_tolerance: 0,
          require_customer: false,
          sale_prefix: "",
          sale_pad: 0,
          customer_required: {},
          auto_email_receipt: false,
          account_due_days: 30,
          page_size: PAGE_SIZE_DEFAULT,
          require_customer_doc: true,
          plu_enabled: false,
          plu_mode: "random",
          show_catalog_price_hints: true,
          offer_warranty: true,
          require_card_voucher: false,
          allow_free_sale: true,
          staff_sees_own_only: false,
          measure_sale_timing: true,
          tip_split_enabled: false,
          dining_enabled: false,
          delivery_enabled: false,
        }
      );
    },
  });

  const [maxDisc, setMaxDisc] = useState<Record<string, number>>({});
  const [rounding, setRounding] = useState(0);
  const [allowNeg, setAllowNeg] = useState(false);
  const [skuAuto, setSkuAuto] = useState(false);
  const [skuPrefix, setSkuPrefix] = useState("");
  const [requireReason, setRequireReason] = useState(false);
  const [tolerance, setTolerance] = useState(0);
  const [receiptTol, setReceiptTol] = useState(10);
  const [requireCustomer, setRequireCustomer] = useState(false);
  const [salePrefix, setSalePrefix] = useState("");
  const [salePad, setSalePad] = useState(0);
  const [customerReq, setCustomerReq] = useState<CustomerRequired>({});
  const [autoEmailReceipt, setAutoEmailReceipt] = useState(false);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_DEFAULT);
  const [requireCustomerDoc, setRequireCustomerDoc] = useState(true);
  const [pluEnabled, setPluEnabled] = useState(false);
  const [pluMode, setPluMode] = useState<PluMode>("random");
  const [showCatalogPriceHints, setShowCatalogPriceHints] = useState(true);
  const [offerWarranty, setOfferWarranty] = useState(true);
  const [requireCardVoucher, setRequireCardVoucher] = useState(false);
  const [allowFreeSale, setAllowFreeSale] = useState(true);
  const [freeCap, setFreeCap] = useState<{ manager: string; cashier: string }>({ manager: "", cashier: "" });
  const [staffSeesOwnOnly, setStaffSeesOwnOnly] = useState(false);
  const [measureSaleTiming, setMeasureSaleTiming] = useState(true);
  const [tipSplitEnabled, setTipSplitEnabled] = useState(false);
  const [diningEnabled, setDiningEnabled] = useState(false);
  const [deliveryEnabled, setDeliveryEnabled] = useState(false);
  // ADR-116: modo del catálogo (FLAG-OPERATIVO). Sin elegir, el del rubro.
  const { data: myTenant } = useMyTenant();
  const [catalogMode, setCatalogMode] = useState<CatalogMode>("productos");

  // Acordeón de la vista "operacion": cada grupo se colapsa para que la página
  // no sea un scroll infinito. Por defecto sólo "Modo de operación" (lo nuevo e
  // importante) queda abierto. Las Cards NO se desmontan al colapsar (se ocultan
  // con `hidden`): el estado de cada input se preserva y el guardado no se rompe.
  // ?grupo=productos abre ese grupo (p. ej. "Ocultar" desde la referencia de
  // mercado en la ficha del producto).
  const grupoParam = useSearchParams()?.get("grupo") ?? null;
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({
    operacion: grupoParam === null || grupoParam === "operacion",
    cobro: grupoParam === "cobro",
    productos: grupoParam === "productos",
    comprobante: grupoParam === "comprobante",
  });
  const toggleGroup = (key: string) =>
    setOpenGroups((p) => ({ ...p, [key]: !p[key] }));

  // El control de sugerencias de precio vs catálogo SÓLO se muestra si el tenant
  // compró/recibió al menos un catálogo.
  const { data: hasCatalog } = useHasCatalog();

  useEffect(() => {
    if (!settings) return;
    setMaxDisc({
      owner: settings.max_discount?.owner ?? 100,
      manager: settings.max_discount?.manager ?? 100,
      cashier: settings.max_discount?.cashier ?? 100,
    });
    setRounding(settings.rounding_multiple ?? 0);
    setAllowNeg(settings.allow_negative_stock ?? true);
    setSkuAuto(settings.sku_auto ?? false);
    setSkuPrefix(settings.sku_prefix ?? "");
    setRequireReason(settings.require_close_reason ?? false);
    setTolerance(settings.close_tolerance ?? 0);
    setReceiptTol(Number(settings.receipt_rounding_tolerance ?? 10));
    setRequireCustomer(settings.require_customer ?? false);
    setSalePrefix(settings.sale_prefix ?? "");
    setSalePad(settings.sale_pad ?? 0);
    setCustomerReq((settings.customer_required as CustomerRequired) ?? {});
    setAutoEmailReceipt(settings.auto_email_receipt ?? false);
    setPageSize(settings.page_size ?? PAGE_SIZE_DEFAULT);
    setRequireCustomerDoc(settings.require_customer_doc ?? true);
    setPluEnabled(settings.plu_enabled ?? false);
    setPluMode(settings.plu_mode === "incremental" ? "incremental" : "random");
    setShowCatalogPriceHints(settings.show_catalog_price_hints ?? true);
    setOfferWarranty(settings.offer_warranty ?? true);
    setRequireCardVoucher(settings.require_card_voucher ?? false);
    setAllowFreeSale(settings.allow_free_sale ?? true);
    setFreeCap({
      manager: settings.max_free_sale?.manager != null ? String(settings.max_free_sale.manager) : "",
      cashier: settings.max_free_sale?.cashier != null ? String(settings.max_free_sale.cashier) : "",
    });
    setStaffSeesOwnOnly(settings.staff_sees_own_only ?? false);
    setMeasureSaleTiming(settings.measure_sale_timing ?? true);
    setTipSplitEnabled(settings.tip_split_enabled ?? false);
    setDiningEnabled(settings.dining_enabled ?? false);
    setDeliveryEnabled(settings.delivery_enabled ?? false);
    setCatalogMode(effectiveCatalogMode(settings.catalog_mode, myTenant?.industry));
  }, [settings, myTenant?.industry]);

  const save = useMutation({
    mutationFn: async () => {
      // page_size aún no está tipado en el Insert generado: casteamos el payload.
      const { error } = await supabase.from("pos_settings").upsert(
        {
          tenant_id: tenantId,
          max_discount: {
            owner: clampPct(maxDisc.owner),
            manager: clampPct(maxDisc.manager),
            cashier: clampPct(maxDisc.cashier),
            viewer: 0,
          },
          rounding_multiple: Math.max(0, Number(rounding) || 0),
          allow_negative_stock: allowNeg,
          sku_auto: skuAuto,
          sku_prefix: skuPrefix.trim(),
          require_close_reason: requireReason,
          close_tolerance: Math.max(0, Number(tolerance) || 0),
          receipt_rounding_tolerance: Math.min(1000, Math.max(0, Number(receiptTol) || 0)),
          require_customer: requireCustomer,
          sale_prefix: salePrefix.trim(),
          sale_pad: Math.max(0, Math.min(12, Number(salePad) || 0)),
          customer_required: customerReq,
          auto_email_receipt: autoEmailReceipt,
          page_size: clampPageSize(pageSize),
          require_customer_doc: requireCustomerDoc,
          plu_enabled: pluEnabled,
          plu_mode: pluMode,
          show_catalog_price_hints: showCatalogPriceHints,
          offer_warranty: offerWarranty,
          require_card_voucher: requireCardVoucher,
          allow_free_sale: allowFreeSale,
          max_free_sale: freeCapPayload(freeCap),
          staff_sees_own_only: staffSeesOwnOnly,
          measure_sale_timing: measureSaleTiming,
          tip_split_enabled: tipSplitEnabled,
          dining_enabled: diningEnabled,
          delivery_enabled: deliveryEnabled,
          catalog_mode: catalogMode,
        } as never,
        { onConflict: "tenant_id" },
      );
      if (error) throw error;
    },
    onSuccess: () => {
      toast({ title: "Guardado", variant: "success" });
      qc.invalidateQueries({ queryKey: ["pos-settings", tenantId] });
      // El POS lee los settings operativos (incl. la oferta de garantía H28):
      // refrescá para que el toggle impacte de inmediato al cobrar.
      qc.invalidateQueries({ queryKey: ["pos", "settings"] });
      // Refresca el tamaño de página que usan los listados paginados.
      qc.invalidateQueries({ queryKey: ["pos", "page-size"] });
      // El formulario de cliente lee qué campos son obligatorios (incl. el
      // documento obligatorio): refrescá su query para que tome el cambio.
      qc.invalidateQueries({ queryKey: ["customers", "required-fields"] });
      // Las flechas de precio vs catálogo leen el toggle: refrescá para que el
      // cambio (activar/desactivar) impacte de inmediato en Productos/Listas.
      qc.invalidateQueries({ queryKey: ["catalog", "hint-setting"] });
      // Modo gastronómico (H43): el nav del POS y la vista de Salón leen el flag.
      qc.invalidateQueries({ queryKey: ["dining", "enabled"] });
      // Delivery (H49): el nav del POS y la vista /delivery leen este flag.
      qc.invalidateQueries({ queryKey: ["delivery", "enabled"] });
      // ADR-116: menú, catálogo y POS leen el modo del catálogo.
      qc.invalidateQueries({ queryKey: CATALOG_MODE_KEY });
    },
    onError: (e) =>
      toast({
        title: "No se pudo guardar",
        description: (e as Error)?.message ?? String(e),
        variant: "error",
      }),
  });

  if (!ctx || ctx.role !== "owner") return null;

  return (
    <section className="space-y-4">
      {/* ===================== Vista: OPERACIÓN Y PRODUCTOS ===================== */}
      {view === "operacion" && (
        <>
          <CollapsibleGroup
            icon={Utensils}
            title="Modo de operación"
            open={openGroups.operacion ?? false}
            onToggle={() => toggleGroup("operacion")}
          >

      {/* Qué vende el negocio (ADR-116, FLAG-OPERATIVO): cambia el vocabulario
          del catálogo ("Productos" → "Servicios"), los campos del editor y la
          aclaración por renglón y el período del servicio en el POS. */}
      <Card>
        <CardContent className="p-5">
          <div className="flex items-center gap-2 font-semibold">
            <BriefcaseBusiness size={16} className="text-ninja-flameSoft" /> Qué vende el negocio
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Con servicios, el catálogo pasa a decir{" "}
            <span className="font-medium text-foreground">Servicios</span>, cada renglón de la venta admite una
            aclaración y la factura sale como servicios con el período facturado y el vencimiento del pago.
          </p>
          <div role="radiogroup" aria-label="Qué vende el negocio" className="mt-3 grid gap-2 sm:grid-cols-3">
            {CATALOG_MODES.map((m) => (
              <ChoiceCard
                key={m}
                indicator
                selected={catalogMode === m}
                onClick={() => setCatalogMode(m)}
                title={CATALOG_MODE_INFO[m].label}
                description={CATALOG_MODE_INFO[m].help}
              />
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Modo gastronómico (F13 · H43): habilita salones y mesas (vista de Salón).
          ADITIVO: con off, el POS mostrador queda idéntico. Con on, aparece la
          sección "Salón" en el menú y "Salones y mesas" en Configuración. */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <Utensils size={16} className="text-ninja-flameSoft" /> Modo gastronómico (mesas)
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Habilita la atención por mesas: salones, estado de cada mesa, pedido
              por mesa y cobro desde la cuenta. Aparece la sección{" "}
              <span className="font-medium text-foreground">Salón</span> en el menú
              y la gestión de salones en Configuración. El POS de mostrador no
              cambia.
            </p>
          </div>
          <Switch
            checked={diningEnabled}
            onCheckedChange={setDiningEnabled}
            label="Activar modo gastronómico (salones y mesas)"
          />
        </CardContent>
      </Card>

      {/* Delivery y take away (F13 · H49): habilita el tablero de pedidos con
          dirección, cadete y costo de envío. ADITIVO e INDEPENDIENTE de las
          mesas: puede ir sin modo gastronómico. Aparece la sección Delivery en
          el menú. El POS de mostrador no cambia. */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <Bike size={16} className="text-ninja-flameSoft" /> Delivery y take away
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Habilita el tablero de pedidos de delivery y take away: canal,
              cliente, dirección y referencia, horario prometido, cadete y costo
              de envío, con estados (recibido → preparando → en camino →
              entregado) y cobro desde el pedido. Aparece la sección{" "}
              <span className="font-medium text-foreground">Delivery</span> en el
              menú. No requiere mesas.
            </p>
          </div>
          <Switch
            checked={deliveryEnabled}
            onCheckedChange={setDeliveryEnabled}
            label="Activar delivery y take away (tablero de pedidos)"
          />
        </CardContent>
      </Card>

          </CollapsibleGroup>

          <CollapsibleGroup
            icon={Percent}
            title="Reglas de cobro"
            open={openGroups.cobro ?? false}
            onToggle={() => toggleGroup("cobro")}
          >

      {/* Descuento máximo por rol */}
      <Card>
        <CardContent className="p-5">
          <div className="flex items-center gap-2 font-semibold">
            <Percent size={16} className="text-ninja-flameSoft" /> Descuento máximo por rol
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Tope de % de descuento que cada rol puede aplicar al cobrar. El cajero
            no puede superarlo.
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            {ROLES.map((r) => (
              <label key={r.key} className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2">
                <span className="text-sm">{r.label}</span>
                <span className="flex items-center gap-1">
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="1"
                    value={maxDisc[r.key] ?? 0}
                    onChange={(e) =>
                      setMaxDisc((p) => ({ ...p, [r.key]: Number(e.target.value) }))
                    }
                    className={numCls}
                  />
                  <span className="text-sm text-muted-foreground">%</span>
                </span>
              </label>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Redondeo */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <CircleDollarSign size={16} className="text-ninja-flameSoft" /> Redondeo del total
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Redondea el total al múltiplo indicado. 0 = sin redondeo (ej. 10 → $1.237 cobra $1.240).
            </p>
          </div>
          <span className="flex items-center gap-1">
            <span className="text-sm text-muted-foreground">$</span>
            <input
              type="number"
              min="0"
              step="1"
              value={rounding}
              onChange={(e) => setRounding(Number(e.target.value) || 0)}
              className={numCls}
            />
          </span>
        </CardContent>
      </Card>

      {/* Cierre de caja */}
      <Card>
        <CardContent className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2 font-semibold">
                <Lock size={16} className="text-ninja-flameSoft" /> Motivo en el cierre de caja
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                Exige escribir un motivo al cerrar si la diferencia (faltante o
                sobrante) supera la tolerancia.
              </p>
            </div>
            <Switch
              checked={requireReason}
              onCheckedChange={setRequireReason}
              label="Exigir motivo en el cierre"
            />
          </div>
          {requireReason && (
            <div className="mt-3 flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Tolerancia $</span>
              <input
                type="number"
                min="0"
                step="1"
                value={tolerance}
                onChange={(e) => setTolerance(Number(e.target.value) || 0)}
                className={numCls}
              />
              <span className="text-xs text-muted-foreground">
                Diferencias hasta este monto no piden motivo.
              </span>
            </div>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <span className="text-sm text-muted-foreground">Redondeo en recibos de cuenta corriente $</span>
            <input
              type="number"
              min="0"
              max="1000"
              step="1"
              value={receiptTol}
              onChange={(e) => setReceiptTol(Number(e.target.value) || 0)}
              className={numCls}
              aria-label="Redondeo en recibos de cuenta corriente"
            />
            <span className="text-xs text-muted-foreground">
              Si los medios de un recibo no llegan justo a lo que se cancela, hasta este monto se registra como redondeo.
            </span>
          </div>
        </CardContent>
      </Card>

      {/* Oferta contextual de garantía extendida (H28): cuando el carrito tiene
          un producto con garantía de fábrica declarada, el POS ofrece solo los
          planes de garantía extendida aplicables (descartable, en un click). La
          prima entra como línea de la venta. Los planes se configuran en
          Configuración → Garantías. */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <ShieldCheck size={16} className="text-ninja-flameSoft" /> Ofrecer garantía extendida al cobrar
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Cuando hay un producto con garantía de fábrica en el carrito, el POS
              sugiere automáticamente los planes de garantía extendida para sumarlos
              en un click. El cajero puede descartarlo. Los planes se cargan en
              Configuración → Garantías.
            </p>
          </div>
          <Switch
            checked={offerWarranty}
            onCheckedChange={setOfferWarranty}
            label="Ofrecer garantía extendida automáticamente al cobrar productos con garantía"
          />
        </CardContent>
      </Card>

      {/* Voucher de tarjeta obligatorio (H27): cuando se cobra con débito o
          crédito, el POS pide lote, cupón y nº de autorización del voucher del
          POSNET. Quedan guardados junto al pago y visibles en el detalle de la
          venta. Por defecto desactivado. */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <CreditCard size={16} className="text-ninja-flameSoft" /> Voucher de tarjeta obligatorio
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Al cobrar con débito o crédito, pide el lote, el cupón y el nº de
              autorización del voucher del POSNET. Se guardan con la venta para
              conciliar contra la terminal. No cambia el total.
            </p>
            {/* ADR-054: el resto de los datos (últimos 4, formato, largo, por
                terminal) se configura en Tarjeta en posnet. */}
            <Link
              href={"/configuracion?seccion=posnet" as Route}
              className="mt-1.5 inline-block text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              Elegir qué datos se piden y su formato, por terminal
            </Link>
          </div>
          <Switch
            checked={requireCardVoucher}
            onCheckedChange={setRequireCardVoucher}
            label="Exigir lote, cupón y nº de autorización al cobrar con tarjeta"
          />
        </CardContent>
      </Card>

      {/* Venta libre (H36): habilita el botón de monto manual en el POS. El
          botón sólo lo ve owner/manager; este flag deja apagar la función por
          completo aun para roles habilitados. Default activado. */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <Banknote size={16} className="text-ninja-flameSoft" /> Monto libre en el POS
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Muestra en el POS el botón “Monto libre” para cobrar un monto manual
              con un concepto, sin producto del catálogo (no descuenta stock). Sólo
              lo ven el dueño y el encargado. Apagado, el botón desaparece y el
              servidor rechaza ventas de monto libre.
            </p>
          </div>
          <Switch
            checked={allowFreeSale}
            onCheckedChange={setAllowFreeSale}
            label="Monto libre en el POS"
          />
        </CardContent>
        {allowFreeSale && (
          <CardContent className="border-t border-border p-5 pt-4">
            <p className="text-sm text-muted-foreground">
              Tope por venta de montos manuales (también los turnos y las recompras que entran como monto). Vacío,
              sin tope. El servidor lo controla.
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {(
                [
                  { key: "manager", label: "Encargado" },
                  { key: "cashier", label: "Cajero" },
                ] as const
              ).map((r) => (
                <label
                  key={r.key}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2"
                >
                  <span className="text-sm">{r.label}</span>
                  <span className="flex items-center gap-1">
                    <span className="text-sm text-muted-foreground">$</span>
                    <input
                      type="number"
                      min="0"
                      step="100"
                      placeholder="Sin tope"
                      value={freeCap[r.key]}
                      onChange={(e) => setFreeCap((p) => ({ ...p, [r.key]: e.target.value }))}
                      className={numCls}
                    />
                  </span>
                </label>
              ))}
            </div>
          </CardContent>
        )}
      </Card>

      {/* Staff ve sólo lo suyo (H39): si está activo, un profesional/cajero ve
          únicamente su propia agenda y su productividad/comisión; el dueño ve
          todo. El match usuario↔profesional usa el usuario vinculado a cada
          profesional. Default desactivado (todos ven todo). */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <Users size={16} className="text-ninja-flameSoft" /> El staff ve sólo lo suyo
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Cada profesional/cajero ve únicamente su propia agenda y su
              productividad (servicios, comisión y propinas). El dueño sigue
              viendo a todo el equipo. Requiere vincular cada profesional con su
              usuario.
            </p>
          </div>
          <Switch
            checked={staffSeesOwnOnly}
            onCheckedChange={setStaffSeesOwnOnly}
            label="Cada profesional/cajero ve sólo su propia agenda y comisión"
          />
        </CardContent>
      </Card>

      {/* PRD-20 (ADR-333): FLAG-OPERATIVO. Mide segundos y toques por venta
          para saber si el cobro es rápido. Sin datos personales. Default
          activado; apagado, el servidor rechaza la medición. */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <Timer size={16} className="text-ninja-flameSoft" /> Medir la velocidad del cobro
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              El POS anota cuántos segundos y toques lleva cada venta, desde el
              primer producto hasta que queda registrada. No guarda quién cobró
              ni datos del cliente, y nunca demora el cobro. Sirve para ver si la
              caja es rápida.
            </p>
          </div>
          <Switch
            checked={measureSaleTiming}
            onCheckedChange={setMeasureSaleTiming}
            label="Medir segundos y toques por venta en el POS"
          />
        </CardContent>
      </Card>

      {/* PRD-25 (ADR-335): FLAG-OPERATIVO. Repartir la propina de una venta
          entre varios profesionales. Default apagado; apagado, el servidor
          rechaza el reparto. */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <Gift size={16} className="text-ninja-flameSoft" /> Repartir propinas entre profesionales
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Al cobrar, o después desde el detalle de la venta, la propina se
              puede repartir entre varios profesionales en partes iguales (al
              centavo) o con montos. La caja no cambia: sólo a quién se le
              cuenta en el reporte de productividad. El encargado puede
              repartir el día de la venta; el dueño, cualquier día.
            </p>
          </div>
          <Switch
            checked={tipSplitEnabled}
            onCheckedChange={setTipSplitEnabled}
            label="Repartir la propina de una venta entre varios profesionales"
          />
        </CardContent>
      </Card>

          </CollapsibleGroup>

          <CollapsibleGroup
            icon={PackageMinus}
            title="Productos"
            open={openGroups.productos ?? false}
            onToggle={() => toggleGroup("productos")}
          >

      {/* Venta en negativo */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <PackageMinus size={16} className="text-ninja-flameSoft" /> Vender sin stock
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Permite vender productos aunque el stock quede en negativo. Se puede
              forzar por producto en su ficha.
            </p>
          </div>
          <Switch
            checked={allowNeg}
            onCheckedChange={setAllowNeg}
            label="Permitir venta en negativo"
          />
        </CardContent>
      </Card>

      {/* SKU automático */}
      <Card>
        <CardContent className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2 font-semibold">
                <Barcode size={16} className="text-ninja-flameSoft" /> SKU automático
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                Si un producto se crea sin SKU, se genera solo con un prefijo + número.
              </p>
            </div>
            <Switch
              checked={skuAuto}
              onCheckedChange={setSkuAuto}
              label="SKU automático"
            />
          </div>
          {skuAuto && (
            <div className="mt-3 flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Prefijo</span>
              <input
                value={skuPrefix}
                onChange={(e) => setSkuPrefix(e.target.value)}
                placeholder="Ej. ART-"
                maxLength={12}
                className="h-9 w-40 rounded-md border border-input bg-background px-2 text-sm outline-none focus:border-ninja-flameSoft"
              />
              <span className="text-xs text-muted-foreground">
                → {(skuPrefix || "") + "00001"}
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      {/* PLU: código corto de 6 dígitos para tipear rápido en el POS. La
          generación del PLU en cada producto la resuelve otro flujo; acá solo se
          habilita y se elige el modo. */}
      <Card>
        <CardContent className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2 font-semibold">
                <ScanLine size={16} className="text-ninja-flameSoft" /> Usar PLU
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                Código corto de 6 dígitos para tipear rápido un producto en el POS,
                sin escanear ni buscar por nombre.
              </p>
            </div>
            <Switch
              checked={pluEnabled}
              onCheckedChange={setPluEnabled}
              label="Usar PLU (código corto de 6 dígitos para tipear rápido en el POS)"
            />
          </div>
          {pluEnabled && (
            <div className="mt-3">
              <div className="mb-1.5 text-sm text-muted-foreground">Modo de generación</div>
              <div className="grid gap-2 sm:grid-cols-2">
                {(
                  [
                    {
                      value: "random" as PluMode,
                      label: "Aleatorio",
                      hint: "Asigna un número de 6 dígitos al azar (no consecutivo).",
                    },
                    {
                      value: "incremental" as PluMode,
                      label: "Incremental",
                      hint: "Asigna el siguiente número disponible, de forma correlativa.",
                    },
                  ]
                ).map((m) => {
                  const active = pluMode === m.value;
                  return (
                    <button
                      key={m.value}
                      type="button"
                      onClick={() => setPluMode(m.value)}
                      className={
                        active
                          ? "flex items-start gap-2.5 rounded-lg border choice-on px-3 py-2.5 text-left"
                          : "flex items-start gap-2.5 rounded-lg border border-border px-3 py-2.5 text-left transition hover:bg-muted"
                      }
                    >
                      <ChoiceDot selected={active} className="mt-0.5" />
                      <span className="min-w-0">
                        <span className="block text-sm font-medium">{m.label}</span>
                        <span className="mt-0.5 block text-xs text-muted-foreground">{m.hint}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Sugerencias de precio vs catálogo de referencia. SÓLO se muestra si el
          tenant compró/recibió un catálogo. Al activarse, en Productos y en las
          listas de precios aparecen flechas (verde = más barato, roja = más
          caro) comparando contra el precio de mercado. Es orientativo. */}
      {hasCatalog && (
        <Card id="referencia-mercado">
          <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
            <div>
              <div className="flex items-center gap-2 font-semibold">
                <TrendingUp size={16} className="text-ninja-flameSoft" /> Mostrar precios de referencia del mercado en productos
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                En la ficha de cada producto, en Productos, en las listas de
                precios y al importar del catálogo: a cuánto lo venden las
                tiendas y vendedores de tus catálogos y si tu precio está por
                debajo, en rango o por encima. Información orientativa de
                mercado, no vinculante. Apagado, no se muestra en ningún lado.
              </p>
            </div>
            <Switch
              checked={showCatalogPriceHints}
              onCheckedChange={setShowCatalogPriceHints}
              label="Mostrar precios de referencia del mercado en productos"
            />
          </CardContent>
        </Card>
      )}

          </CollapsibleGroup>

          <CollapsibleGroup
            icon={Hash}
            title="Comprobante y listados"
            open={openGroups.comprobante ?? false}
            onToggle={() => toggleGroup("comprobante")}
          >

      {/* Numeración del comprobante */}
      <Card>
        <CardContent className="p-5">
          <div className="flex items-center gap-2 font-semibold">
            <Hash size={16} className="text-ninja-flameSoft" /> Numeración del comprobante
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Personalizá cómo se ve el N° de venta. El correlativo interno no cambia.
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">Prefijo</span>
              <input
                value={salePrefix}
                onChange={(e) => setSalePrefix(e.target.value)}
                placeholder="Ej. NINJA-"
                maxLength={12}
                className="h-9 w-40 rounded-md border border-input bg-background px-2 text-sm outline-none focus:border-ninja-flameSoft"
              />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">Ceros (padding)</span>
              <input
                type="number"
                min={0}
                max={12}
                value={salePad}
                onChange={(e) => setSalePad(Number(e.target.value) || 0)}
                className={numCls}
              />
            </label>
            <span className="text-sm text-muted-foreground">
              Vista previa:{" "}
              <span className="font-mono font-semibold text-foreground">
                {formatSaleNumber(42, { prefix: salePrefix, pad: salePad })}
              </span>
            </span>
          </div>
        </CardContent>
      </Card>

      {/* Tamaño de página de los listados */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <Rows3 size={16} className="text-ninja-flameSoft" /> Filas por página
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Cuántas filas se muestran por página en los listados (ventas,
              productos, clientes). Entre {PAGE_SIZE_MIN} y {PAGE_SIZE_MAX}.
            </p>
          </div>
          <span className="flex items-center gap-1">
            <input
              type="number"
              min={PAGE_SIZE_MIN}
              max={PAGE_SIZE_MAX}
              step="1"
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value) || PAGE_SIZE_DEFAULT)}
              onBlur={() => setPageSize((v) => clampPageSize(v))}
              className={numCls}
            />
            <span className="text-sm text-muted-foreground">filas</span>
          </span>
        </CardContent>
      </Card>
          </CollapsibleGroup>
        </>
      )}

      {/* ========================= Vista: DATOS DEL CLIENTE ========================= */}
      {view === "clientes" && (
        <>
      {/* Requerir cliente */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <UserCheck size={16} className="text-ninja-flameSoft" /> Requerir cliente al cobrar
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Obliga a elegir un cliente antes de cobrar (no permite “consumidor final”).
            </p>
          </div>
          <Switch
            checked={requireCustomer}
            onCheckedChange={setRequireCustomer}
            label="Requerir cliente"
          />
        </CardContent>
      </Card>

      {/* Documento obligatorio: si está activo, el formulario de alta de cliente
          exige tipo + número de documento. Default activado. */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <IdCard size={16} className="text-ninja-flameSoft" /> Documento obligatorio
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Al crear o editar un cliente, exige el tipo y el número de documento.
              Recomendado para emitir comprobantes válidos.
            </p>
          </div>
          <Switch
            checked={requireCustomerDoc}
            onCheckedChange={setRequireCustomerDoc}
            label="Exigir tipo y número de documento al dar de alta un cliente"
          />
        </CardContent>
      </Card>

      {/* Datos obligatorios del cliente */}
      <Card>
        <CardContent className="p-5">
          <div className="flex items-center gap-2 font-semibold">
            <ClipboardCheck size={16} className="text-ninja-flameSoft" /> Otros datos obligatorios del cliente
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Campos extra que se exigen al crear o editar un cliente. El nombre
            siempre es obligatorio. Por defecto no se exige nada.
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {CUSTOMER_FIELDS.map((f) => (
              <label
                key={f.key}
                className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2"
              >
                <span className="text-sm">{f.label}</span>
                <Switch
                  checked={Boolean(customerReq[f.key])}
                  onCheckedChange={(v) =>
                    setCustomerReq((p) => ({ ...p, [f.key]: v }))
                  }
                  label={`Exigir ${f.label}`}
                />
              </label>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* El plazo de cuenta corriente se movió a Configuración → Cuenta corriente
          (Cuenta corriente v2: plazos, cuotas, punitorios, bloqueo). */}

      {/* Comprobante por email automático */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <Mail size={16} className="text-ninja-flameSoft" /> Comprobante por email automático
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Al completar una venta, envía el comprobante por email si el cliente
              tiene un email cargado en su ficha.
            </p>
          </div>
          <Switch
            checked={autoEmailReceipt}
            onCheckedChange={setAutoEmailReceipt}
            label="Enviar comprobante por email automáticamente (si el cliente tiene email)"
          />
        </CardContent>
      </Card>
        </>
      )}

      {/* Barra de guardado STICKY: queda fija al fondo de la sección mientras se
          scrollea, así "Guardar cambios" siempre está accesible (con la página
          larga el botón quedaba al final y el usuario no lo encontraba). El pb
          extra deja aire para la burbuja IA en mobile sin que la tape. */}
      <div className="sticky bottom-0 z-20 -mx-1 mt-2 flex items-center justify-end gap-3 border-t border-border bg-background/95 px-1 py-3 pr-20 backdrop-blur supports-[backdrop-filter]:bg-background/80 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pr-1">
        <Button loading={save.isPending} onClick={() => save.mutate()}>
          Guardar cambios
        </Button>
      </div>
    </section>
  );
}

// Grupo colapsable (acordeón) de la vista "operacion". El click en el encabezado
// expande/colapsa sus Cards. El cuerpo NO se desmonta al colapsar: se oculta con
// `hidden` para preservar el estado de los inputs y no romper el guardado.
function CollapsibleGroup({
  icon: Icon,
  title,
  open,
  onToggle,
  children,
}: {
  icon: React.ElementType;
  title: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={
          "flex h-12 w-full items-center gap-2.5 rounded-lg border border-border px-4 text-left text-sm font-semibold text-foreground transition hover:bg-muted " +
          (open ? "bg-muted/60" : "bg-card")
        }
      >
        <Icon size={16} className="shrink-0 text-ninja-flameSoft" />
        <span className="flex-1">{title}</span>
        <ChevronDown
          size={16}
          className={
            "shrink-0 text-muted-foreground transition-transform " +
            (open ? "rotate-180" : "")
          }
        />
      </button>
      <div className={open ? "mt-3 space-y-4" : "hidden"}>{children}</div>
    </div>
  );
}

function clampPct(v: number | undefined) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

function clampPageSize(v: number | undefined) {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return PAGE_SIZE_DEFAULT;
  return Math.min(PAGE_SIZE_MAX, Math.max(PAGE_SIZE_MIN, n));
}
