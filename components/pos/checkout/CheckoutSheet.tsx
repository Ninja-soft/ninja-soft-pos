"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  Eraser,
  HandCoins,
  Gift,
  Link2,
  Lock,
  Pause,
  QrCode,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  UserRound,
} from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { Segmented } from "@/components/ui/Segmented";
import { Spinner } from "@/components/ui/Spinner";
import { cn } from "@/lib/utils/cn";
import {
  checkoutTotals,
  defaultKeypadField,
  keypadFieldFor,
  quickCashAmounts,
  round2,
  settleLine,
  splitRemainder,
  splitShare,
  tipFromPercent,
  tipMethodFor,
  type KeypadField,
} from "@/lib/pos/checkoutMath";
import {
  checkoutSections,
  groupTenders,
  normalizeTenderId,
  type ResolvedTender,
  type SaleMethod,
  type TenderPrefs,
} from "@/lib/pos/tenders";
import { PRESET_DEFAULTS, type CheckoutPrefs } from "@/lib/pos/layout";
import {
  availableCardBrands,
  cardBrandByKey,
  cardBrandLogo,
  cardLogoKey,
  plansForCard,
  type CardKind,
} from "@/lib/pos/cardBrands";
import { Keypad, applyKey, keypadNumber, type KeypadKey } from "../ui/Keypad";
import { PosSheet } from "../ui/PosSheet";
import { TenderLogo, tenderColorIcon, tenderFallback, tenderGlyph } from "../ui/TenderLogo";
import { POS_CTA, money } from "../ui/posStyles";
import { TenderPicker, type TenderPickerVariant } from "./TenderPicker";
import { WarrantyOptionCards } from "../WarrantyOptionCards";
import { pickOption, type WarrantyTarget } from "@/lib/warranty/pos";
import { CardWizard, EMPTY_VOUCHER, PlanChip, VoucherFields, type CardStep } from "./CardWizard";
import { Select } from "@/components/ui/Select";
import { bankBySlug } from "@/lib/payments/banks";
import type { PromoPayment } from "@/lib/promotions/engine";
import { IntegratedCardPanel } from "./IntegratedCardPanel";
import { acquirerOfProvider, plansForAcquirer, type AcquirerDef } from "@/lib/payments/acquirers";
import {
  askedFields,
  effectiveRules,
  voucherErrors,
  type CardVoucherRules,
  type VoucherFieldKey,
} from "@/lib/payments/voucherRules";
import { choosablePlans, ctaNext, initialStep } from "@/lib/pos/posnetWizard";
import { TransferPanel } from "./TransferPanel";
import { useSalePerceptions } from "@/modules/tax/hooks";
import type { PreviewItem } from "@/modules/tax/api";
import { TransferAutoDetect } from "./TransferAutoDetect";
import { ChequeFields, EMPTY_CHEQUE, UsdFields, type ChequeDraft } from "./ChequeUsdFields";
import { formatUsd, settleUsd, type UsdQuote } from "@/lib/pos/usd";
import { isValidCuit, normalizeDigits } from "@/lib/tax/catalog";
import { CheckoutTabBar, CheckoutTabsProvider, useCheckoutTabsState } from "./CheckoutTabs";
import { depositToApply } from "@/modules/agenda/deposits";
import { TipSplitEditor } from "@/components/sales/TipSplitEditor";
import { Checkbox } from "@/components/ui/Checkbox";
import { draftToParts, emptyTipSplitDraft, type TipSplitDraft } from "@/lib/tips/saleTipSplit";
import { displayDataOf, isMpCvuAccount, type TransferAccount } from "@/lib/payments/transfer";
import type { DisplayTransfer } from "@/lib/pos/customerDisplay";
import type {
  AccountPayRequest,
  AccountPayState,
  CheckoutPayment,
  CheckoutSnapshot,
  PaidLine,
  SheetPauseOptions,
  ElectronicParkInput,
  ElectronicRequest,
  ElectronicResult,
  SheetParkOptions,
  PaymentExtra,
  Promo,
  SplitItem,
  TerminalChargeRequest,
  TerminalChargeResult,
} from "./types";

// Plan de cuotas mínimo que necesita la hoja (subset de PaymentPlan).
export interface CheckoutPlan {
  id: string;
  label: string;
  base: string | null;
  /** Entidad (payment_plans.brand): su logo va en el chip. null = aplica a todas. */
  brand?: string | null;
  installments: number | null;
  surcharge_pct: number | string | null;
  /** Medio del plan (payment_plans.provider_key): define el n° de comercio. */
  provider_key?: string | null;
}
export interface CheckoutProfessional {
  id: string;
  name: string;
  commission_pct: number | string | null;
}

/** Transferencia (ADR-055): cuentas de la caja y si se muestra la pantalla. */
export interface TransferCheckout {
  showScreen: boolean;
  requireReference: boolean;
  /** Cuentas visibles en la caja; la primera es la por defecto. */
  accounts: TransferAccount[];
  defaultAccountId: string | null;
  /** Publica los datos en la pantalla del cliente (null = nada que mostrar). */
  onDisplay?: (t: DisplayTransfer | null) => void;
  /**
   * Detección automática de transferencias de Mercado Pago (ADR-061): plan
   * con transferencia_auto_mp, sucursal y caja del POS.
   */
  autoDetect?: { enabled: boolean; storeId: string | null; registerId: string | null } | null;
}

export interface CheckoutSheetProps {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** Total del carrito SIN redondear (subtotal - descuentos - promo - cupón). */
  base: number;
  rounding: number;
  /**
   * Costo de envío de un pedido de delivery (H49). create_sale lo suma como
   * renglón después del redondeo. Nunca convive con `shippingFee`: el reparto
   * de entregas no corre en un pedido de delivery. En pantalla los dos son el
   * mismo renglón "Envío" (ADR-149, A15).
   */
  deliveryFee?: number;
  cartPromo?: Promo | null;
  promoForMethod?: (method: string) => Promo | null;
  /**
   * Promos según los pagos (medio, marca de tarjeta y banco), con el mismo
   * motor que create_sale (ADR-074). Si falta, se usa promoForMethod.
   */
  promoForPayments?: (pays: PromoPayment[]) => Promo | null;
  /** Bancos (slug) que piden las promos activas: el cobro con tarjeta los ofrece. */
  promoBanks?: string[];
  tenders: ResolvedTender[];
  prefs?: TenderPrefs;
  initialTenderId?: string | null;
  cardPlans: CheckoutPlan[];
  /**
   * N° de comercio para la marca, el medio del plan y el adquirente de la
   * terminal (null = sin cargar).
   */
  merchantNumberFor?: (brand: string | null, providerKey: string | null, acquirer?: string | null) => string | null;
  /** Adquirentes que ofrece la Tarjeta en posnet (ADR-054). */
  posnetAcquirers?: AcquirerDef[];
  /** Último adquirente usado en esta caja (se preselecciona). */
  rememberedAcquirer?: string | null;
  /** Avisa el adquirente elegido para recordarlo en la caja. */
  onAcquirerUsed?: (key: string) => void;
  /** Reglas del cupón efectivas de la sucursal y caja (pos_settings.card_voucher_rules). */
  voucherRules?: CardVoucherRules | null;
  initialWarrantyId?: string;
  /**
   * ADR-096 / ADR-139: líneas del carrito con garantías disponibles, cada una
   * con sus opciones y el precio calculado (el mismo que valida el servidor).
   * La garantía queda enlazada a la línea elegida.
   */
  warrantyTargets?: WarrantyTarget[];
  professionals: CheckoutProfessional[];
  /** PRD-25 (ADR-335): pos_settings.tip_split_enabled — "Repartir propina". */
  tipSplitEnabled?: boolean;
  voucherRequired: boolean;
  storeCreditBalance: number;
  splitItems: SplitItem[];
  tipPresets: number[];
  quickCash: number[];
  keypad?: boolean;
  /** Diseño de la hoja (pos_layout.checkout). */
  checkout?: CheckoutPrefs;
  loading: boolean;
  style?: CSSProperties;
  onConfirm: (
    payments: CheckoutPayment[],
    extras: PaymentExtra[],
    change: number,
    appliedPromo: Promo | null,
  ) => void;
  renderElectronic: (req: ElectronicRequest) => React.ReactNode;
  /**
   * Panel de cuenta corriente v2 (saldo, disponible, vencido, cuotas y
   * autorización por mora / límite). Lo provee CheckoutSheetConnected; sin él
   * la cuenta corriente se registra como un pago simple.
   */
  renderAccount?: (req: AccountPayRequest) => React.ReactNode;
  /** Cobros en espera (ADR-048): dejar el QR / link esperando el pago. */
  park?: SheetParkOptions | null;
  /** Transferencia con cuentas y pantalla (ADR-055). Sin esto, se registra directo. */
  transfer?: TransferCheckout | null;
  /**
   * Terminal integrada (ADR-053): cobro con la terminal de la caja del tender
   * "card:terminal". Lo provee CheckoutSheetConnected.
   */
  renderTerminal?: (req: TerminalChargeRequest) => React.ReactNode;
  /**
   * Percepciones (ADR-068): ítems del carrito y cliente para sale_tax_preview.
   * Sólo consulta si el negocio es agente y hay cliente; el total a cobrar las
   * suma después del redondeo, igual que create_sale.
   */
  taxPreview?: { items: PreviewItem[]; customerId: string | null } | null;
  /**
   * Seña del turno que se cobra (ADR-088): entra como primer pago fijo
   * (método 'sena', hasta el total). create_sale exige exactamente ese monto.
   */
  prepaid?: { amount: number; label: string; detail?: string } | null;
  /**
   * PRD-14 (ADR-304): "Reservar con seña" debajo del CTA. Abre el modal de la
   * reserva (el POS cierra la hoja). `locked` = el plan no incluye
   * senas_venta (el POS muestra el upgrade); `blockedReason` = por qué no se
   * puede ahora (sin conexión, otro origen...).
   */
  reserve?: { onReserve: () => void; locked: boolean; blockedReason: string | null } | null;
  /** Pausar la venta (y Limpiar) desde la hoja (ADR-106). */
  pause?: SheetPauseOptions | null;
  /**
   * Pestaña "Ítems": las líneas de la venta para corregir cantidad, precio o
   * quitar, y el comentario por renglón que sale en el comprobante. Va antes
   * del cliente; el total (`base`) llega ya recalculado.
   */
  itemsSlot?: React.ReactNode;
  /** Comprobante de la venta y "Cambiar tipo" (ADR-133). Lo provee CheckoutSheetConnected. */
  fiscalSlot?: React.ReactNode;
  /**
   * ADR-155: lo que impide cobrar todavía (p. ej. "Elegí Factura o Sólo
   * ticket" en el modo Preguntar). Se muestra en el botón y no deja empezar
   * ningún cobro (tampoco QR, Point ni terminal).
   */
  commitBlocker?: string | null;
  /** Entrega de la venta (ADR-146): bloque plegable debajo del cliente. */
  deliverySlot?: React.ReactNode;
  /**
   * Costo de envío de la entrega (ADR-146). Ya viene sumado en `base` (va
   * como renglón de la venta, antes del redondeo); acá sólo se muestra.
   */
  shippingFee?: number;
  /** Estado de la hoja a restaurar al abrir (venta pausada que se retoma). */
  restore?: CheckoutSnapshot | null;
  /** El POS llama acá para pausar con el atajo de teclado. */
  pauseRef?: React.MutableRefObject<(() => void) | null>;
  /** El POS llama acá para limpiar con el atajo de teclado. */
  clearRef?: React.MutableRefObject<(() => void) | null>;
  /** H160: cotización del dólar del día para el cobro en dólares. */
  usdQuote?: UsdQuote | null;
}

const PLAN_BASE: Record<string, string> = { debit: "debito", credit: "credito" };
const DEFAULT_CHECKOUT = PRESET_DEFAULTS.mostrador.checkout;
const LABEL = "block text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground";
const INPUT =
  "rounded-lg border border-border bg-background text-foreground outline-none transition placeholder:text-muted-foreground focus:border-ring focus-visible:ring-2 focus-visible:ring-ring/40";
const PILL =
  "inline-flex h-9 items-center rounded-lg px-3 text-[13px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const PILL_IDLE = "border border-border bg-card text-muted-foreground hover:text-foreground";
const SPLITS = [
  { n: 2, label: "½" },
  { n: 3, label: "⅓" },
  { n: 4, label: "¼" },
];
let keySeq = 0;
const NO_ACQUIRERS: AcquirerDef[] = [];
const NO_TARGETS: WarrantyTarget[] = [];

export function CheckoutSheet(props: CheckoutSheetProps) {
  const {
    open,
    onOpenChange,
    base,
    rounding,
    deliveryFee = 0,
    cartPromo = null,
    promoForMethod,
    promoForPayments,
    promoBanks = [],
    tenders,
    prefs,
    initialTenderId,
    cardPlans,
    merchantNumberFor,
    posnetAcquirers = NO_ACQUIRERS,
    rememberedAcquirer = null,
    onAcquirerUsed,
    voucherRules = null,
    initialWarrantyId = "",
    warrantyTargets = NO_TARGETS,
    professionals,
    tipSplitEnabled = false,
    voucherRequired,
    storeCreditBalance,
    splitItems,
    tipPresets,
    quickCash,
    keypad,
    checkout = DEFAULT_CHECKOUT,
    loading,
    style,
    onConfirm,
    renderElectronic,
    renderAccount,
    park,
    transfer = null,
    renderTerminal,
    taxPreview = null,
    prepaid = null,
    reserve = null,
    pause = null,
    itemsSlot = null,
    fiscalSlot = null,
    commitBlocker = null,
    deliverySlot = null,
    shippingFee = 0,
    restore = null,
    pauseRef,
    clearRef,
    usdQuote = null,
  } = props;

  // ADR-068: percepciones de la venta (se recalculan con el total sin ellas).
  const [perc, setPerc] = useState(0);
  // ADR-157: pestañas Pago / Cliente / Envío.
  const tabsState = useCheckoutTabsState();
  const setSheetTab = tabsState.setTab;

  const [lines, setLines] = useState<PaidLine[]>([]);
  // Cuenta corriente: una sola línea por venta (el cargo, sus cuotas y el token
  // de autorización de un solo uso van en ese único pago; ver ADR-037).
  const hasAccountLine = lines.some((l) => l.method === "account");
  const usable = useMemo(
    () => (hasAccountLine ? tenders.filter((t) => t.flow !== "account") : tenders),
    [tenders, hasAccountLine],
  );
  // PAY-18: respaldo sugerido tras la caída de un proveedor (config.fallback
  // del medio). Sólo lo pone primero: el cajero lo elige, nunca se cobra solo.
  const [suggestedId, setSuggestedId] = useState<string | null>(null);
  // Selector: favoritos arriba y grupos ocultos fuera (pos_layout.checkout).
  const sections = useMemo(
    () =>
      checkoutSections(usable, prefs, {
        favorites: checkout.favorites,
        hiddenGroups: checkout.hiddenGroups,
        suggested: suggestedId,
      }),
    [usable, prefs, checkout.favorites, checkout.hiddenGroups, suggestedId],
  );
  // Todos los medios usables (también los de grupos ocultos: un medio fijado
  // en el carrito abre la hoja aunque su grupo no se muestre en el selector).
  const visible = useMemo(() => groupTenders(usable, prefs).flatMap((s) => s.tenders), [usable, prefs]);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [view, setView] = useState<"tenders" | "editor">("tenders");
  const [portionStr, setPortionStr] = useState("");
  const [receivedStr, setReceivedStr] = useState("");
  // Campo que escribe el teclado (monto con este medio o, en efectivo, recibido).
  const [keypadChoice, setKeypadChoice] = useState<KeypadField>("received");
  const [cardKind, setCardKind] = useState<CardKind>("debit");
  // Tarjeta en posnet: adquirente de la terminal, entidad elegida y paso del
  // asistente (1 terminal, 2 entidad, 3 tipo y cuotas, 4 datos del cupón).
  const [cardAcq, setCardAcq] = useState<string | null>(null);
  const [cardBrand, setCardBrand] = useState<string | null>(null);
  // Banco emisor de la tarjeta: sólo se pide si una promo activa lo usa.
  const [cardBank, setCardBank] = useState<string | null>(null);
  const [cardStep, setCardStep] = useState<CardStep>(1);
  const [planId, setPlanId] = useState("");
  const [voucher, setVoucher] = useState(EMPTY_VOUCHER);
  // Número de operación (Directo, transferencia): viaja como reference del pago.
  const [opRef, setOpRef] = useState("");
  // H160: cheque o e-cheq (a la cartera) y dólares recibidos.
  const [cheque, setCheque] = useState<ChequeDraft>(EMPTY_CHEQUE);
  const [usdStr, setUsdStr] = useState("");
  // ADR-061: n° de operación de la transferencia detectada que hay que confirmar.
  const [autoCommitRef, setAutoCommitRef] = useState<string | null>(null);
  // Cuenta donde transfiere el cliente (ADR-055).
  const [transferAccId, setTransferAccId] = useState<string | null>(null);
  const [itemsOpen, setItemsOpen] = useState(false);
  const [pickedItems, setPickedItems] = useState<string[]>([]);
  const [tipPct, setTipPct] = useState<number | null>(null);
  const [tipCustom, setTipCustom] = useState("");
  const [warrantyId, setWarrantyId] = useState("");
  const [warrantyLineId, setWarrantyLineId] = useState("");
  const [professionalId, setProfessionalId] = useState("");
  // PRD-25: reparto de la propina (se guarda después de la venta).
  const [tipSplitOn, setTipSplitOn] = useState(false);
  const [tipSplitDraft, setTipSplitDraft] = useState<TipSplitDraft>(emptyTipSplitDraft);
  const [extrasOpen, setExtrasOpen] = useState(false);
  const [electronic, setElectronic] = useState<{ tender: ResolvedTender; amount: number } | null>(null);
  // Cobro en curso con la terminal integrada (ADR-053): monto y recargo
  // congelados al mandar.
  const [terminalCharge, setTerminalCharge] = useState<{
    tender: ResolvedTender;
    amount: number;
    installments: number | null;
    kind: CardKind;
    brand: string | null;
    surcharge: number;
    surchargeName: string;
    planLabel: string | null;
  } | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  // ADR-106: por qué no se pudo pausar (cobro en la terminal o el Point en curso).
  const [pauseNotice, setPauseNotice] = useState<string | null>(null);
  // "Pausar" del modal del QR (entrega el intent vivo).
  const qrPauseRef = useRef<(() => void) | null>(null);
  // Estado del panel de cuenta corriente (reference JSON con cuotas / override y
  // si el cargo está bloqueado). Arranca bloqueado hasta que el panel lea la cuenta.
  const [accountPay, setAccountPay] = useState<AccountPayState>({ reference: undefined, blocked: true });
  const onAccountChange = useCallback((st: AccountPayState) => setAccountPay(st), []);
  const editorRef = useRef<HTMLDivElement>(null);

  // Adquirente a preseleccionar: el último de la caja si sigue disponible; si
  // hay uno solo, ese (ADR-054).
  const presetAcquirer = (): string | null => {
    if (rememberedAcquirer && posnetAcquirers.some((a) => a.key === rememberedAcquirer)) return rememberedAcquirer;
    return posnetAcquirers.length === 1 ? posnetAcquirers[0]!.key : null;
  };

  // Reset al abrir (la hoja queda montada entre ventas).
  useEffect(() => {
    if (!open) return;
    const initialId = initialTenderId ? normalizeTenderId(initialTenderId) : null;
    const initial =
      (initialId && visible.find((t) => t.id === initialId)) ||
      visible.find((t) => t.id === "cash") ||
      visible[0] ||
      null;
    // ADR-088: la seña del turno ya cobrada va como pago fijo (no se quita).
    const prepaidAmount =
      prepaid && prepaid.amount > 0
        ? depositToApply(prepaid.amount, checkoutTotals({ base, rounding, deliveryFee, lines: [] }).grandTotal)
        : 0;
    // ADR-106: venta pausada que se retoma: vuelven sus pagos y extras.
    const restored = restore?.lines ?? [];
    setLines(
      restored.length > 0
        ? restored
        : prepaidAmount > 0
        ? [
            {
              key: "sena",
              tenderId: "sena",
              title: prepaid?.label ?? "Seña",
              detail: prepaid?.detail ?? "Cobrada al reservar el turno",
              logo: null,
              method: "sena",
              amount: prepaidAmount,
              surcharge: 0,
              surchargeItems: [],
              locked: true,
              promoEligible: true,
            },
          ]
        : [],
    );
    setActiveId(initial?.id ?? null);
    setView(initialTenderId && initial ? "editor" : "tenders");
    setPortionStr("");
    setReceivedStr("");
    setKeypadChoice(defaultKeypadField(initial?.flow));
    setCardKind("debit");
    setCardAcq(presetAcquirer());
    setCardBrand(null);
    setCardBank(null);
    setCardStep(initialStep(presetAcquirer()));
    setPlanId("");
    setVoucher(EMPTY_VOUCHER);
    setItemsOpen(false);
    setPickedItems([]);
    setTipPct(restore?.tipPct ?? null);
    setTipCustom(restore?.tipCustom ?? "");
    setWarrantyId(restore?.warrantyId || initialWarrantyId);
    setWarrantyLineId(restore?.warrantyLineId ?? "");
    setProfessionalId(restore?.professionalId ?? "");
    setTipSplitOn(false);
    setTipSplitDraft(emptyTipSplitDraft());
    setExtrasOpen(Boolean(restore?.warrantyId || initialWarrantyId || restore?.tipPct != null || restore?.tipCustom || restore?.professionalId));
    setPauseNotice(null);
    setElectronic(null);
    setSuggestedId(null);
    setTerminalCharge(null);
    setConfirmLeave(false);
    setTransferAccId(transfer?.defaultAccountId ?? null);
    setPerc(0);
    setSheetTab("pago");
    // Sólo al abrir: no re-resetear si cambian los tenders mientras se cobra.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const active = visible.find((t) => t.id === activeId) ?? null;

  // Método efectivo del tender activo (tarjeta/terminal: según el switch).
  const isCard = active?.flow === "card" || active?.flow === "terminal";
  // Tarjeta en terminal integrada (ADR-053): mismo flujo "card" con terminal.
  const integrated = active?.flow === "card" && active.integrated ? active.integrated : null;
  const isPosnet = active?.flow === "card" && !integrated;
  const activeMethod: SaleMethod | null = active ? (isCard ? cardKind : active.method) : null;

  // ── Promo por pago (ADR-074): todos los pagos deben cumplir la condición ─────
  const pfp = useCallback(
    (pays: PromoPayment[]): Promo | null =>
      promoForPayments
        ? promoForPayments(pays)
        : pays.length === 1 && promoForMethod
          ? promoForMethod(pays[0]!.method)
          : cartPromo,
    [promoForPayments, promoForMethod, cartPromo],
  );
  const pfm = useCallback((m: string): Promo | null => pfp([{ method: m }]), [pfp]);

  // ADR-139: el precio sale de la línea que cubre (% de su precio, mínimo,
  // máximo y redondeo del tipo); create_sale lo vuelve a calcular.
  const wpick = pickOption(warrantyTargets, warrantyLineId, warrantyId);
  const wTarget = warrantyTargets.find((t) => t.lineId === warrantyLineId) ?? warrantyTargets[0] ?? null;
  const warranty = wpick?.option.total ?? 0;

  const totalsFor = useCallback(
    (ls: PaidLine[], promo: Promo | null, tip: number) =>
      checkoutTotals({
        base,
        rounding,
        deliveryFee,
        promoExtra: Math.max(0, (promo?.discount ?? 0) - (cartPromo?.discount ?? 0)),
        warranty,
        tip,
        perceptions: perc,
        lines: ls,
      }),
    [base, rounding, deliveryFee, cartPromo, warranty, perc],
  );

  const promoFor = useCallback(
    (ls: PaidLine[], method: SaleMethod | null, tip: number, typed?: number | null): Promo | null => {
      if (ls.length === 0) {
        if (!method || active?.flow === "point") return cartPromo;
        const p = pfp([
          {
            method,
            cardBrand: isPosnet ? (cardBrandByKey(cardBrand)?.label ?? null) : null,
            bank: isPosnet ? cardBank : null,
          },
        ]);
        // Un primer pago parcial no lleva la promo por medio (sólo aplica si
        // se paga TODO con ese medio).
        if (typed != null && typed < totalsFor(ls, p, tip).grandTotal - 0.005) return cartPromo;
        return p;
      }
      // Todos los pagos cuentan (como en create_sale). Un pago que no se pudo
      // evaluar (Point) deja sólo las promos sin condición de cobro.
      if (ls.every((l) => l.promoEligible)) {
        const p = pfp(
          ls.map((l) => ({
            method: l.method,
            cardBrand: l.card_voucher?.marca ?? null,
            bank: l.card_voucher?.banco ?? null,
          })),
        );
        if (totalsFor(ls, p, tip).settled) return p;
      }
      return cartPromo;
    },
    [pfp, cartPromo, totalsFor, active?.flow, isPosnet, cardBrand, cardBank],
  );

  // Propina: % sobre el total de productos (sin propina) o monto libre.
  const tipFor = useCallback(
    (ls: PaidLine[], method: SaleMethod | null) => {
      if (tipPct == null) return Math.max(0, Number(tipCustom) || 0);
      const t0 = totalsFor(ls, promoFor(ls, method, 0), 0);
      return tipFromPercent(t0.productsTotal, tipPct);
    },
    [tipPct, tipCustom, totalsFor, promoFor],
  );

  const typedPortion = portionStr.trim() === "" ? null : keypadNumber(portionStr);
  const tip = tipFor(lines, activeMethod);
  const promo = promoFor(lines, activeMethod, tip, typedPortion);
  const totals = totalsFor(lines, promo, tip);
  const remaining = Math.max(0, totals.remaining);
  const promoExtra = Math.max(0, (promo?.discount ?? 0) - (cartPromo?.discount ?? 0));

  // Mismos ítems que viajan a create_sale: el carrito más la garantía y los
  // recargos como ítems sin producto (van a la alícuota del negocio).
  const taxItems = useMemo<PreviewItem[]>(() => {
    if (!taxPreview) return [];
    const extra: PreviewItem[] = [];
    if (warranty > 0) extra.push({ product_id: null, quantity: 1, unit_price: warranty });
    for (const l of lines) {
      for (const it of l.surchargeItems) extra.push({ product_id: null, quantity: 1, unit_price: it.amount });
    }
    return [...taxPreview.items, ...extra];
  }, [taxPreview, warranty, lines]);
  const percQ = useSalePerceptions({
    items: taxItems,
    total: round2(totals.productsTotal - perc),
    customerId: taxPreview?.customerId ?? null,
    enabled: open && Boolean(taxPreview),
  });
  useEffect(() => {
    if (!percQ.loading) setPerc(percQ.total);
  }, [percQ.loading, percQ.total]);
  const percLines = percQ.data?.perceptions ?? [];

  // ── Editor del tender activo ───────────────────────────────────────────────
  // Tarjeta en posnet: planes del adquirente (los suyos y los genéricos) de la
  // entidad elegida (y los sin entidad), por tipo.
  const posnetPlansByKind = useMemo(() => {
    const own = plansForAcquirer(cardPlans, cardAcq);
    const b = cardBrand === "other" ? null : cardBrand;
    return { debit: plansForCard(own, b, "debit"), credit: plansForCard(own, b, "credit") };
  }, [cardPlans, cardAcq, cardBrand]);
  const plansForActive = useMemo(() => {
    if (!isCard) return [];
    // Terminal integrada: planes de la marca si se eligió (y los sin entidad).
    if (integrated) return plansForCard(cardPlans, cardBrand, cardKind);
    if (isPosnet) return posnetPlansByKind[cardKind];
    const b = activeMethod ? PLAN_BASE[activeMethod] : undefined;
    if (!b) return [];
    return cardPlans
      .filter((p) => p.base === b)
      .sort((a, z) => (a.installments ?? 1) - (z.installments ?? 1));
  }, [cardPlans, activeMethod, isCard, isPosnet, integrated, cardBrand, cardKind, posnetPlansByKind]);
  const cardBrands = useMemo(() => availableCardBrands(cardPlans), [cardPlans]);
  const plan = plansForActive.find((p) => p.id === planId) ?? null;
  const surchargePct = !active
    ? 0
    : isCard
      ? Number(plan?.surcharge_pct) || 0
      : active.surchargePct || 0;

  const maxPortion =
    active?.flow === "store_credit" ? Math.min(remaining, storeCreditBalance) : remaining;
  const portion = round2(Math.min(Math.max(0, typedPortion ?? maxPortion), maxPortion));

  const settleInput = useMemo(
    () => ({
      base,
      rounding,
      deliveryFee,
      promoExtra,
      warranty,
      tip,
      perceptions: perc,
      lines,
    }),
    [base, rounding, deliveryFee, promoExtra, warranty, tip, lines, perc],
  );
  const settle = settleLine(settleInput, portion, surchargePct);
  const received = receivedStr.trim() === "" ? null : keypadNumber(receivedStr);
  const changePreview =
    active?.flow === "cash" && received != null ? Math.max(0, round2(received - settle.amount)) : 0;
  const receivedShort = active?.flow === "cash" && received != null && received < settle.amount - 0.005;

  // Cupón (ADR-054): reglas efectivas para el adquirente de la terminal (la
  // elegida en el posnet o la marca de la terminal sin integrar). El servidor
  // valida lo mismo (trigger payments_card_voucher).
  const voucherAcq = isPosnet ? cardAcq : active?.flow === "terminal" ? acquirerOfProvider(active.provider) : null;
  const rules = useMemo(
    () => effectiveRules(voucherRules, voucherRequired, voucherAcq),
    [voucherRules, voucherRequired, voucherAcq],
  );
  // Terminal de la marca sin integrar: sólo los datos obligatorios (rápido).
  const terminalFields: VoucherFieldKey[] = askedFields(rules).filter((f) => rules[f].required);
  const brandForMerchant = isPosnet && cardBrand && cardBrand !== "other" ? cardBrand : null;
  const autoComercio = brandForMerchant
    ? (merchantNumberFor?.(brandForMerchant, plan?.provider_key ?? null, cardAcq) ?? null)
    : null;
  // Lo que viaja: lo tipeado, y el n° de comercio y las cuotas resueltos solos
  // cuando no se piden. En la terminal sin integrar, sólo lo obligatorio.
  const voucherValues: Partial<Record<VoucherFieldKey, string>> = {
    ...voucher,
    comercio: rules.comercio.ask ? voucher.comercio : (autoComercio ?? undefined),
    cuotas: rules.cuotas.ask ? voucher.cuotas : plan?.installments ? String(plan.installments) : undefined,
  };
  const voucherErrs = voucherErrors(rules, voucherValues);
  // Si el negocio pide tipear el n° de comercio o las cuotas, el cupón arranca
  // con lo resuelto (Medios de pago y plan elegido): el cajero sólo corrige.
  const prefillComercio = rules.comercio.ask ? autoComercio : null;
  const prefillCuotas = rules.cuotas.ask && plan?.installments ? String(plan.installments) : null;
  useEffect(() => {
    if (!isPosnet || cardStep !== 4 || (!prefillComercio && !prefillCuotas)) return;
    setVoucher((v) => ({
      ...v,
      ...(prefillComercio && !v.comercio ? { comercio: prefillComercio } : {}),
      ...(prefillCuotas && !v.cuotas ? { cuotas: prefillCuotas } : {}),
    }));
  }, [isPosnet, cardStep, prefillComercio, prefillCuotas]);
  const voucherOk =
    !isCard ||
    // Terminal integrada: el cupón lo informa la terminal.
    Boolean(integrated) ||
    (isPosnet
      ? Object.keys(voucherErrs).length === 0
      : terminalFields.every((f) => !voucherErrs[f]));
  // Tarjeta en posnet: se registra recién en el paso del cupón.
  const posnetReady = !isPosnet || (cardBrand !== null && cardAcq !== null && cardStep === 4);
  const terminalReady = !integrated || !integrated.requiresBrand || cardBrand !== null;
  const isElectronic = active?.flow === "qr" || active?.flow === "point";
  // Transferencia (ADR-055): pantalla con la cuenta y n° de operación.
  const isTransfer = active?.flow === "direct" && active.method === "transfer";
  const transferAccounts = transfer?.accounts ?? [];
  const transferScreen = Boolean(isTransfer && transfer?.showScreen && transferAccounts.length > 0);
  const transferAcc = transferScreen
    ? (transferAccounts.find((a) => a.id === transferAccId) ?? transferAccounts[0] ?? null)
    : null;
  // ADR-061: la cuenta de Mercado Pago con detección automática espera la transferencia sola.
  const autoTransfer =
    transferAcc && transfer?.autoDetect?.enabled && transferAcc.auto_detect === true && isMpCvuAccount(transferAcc)
      ? transfer.autoDetect
      : null;
  const needsRef = Boolean(active?.requiresReference) || Boolean(isTransfer && transfer?.requireReference);
  const refOk = !needsRef || opRef.trim() !== "";
  // Al elegir transferencia, el cursor va directo al n° de operación.
  const showTransferRef = Boolean(isTransfer && (needsRef || transferScreen));
  useEffect(() => {
    if (!open || !showTransferRef) return;
    const t = window.setTimeout(() => document.getElementById("checkout-opref")?.focus(), 60);
    return () => window.clearTimeout(t);
  }, [open, showTransferRef, transferAcc?.id]);
  const belowMin = Boolean(active?.minAmount && settle.amount > 0 && settle.amount < active.minAmount);
  // H160: cheque / e-cheq y dólares.
  const isCheque = active?.flow === "cheque";
  const chequeCuit = normalizeDigits(cheque.cuit);
  const chequeCuitError = isCheque && chequeCuit !== "" && !isValidCuit(chequeCuit);
  const chequeOk = !isCheque || (cheque.number.trim() !== "" && cheque.paymentDate !== "" && !chequeCuitError);
  const isUsd = active?.flow === "cash_usd";
  const usdAmount = Math.max(0, Number(usdStr) || 0);
  const usdSettle = settleUsd(usdAmount, usdQuote?.rate ?? 0, settle.amount);
  const usdOk = !isUsd || (Boolean(usdQuote) && usdSettle.amount > 0);
  const isAccount = active?.flow === "account";
  const accountOk = !isAccount || !renderAccount || !accountPay.blocked;
  const canCommit =
    Boolean(active) &&
    accountOk &&
    portion > 0 &&
    settle.amount > 0 &&
    voucherOk &&
    posnetReady &&
    terminalReady &&
    refOk &&
    chequeOk &&
    usdOk &&
    !belowMin &&
    !receivedShort &&
    !electronic &&
    !terminalCharge &&
    !commitBlocker;

  // Reset de los campos al cambiar de medio.
  useEffect(() => {
    setPlanId("");
    setReceivedStr("");
    setVoucher(EMPTY_VOUCHER);
    setOpRef("");
    setCheque(EMPTY_CHEQUE);
    setUsdStr("");
    // El estado de cuenta corriente NO se resetea acá: el panel lo reporta al
    // montarse (y su efecto corre antes que éste, lo pisaría).
  }, [activeId, cardKind]);

  // Pantalla del cliente: datos de la cuenta mientras se cobra por
  // transferencia (se compara por contenido para no publicar de más).
  const onTransferDisplay = transfer?.onDisplay;
  const transferDisplayKey =
    open && transferAcc && settle.amount > 0
      ? JSON.stringify({ ...displayDataOf(transferAcc), amount: settle.amount })
      : "";
  useEffect(() => {
    onTransferDisplay?.(transferDisplayKey ? (JSON.parse(transferDisplayKey) as DisplayTransfer) : null);
  }, [transferDisplayKey, onTransferDisplay]);
  useEffect(() => () => onTransferDisplay?.(null), [onTransferDisplay]);

  function pickTender(t: ResolvedTender) {
    setActiveId(t.id);
    setView("editor");
    setKeypadChoice(defaultKeypadField(t.flow));
    if (t.method === "debit" || t.method === "credit") setCardKind(t.method);
    if (t.flow === "card") {
      const acq = cardAcq ?? presetAcquirer();
      setCardAcq(acq);
      setCardBrand(null);
    setCardBank(null);
      setCardStep(initialStep(acq));
    }
    // En mobile el editor queda debajo: lo traemos a la vista.
    requestAnimationFrame(() => editorRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  }

  // ── Armado de extras y cierre de la venta ─────────────────────────────────
  function buildFinal(ls: PaidLine[]) {
    const t = tipFor(ls, null);
    const finalPromo = promoFor(ls, null, t);
    const tt = totalsFor(ls, finalPromo, t);
    const extras: PaymentExtra[] = [];
    if (warranty > 0 && wpick) {
      // ADR-096: la garantía queda enlazada al producto que cubre.
      extras.push({
        kind: "warranty",
        name: `Garantía ${wpick.option.label}`,
        amount: warranty,
        planId: wpick.option.planId,
        forLineId: wpick.target.lineId,
      });
    }
    for (const l of ls) {
      for (const s of l.surchargeItems) {
        if (s.amount > 0) extras.push({ kind: "surcharge", name: s.name, amount: s.amount });
      }
    }
    if (t > 0) extras.push({ kind: "tip", amount: t, method: tipMethodFor(ls[0]?.method) });
    if (professionalId) extras.push({ kind: "professional", id: professionalId });
    // PRD-25: con la propina ya final (partes iguales se recalculan sobre ella).
    if (tipSplitOn && t > 0 && tipSplitDraft.ids.length > 0) {
      extras.push({ kind: "tip_split", splits: draftToParts(t, tipSplitDraft) });
    }
    const payments: CheckoutPayment[] = ls.map((l) => ({
      method: l.method,
      amount: l.amount,
      ...(l.reference ? { reference: l.reference } : {}),
      ...(l.card_voucher ? { card_voucher: l.card_voucher } : {}),
      ...(l.transfer ? { transfer: l.transfer } : {}),
      ...(l.cheque ? { cheque: l.cheque } : {}),
      ...(l.usd ? { usd: l.usd } : {}),
      // El medio real se supo al final (Point): sin promos por medio.
      ...(!l.promoEligible ? { promo_ineligible: true } : {}),
    }));
    return { payments, extras, change: tt.change, promo: finalPromo, settled: tt.settled };
  }

  function finalize(ls: PaidLine[]) {
    const f = buildFinal(ls);
    onConfirm(f.payments, f.extras, f.change, f.promo);
  }

  function addLine(line: PaidLine) {
    const next = [...lines, line];
    setLines(next);
    setPortionStr("");
    setReceivedStr("");
    setPickedItems([]);
    setItemsOpen(false);
    setPlanId("");
    setVoucher(EMPTY_VOUCHER);
    setOpRef("");
    setCheque(EMPTY_CHEQUE);
    setUsdStr("");
    setCardBrand(null);
    setCardBank(null);
    // El adquirente queda: el resto se suele cobrar en la misma terminal.
    setCardStep(initialStep(cardAcq));
    const t = tipFor(next, null);
    if (totalsFor(next, promoFor(next, null, t), t).settled) {
      finalize(next);
    } else {
      // Lo que resta se cobra con otro medio: se vuelve a elegir.
      setActiveId(null);
      setView("tenders");
    }
  }

  function commit() {
    if (!active || !canCommit) return;
    if (isElectronic) {
      setSuggestedId(null);
      setElectronic({ tender: active, amount: settle.amount });
      return;
    }
    if (integrated) {
      setTerminalCharge({
        tender: active,
        amount: settle.amount,
        installments: plan?.installments ?? (cardKind === "credit" ? 1 : null),
        kind: cardKind,
        brand: integrated.requiresBrand ? cardBrand : null,
        surcharge: settle.surcharge,
        surchargeName: plan ? `Recargo ${plan.label}` : `Recargo ${active.label}`,
        planLabel: plan?.label ?? null,
      });
      return;
    }
    if (!activeMethod) return;
    const surchargeName = plan
      ? `Recargo ${plan.label}`
      : `Recargo ${active.label} (${surchargePct}%)`;
    // En la terminal sin integrar sólo viaja lo que se pidió (lo obligatorio).
    const typed = (k: VoucherFieldKey) =>
      isPosnet || terminalFields.includes(k) || k === "comercio" || k === "cuotas" ? (voucherValues[k] ?? "").trim() : "";
    const hasVoucher = isCard && (voucherRequired || isPosnet || voucherAcq !== null || terminalFields.length > 0);
    const brandInfo = isPosnet ? cardBrandByKey(cardBrand) : null;
    if (isPosnet && cardAcq) onAcquirerUsed?.(cardAcq);
    const kindLabel = cardKind === "debit" ? "Débito" : "Crédito";
    // H160: en dólares se registra lo que cubren (en pesos); el resto es vuelto.
    const lineAmount = isUsd ? usdSettle.amount : settle.amount;
    addLine({
      key: `l${++keySeq}`,
      tenderId: active.id,
      title:
        active.flow === "terminal"
          ? `${active.brandLabel} Point`
          : isPosnet
            ? `${brandInfo && brandInfo.key !== "other" ? brandInfo.label : "Tarjeta"} ${kindLabel.toLowerCase()}`
            : active.label,
      detail:
        active.flow === "cash" && received != null && received > settle.amount
          ? `Recibido ${money(received)}, vuelto ${money(received - settle.amount)}`
          : isUsd && usdQuote
            ? `${formatUsd(usdAmount)} a ${money(usdQuote.rate)}${usdSettle.change > 0 ? `, vuelto ${money(usdSettle.change)}` : ""}`
            : isCheque
              ? [`N° ${cheque.number.trim()}`, cheque.bank.trim() || null, `pago ${cheque.paymentDate.split("-").reverse().join("/")}`]
                  .filter(Boolean)
                  .join(" · ")
          : plan
            ? plan.label
            : isTransfer
              ? [transferAcc?.bank_name, opRef.trim() ? `Operación ${opRef.trim()}` : null].filter(Boolean).join(" · ") ||
                undefined
              : active.requiresReference
                ? `Operación ${opRef.trim()}`
                : isAccount
                  ? accountDetail(accountPay.reference)
                  : undefined,
      logo: isPosnet && cardBrand ? cardBrandLogo(cardBrand, cardKind) : active.logo,
      method: activeMethod,
      amount: lineAmount,
      surcharge: settle.surcharge,
      surchargeItems: settle.surcharge > 0 ? [{ name: surchargeName, amount: settle.surcharge }] : [],
      received: active.flow === "cash" ? (received ?? settle.amount) : isUsd ? usdSettle.ars : undefined,
      cheque: isCheque
        ? {
            number: cheque.number.trim(),
            payment_date: cheque.paymentDate,
            bank_name: cheque.bank.trim() || null,
            drawer_name: cheque.drawer.trim() || null,
            drawer_cuit: chequeCuit || null,
          }
        : undefined,
      usd: isUsd && usdQuote ? { amount: usdAmount, rate: usdQuote.rate } : undefined,
      reference:
        active.requiresReference || (isTransfer && opRef.trim())
          ? opRef.trim()
          : isAccount && renderAccount
            ? accountPay.reference
            : undefined,
      // Con la config de transferencia cargada, la cuenta viaja al servidor
      // (la elegida en pantalla o la por defecto de la caja).
      transfer: isTransfer && transfer ? { accountId: transferAcc?.id ?? transfer.defaultAccountId } : undefined,
      // Nombres compatibles con las terminales integradas (lote, cupon,
      // autorizacion, marca, ultimos4, cuotas, comercio, adquirente).
      card_voucher: hasVoucher
        ? {
            lote: typed("lote"),
            cupon: typed("cupon"),
            autorizacion: typed("autorizacion"),
            ...(brandInfo ? { marca: brandInfo.label } : {}),
            ...(typed("ultimos4") ? { ultimos4: typed("ultimos4") } : {}),
            ...(typed("comercio") ? { comercio: typed("comercio") } : {}),
            ...(Number(typed("cuotas")) > 0 ? { cuotas: Number(typed("cuotas")) } : {}),
            ...(voucherAcq ? { adquirente: voucherAcq } : {}),
            ...(isPosnet && cardBank ? { banco: cardBank } : {}),
          }
        : undefined,
      locked: false,
      promoEligible: true,
    });
  }

  // Cobro aprobado por la terminal integrada: el cupón vino de la terminal.
  function onTerminalApproved(r: TerminalChargeResult) {
    const tc = terminalCharge;
    setTerminalCharge(null);
    if (!tc) return;
    const v = r.card_voucher;
    const kindLabel = r.method === "debit" ? "débito" : "crédito";
    addLine({
      key: `l${++keySeq}`,
      tenderId: tc.tender.id,
      title: `${v.marca ?? "Tarjeta"} ${kindLabel}`,
      detail:
        [tc.planLabel, v.cupon ? `Cupón ${v.cupon}` : null, v.ultimos4 ? `**** ${v.ultimos4}` : null]
          .filter(Boolean)
          .join(" · ") || undefined,
      logo: r.brandKey ? cardBrandLogo(r.brandKey, r.method) : tc.tender.logo,
      method: r.method,
      amount: tc.amount,
      surcharge: tc.surcharge,
      surchargeItems: tc.surcharge > 0 ? [{ name: tc.surchargeName, amount: tc.surcharge }] : [],
      card_voucher: v,
      // Ya se cobró en la terminal: no se puede quitar (se anula desde ventas).
      locked: true,
      promoEligible: true,
    });
  }

  // Pasar de la terminal integrada a la Tarjeta en posnet (carga manual).
  function toManualCard() {
    setTerminalCharge(null);
    const manual = visible.find((t) => t.flow === "card" && !t.integrated);
    if (manual) pickTender(manual);
  }

  function onElectronicApproved(r: ElectronicResult) {
    const t = electronic?.tender;
    setElectronic(null);
    if (!t) return;
    addLine(electronicLine(t, r));
  }

  // Línea del cobro electrónico aprobado (o por aprobar, si queda en espera).
  function electronicLine(t: ResolvedTender, r: { reference: string; amount: number; method: SaleMethod; surcharges: { name: string; amount: number }[] }): PaidLine {
    const sc = round2(r.surcharges.reduce((a, s) => a + s.amount, 0));
    return {
      key: `l${++keySeq}`,
      tenderId: t.id,
      title: `${t.brandLabel} ${t.label}`,
      detail: "Aprobado",
      logo: t.logo,
      method: r.method,
      amount: r.amount,
      surcharge: sc,
      surchargeItems: r.surcharges,
      reference: r.reference,
      locked: true,
      promoEligible: t.flow === "qr",
    };
  }

  // Cobros en espera (ADR-048): la venta se arma igual que al confirmar, con
  // el QR como único pago, y se estaciona en el servidor.
  const parkBlockedReason = (() => {
    if (!park) return null;
    if (park.blockedReason) return park.blockedReason;
    if (lines.length > 0) return "Sólo se puede dejar en espera un cobro con un único medio de pago.";
    if (electronic && electronic.amount + 0.005 < remaining) {
      return "Para dejarlo en espera, el QR o link tiene que cubrir el total.";
    }
    return null;
  })();

  async function parkElectronic(r: ElectronicParkInput): Promise<{ id: string } | null> {
    const t = electronic?.tender;
    if (!park || !t) return null;
    const ls = [...lines, electronicLine(t, { reference: r.intentId, amount: r.amount, method: "qr", surcharges: r.surcharges })];
    const f = buildFinal(ls);
    if (!f.settled) throw new Error("partial_amount");
    const res = await park.onPark({ payments: f.payments, extras: f.extras, promo: f.promo, qr: r });
    if (res) setElectronic(null);
    return res;
  }

  function removeLine(key: string) {
    setLines((ls) => ls.filter((l) => l.key !== key || l.locked));
  }

  const lockedTotal = round2(lines.filter((l) => l.locked).reduce((a, l) => a + l.amount, 0));
  function requestClose() {
    if (electronic || terminalCharge) return;
    if (lockedTotal > 0) setConfirmLeave(true);
    else onOpenChange(false);
  }

  // ── Pausar venta (ADR-106) ─────────────────────────────────────────────────
  // Lo que se guarda de la hoja: pagos registrados y extras elegidos.
  function snapshot(): CheckoutSnapshot {
    return { v: 1, lines, tipPct, tipCustom, warrantyId, warrantyLineId, professionalId };
  }
  const pauseBlocked = !pause
    ? "No disponible"
    : (pause.blockedReason ??
      (terminalCharge
        ? "Esperá que termine el cobro en la terminal (o cancelalo) para pausar."
        : electronic?.tender.flow === "point"
          ? "Esperá que termine el cobro en el Point (o cancelalo) para pausar."
          : null));
  function doPause() {
    if (!pause) return;
    if (pauseBlocked) {
      setPauseNotice(pauseBlocked);
      return;
    }
    // Con el QR abierto, el modal entrega el intent que sigue esperando.
    if (electronic && qrPauseRef.current) {
      qrPauseRef.current();
      return;
    }
    pause.onPause(snapshot(), null);
  }
  if (pauseRef) pauseRef.current = doPause;
  function doClear() {
    if (!pause?.onClear) return;
    if (electronic || terminalCharge) {
      setPauseNotice("Terminá o cancelá el cobro en curso para limpiar la venta.");
      return;
    }
    pause.onClear(snapshot());
  }
  if (clearRef) clearRef.current = doClear;
  // PRD-14 (ADR-304): reservar con seña en vez de cobrar todo ahora.
  function doReserve() {
    if (!reserve) return;
    if (reserve.locked) {
      reserve.onReserve();
      return;
    }
    const why =
      reserve.blockedReason ??
      (electronic || terminalCharge
        ? "Terminá o cancelá el cobro en curso para reservar con seña."
        : lines.some((l) => !l.locked)
          ? "Sacá los pagos cargados para reservar con seña: la seña se cobra aparte."
          : null);
    if (why) {
      setPauseNotice(why);
      return;
    }
    reserve.onReserve();
  }

  // ── Botón principal ────────────────────────────────────────────────────────
  const posnetNextStep = isPosnet
    ? ctaNext(cardStep, {
        acquirer: cardAcq,
        brand: cardBrandByKey(cardBrand),
        kind: cardKind,
        choosableByKind: {
          debit: choosablePlans(posnetPlansByKind.debit).length,
          credit: choosablePlans(posnetPlansByKind.credit).length,
        },
      })
    : null;
  // Con percepciones en cálculo no se confirma (el servidor exige cubrirlas).
  const readyToConfirm = lines.length > 0 && totals.settled && !percQ.loading;
  let ctaLabel = "Elegí cómo paga";
  if (commitBlocker && (readyToConfirm || active)) ctaLabel = commitBlocker;
  else if (readyToConfirm) ctaLabel = `Confirmar venta ${money(totals.grandTotal)}`;
  else if (active) {
    const amt = money(isUsd ? usdSettle.amount : settle.amount);
    // El modal del QR suma solo el recargo del medio (checkout propio o
    // recargo único): el botón muestra el monto que va a salir en el QR.
    const qrAmt = money(round2(settle.amount * (1 + (active.qrSurchargePct || 0) / 100)));
    if (active.flow === "qr") ctaLabel = active.channel === "link" ? `Generar link ${qrAmt}` : `Generar QR ${qrAmt}`;
    else if (active.flow === "point") ctaLabel = `Enviar al Point ${amt}`;
    else if (integrated)
      ctaLabel = integrated.requiresBrand && !cardBrand ? "Elegí la tarjeta" : `Cobrar en la terminal ${amt}`;
    else if (isPosnet && cardStep < 4)
      ctaLabel = posnetNextStep ? "Continuar" : cardStep === 1 ? "Elegí la terminal" : "Elegí la entidad de la tarjeta";
    else if (isPosnet) ctaLabel = `Registrar cobro con tarjeta ${amt}`;
    else if (transferScreen) ctaLabel = settle.closes ? `Ya transfirió · Cobrar ${amt}` : `Ya transfirió · Agregar ${amt}`;
    else ctaLabel = settle.closes && (!isUsd || usdSettle.covers) ? `Cobrar ${amt}` : `Agregar pago ${amt}`;
  }
  const posnetNext = !readyToConfirm && isPosnet && cardStep < 4;
  const ctaDisabled = readyToConfirm
    ? loading || Boolean(commitBlocker)
    : posnetNext
      ? posnetNextStep === null || portion <= 0
      : !canCommit || loading;
  // Transferencia detectada (ADR-061): con el n° de operación cargado se
  // confirma la línea como si el cajero tocara "Ya transfirió".
  useEffect(() => {
    if (!autoCommitRef || opRef !== autoCommitRef) return;
    setAutoCommitRef(null);
    if (canCommit) commit();
  }, [autoCommitRef, opRef, canCommit]); // eslint-disable-line react-hooks/exhaustive-deps

  function onCta() {
    if (commitBlocker) return;
    if (readyToConfirm) finalize(lines);
    else if (posnetNext) {
      if (posnetNextStep) setCardStep(posnetNextStep);
    } else commit();
  }

  // Badge de promo por medio en cada botón (sólo antes del primer pago).
  const promoBadge = (t: ResolvedTender) => {
    if (lines.length > 0 || !promoForMethod || t.flow === "point") return 0;
    const m = t.flow === "terminal" ? "credit" : t.method;
    if (!m) return 0;
    return Math.max(0, (pfm(m)?.discount ?? 0) - (cartPromo?.discount ?? 0));
  };

  const quick = quickCashAmounts(settle.amount, { custom: quickCash });
  const roundingAdj = round2(
    totals.productsTotal - deliveryFee - perc - (base - promoExtra + warranty + totals.surcharges),
  );

  const keypadTarget = keypadFieldFor(active?.flow, keypadChoice);
  const onKeypad = (k: KeypadKey) => {
    if (keypadTarget === "received") setReceivedStr((v) => applyKey(v, k));
    else setPortionStr((v) => applyKey(v, k));
  };
  const leftover = splitRemainder(remaining, portion);
  // ¿Se puede editar el monto? En el cupón de la tarjeta en posnet ya quedó fijo.
  const kfEditable = Boolean(active) && !(isPosnet && cardStep === 4);

  const dense = checkout.density === "compact";
  const layoutKind = checkout.layout;
  const big = layoutKind === "big_buttons";

  // Partido rápido del monto (Todo / ½ / ⅓ / ¼) como control segmentado.
  const splitValue =
    portionStr === ""
      ? "all"
      : (SPLITS.find((s) => Math.abs(portion - splitShare(maxPortion, s.n)) < 0.005)?.n.toString() ?? "custom");
  const onSplit = (v: string) => {
    if (v === "all") setPortionStr("");
    else setPortionStr(String(splitShare(maxPortion, Number(v))).replace(".", ","));
  };

  const pending = lines.length > 0 && !totals.settled;

  // ── Piezas ──────────────────────────────────────────────────────────────────
  const totalBlock = (
    <div>
      <p className={LABEL}>{pending ? "Resta cobrar" : "Total a cobrar"}</p>
      <p
        key={pending ? remaining : totals.grandTotal}
        className={cn(
          "font-price font-bold leading-tight tracking-tight tabular-nums text-foreground",
          layoutKind === "keypad_first" || big ? "text-5xl" : "text-4xl",
        )}
      >
        {money(pending ? remaining : totals.grandTotal)}
      </p>
      {(lines.length > 0 || totals.change > 0) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {pending && (
            <span className="text-xs text-muted-foreground">
              Pagado {money(totals.paid)} de {money(totals.grandTotal)}
            </span>
          )}
          {totals.settled && lines.length > 0 && (
            <Badge tone="success">
              <Check size={12} /> Cubierto
            </Badge>
          )}
          {totals.change > 0 && <Badge tone="success">Vuelto {money(totals.change)}</Badge>}
        </div>
      )}
    </div>
  );

  const hasBreakdown =
    deliveryFee > 0 ||
    shippingFee > 0 ||
    warranty > 0 ||
    totals.surcharges > 0 ||
    promoExtra > 0 ||
    Math.abs(roundingAdj) >= 0.01 ||
    tip > 0 ||
    perc > 0;
  const breakdown = hasBreakdown ? (
    <dl className="mt-3 space-y-1 border-t border-border pt-3 text-[13px]">
      {deliveryFee + shippingFee > 0 && <Row label="Envío" value={`+${money(deliveryFee + shippingFee)}`} />}
      {warranty > 0 && <Row label={`Garantía ${wpick?.option.label ?? ""}`} value={`+${money(warranty)}`} />}
      {totals.surcharges > 0 && <Row label="Recargos" value={`+${money(totals.surcharges)}`} />}
      {promoExtra > 0 && (
        <Row label={promo?.name ?? "Promo por medio de pago"} value={`-${money(promoExtra)}`} tone="success" />
      )}
      {Math.abs(roundingAdj) >= 0.01 && (
        <Row label="Redondeo" value={`${roundingAdj > 0 ? "+" : "-"}${money(Math.abs(roundingAdj))}`} />
      )}
      {percLines.map((p) => (
        <Row key={p.regime_id} label={`${p.name} ${String(p.rate).replace(".", ",")} %`} value={`+${money(p.amount)}`} />
      ))}
      {tip > 0 && <Row label="Propina" value={`+${money(tip)}`} />}
    </dl>
  ) : null;

  const paidList =
    lines.length > 0 ? (
      <ul className="mt-4 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card" aria-label="Pagos">
        {lines.map((l) => (
          <li key={l.key} className="flex items-center gap-2.5 px-3 py-2">
            <TenderLogo source={l} alt={l.title} size={28} glyph={tenderGlyph(l)} framed />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1 truncate text-[13px] font-semibold">
                {l.title}
                {l.locked && <Check size={13} className="shrink-0 text-success" aria-label="Aprobado" />}
              </span>
              {l.detail && <span className="block truncate text-[11px] text-muted-foreground">{l.detail}</span>}
            </span>
            <span className="font-price text-sm font-semibold tabular-nums">{money(l.amount)}</span>
            {l.locked ? (
              <Lock size={14} className="text-muted-foreground" aria-label="Cobro aprobado" />
            ) : (
              <button
                type="button"
                onClick={() => removeLine(l.key)}
                className="grid h-8 w-8 place-items-center rounded-md text-muted-foreground transition hover:bg-danger/10 hover:text-danger"
                aria-label={`Quitar pago ${l.title}`}
              >
                <Trash2 size={14} />
              </button>
            )}
          </li>
        ))}
      </ul>
    ) : null;

  const activeDesc = !active
    ? ""
    : active.flow === "qr"
      ? active.channel === "link"
        ? "Se genera un link para compartir y se acredita solo."
        : "El cliente escanea y se acredita solo."
      : active.flow === "point"
        ? "La terminal recibe el cobro y el cliente pasa la tarjeta."
        : active.flow === "terminal"
          ? "Cobrá en la terminal y confirmá acá."
          : active.flow === "store_credit"
            ? `Saldo disponible ${money(storeCreditBalance)}`
            : active.flow === "account"
              ? "Queda en la cuenta corriente del cliente."
              : (active.hint ?? "Se registra al confirmar.");

  const editorHeader = active ? (
    <div className="flex items-center gap-2.5">
      <TenderLogo
        source={active}
        alt={active.brandLabel}
        size={36}
        fallback={tenderFallback(active)}
        glyph={tenderGlyph(active)}
        colorIcon={tenderColorIcon(active)}
        framed
      />
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold">
          {active.group === "cash" || active.group === "transfer" || active.group === "card" || active.group === "cheque" || active.group === "customer"
            ? active.label
            : `${active.brandLabel} ${active.label}`}
        </p>
        <p className="truncate text-xs text-muted-foreground">{activeDesc}</p>
      </div>
    </div>
  ) : null;

  // Partir el pago: Todo / ½ / ⅓ / ¼ + por ítem + lo que queda para otro medio.
  // Lo comparten todas las variantes (con o sin teclado).
  const splitControls = (fill: boolean) => (
    <div>
      <div className={cn("flex flex-wrap items-center gap-2", fill && "flex-nowrap")}>
        <Segmented
          size={fill ? undefined : "sm"}
          fill={fill}
          className={fill ? "min-w-0 flex-1" : undefined}
          aria-label="Dividir el monto"
          value={splitValue}
          onChange={onSplit}
          options={[
            { value: "all", label: "Todo" },
            ...SPLITS.map((s) => ({ value: String(s.n), label: s.label })),
          ]}
        />
        {splitItems.length > 1 && (
          <button
            type="button"
            onClick={() => setItemsOpen((o) => !o)}
            aria-pressed={itemsOpen}
            className={cn(PILL, itemsOpen ? "choice-on" : PILL_IDLE)}
          >
            Por ítem
          </button>
        )}
      </div>
      {itemsOpen && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {splitItems.map((it) => {
            const on = pickedItems.includes(it.id);
            return (
              <button
                key={it.id}
                type="button"
                aria-pressed={on}
                onClick={() => {
                  const next = on ? pickedItems.filter((x) => x !== it.id) : [...pickedItems, it.id];
                  setPickedItems(next);
                  const sum = splitItems.filter((x) => next.includes(x.id)).reduce((a, x) => a + x.amount, 0);
                  setPortionStr(sum > 0 ? String(round2(sum)).replace(".", ",") : "");
                }}
                className={cn(PILL, "h-8 text-xs", on ? "choice-on" : PILL_IDLE)}
              >
                {it.label} · {money(it.amount)}
              </button>
            );
          })}
        </div>
      )}
      {leftover > 0.005 && (
        <p className="mt-2 text-xs text-muted-foreground">
          Quedan {money(leftover)} para cobrar con otro medio.
        </p>
      )}
    </div>
  );

  // Monto de esta línea (input + partir el pago). En el cupón de la tarjeta en
  // posnet el monto ya quedó fijo (se ve en el resumen).
  const amountField = active && !(isPosnet && cardStep === 4) ? (
    <div>
      <label htmlFor="checkout-portion" className={LABEL}>
        Monto con este medio
      </label>
      <input
        id="checkout-portion"
        inputMode="decimal"
        value={portionStr}
        onChange={(e) => setPortionStr(e.target.value.replace(/[^\d,.]/g, ""))}
        onFocus={() => setKeypadChoice("portion")}
        onKeyDown={(e) => e.key === "Enter" && onCta()}
        placeholder={money(maxPortion)}
        className={cn(
          INPUT,
          "mt-1.5 h-12 w-full px-3.5 font-price text-xl font-semibold tabular-nums placeholder:text-foreground",
          keypad && active.flow === "cash" && keypadTarget === "portion" && "border-ring",
        )}
      />
      <div className="mt-2">{splitControls(false)}</div>
    </div>
  ) : null;

  // Efectivo: recibido rápido + vuelto.
  const cashBlock =
    active?.flow === "cash" ? (
      <div>
        <p className={LABEL}>Recibido</p>
        <div className={cn("mt-1.5 grid gap-1.5", big ? "grid-cols-2 sm:grid-cols-3" : "grid-cols-3")}>
          <AmountButton on={receivedStr === ""} onClick={() => setReceivedStr("")} big={big}>
            Exacto
          </AmountButton>
          {quick.map((q) => (
            <AmountButton key={q} on={received === q} onClick={() => setReceivedStr(String(q))} big={big}>
              {money(q)}
            </AmountButton>
          ))}
          {layoutKind !== "keypad_first" && (
            <input
              inputMode="decimal"
              value={quick.includes(received ?? -1) ? "" : receivedStr}
              onChange={(e) => setReceivedStr(e.target.value.replace(/[^\d,.]/g, ""))}
              onFocus={() => setKeypadChoice("received")}
              onKeyDown={(e) => e.key === "Enter" && onCta()}
              placeholder="Otro"
              aria-label="Monto recibido"
              className={cn(
                INPUT,
                "min-w-0 px-3 text-center font-price text-sm font-semibold tabular-nums",
                big ? "h-14" : "h-11",
                keypad && keypadTarget === "received" && "border-ring",
              )}
            />
          )}
        </div>
        <ChangeBox short={receivedShort} amount={receivedShort ? settle.amount - (received ?? 0) : changePreview} />
      </div>
    ) : null;

  // Tarjeta en posnet: asistente entidad, tipo y cuotas, cupón.
  const cardBlock = integrated ? (
    <IntegratedCardPanel
      info={integrated}
      brands={cardBrands}
      brand={cardBrand}
      onBrand={setCardBrand}
      kind={cardKind}
      onKind={setCardKind}
      plans={plansForActive}
      planId={planId}
      onPlan={setPlanId}
      portion={portion}
      amount={settle.amount}
      surcharge={settle.surcharge}
      onManual={toManualCard}
    />
  ) : isPosnet ? (
    <CardWizard
      acquirers={posnetAcquirers}
      acquirer={cardAcq}
      onAcquirer={(k) => {
        setCardAcq(k);
        setPlanId("");
      }}
      brands={cardBrands}
      brand={cardBrand}
      onBrand={setCardBrand}
      step={cardStep}
      onStep={setCardStep}
      kind={cardKind}
      onKind={setCardKind}
      plansByKind={posnetPlansByKind}
      planId={planId}
      onPlan={setPlanId}
      portion={portion}
      amount={settle.amount}
      surcharge={settle.surcharge}
      rules={rules}
      voucher={voucher}
      onVoucher={setVoucher}
      onEnter={onCta}
      bankSlot={
        promoBanks.length > 0 ? (
          <Select
            aria-label="Banco de la tarjeta"
            label="Banco de la tarjeta"
            hint="Hay promociones por banco"
            value={cardBank ?? "otro"}
            onChange={(v) => setCardBank(v === "otro" ? null : v)}
            options={[
              ...promoBanks.map((slug) => ({ value: slug, label: bankBySlug(slug)?.shortName ?? slug })),
              { value: "otro", label: "Otro banco" },
            ]}
          />
        ) : null
      }
    />
  ) : // Terminal de la marca sin integración: débito / crédito + cuotas + voucher.
  active ? (
    <>
      {active.flow === "terminal" && (
        <Segmented
          fill
          aria-label="Tipo de tarjeta"
          value={cardKind}
          onChange={(v) => setCardKind(v)}
          options={[
            { value: "debit", label: "Débito" },
            { value: "credit", label: "Crédito" },
          ]}
        />
      )}
      {isCard && plansForActive.length > 0 && (
        <div>
          <p className={LABEL}>Cuotas</p>
          <div className="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-3" role="radiogroup" aria-label="Cuotas">
            <PlanChip on={planId === ""} onClick={() => setPlanId("")} title="Sin plan" sub={money(portion)} />
            {plansForActive.map((p) => {
              const pct = Number(p.surcharge_pct) || 0;
              return (
                <PlanChip
                  key={p.id}
                  on={planId === p.id}
                  onClick={() => setPlanId(p.id)}
                  title={p.label}
                  brand={cardLogoKey(p.brand)}
                  sub={pct > 0 ? `+${pct}% · ${money(round2(portion * (1 + pct / 100)))}` : "Sin recargo"}
                />
              );
            })}
          </div>
        </div>
      )}
      {isCard && terminalFields.length > 0 && (
        <div>
          <p className={LABEL}>Datos del cupón</p>
          <div className="mt-1.5">
            <VoucherFields
              rules={rules}
              values={voucher}
              onChange={setVoucher}
              onDone={onCta}
              autoFocus={false}
              only={terminalFields}
            />
          </div>
        </div>
      )}
    </>
  ) : null;

  const otherBlock = active ? (
    <>
      {isCheque && (
        <ChequeFields value={cheque} onChange={setCheque} echeq={active.method === "echeq"} cuitError={chequeCuitError} />
      )}
      {isUsd && (
        <UsdFields usd={usdStr} onUsd={setUsdStr} quote={usdQuote} due={settle.amount} settle={usdSettle} />
      )}
      {transferScreen && transferAcc && (
        <TransferPanel
          accounts={transferAccounts}
          selectedId={transferAcc.id}
          onSelect={setTransferAccId}
          amount={settle.amount}
        />
      )}
      {autoTransfer && transferAcc && settle.amount > 0 && (
        <TransferAutoDetect
          key={`${transferAcc.id}:${settle.amount}`}
          accountId={transferAcc.id}
          amount={settle.amount}
          storeId={autoTransfer.storeId}
          registerId={autoTransfer.registerId}
          onUse={(id) => {
            setOpRef(id);
            setAutoCommitRef(id);
          }}
        />
      )}
      {isTransfer && (needsRef || transferScreen) && (
        <div>
          <label htmlFor="checkout-opref" className={LABEL}>
            Número de operación{needsRef ? "" : " (opcional)"}
          </label>
          <input
            id="checkout-opref"
            value={opRef}
            maxLength={64}
            autoComplete="off"
            onChange={(e) => setOpRef(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && onCta()}
            placeholder="Ej. 123456789"
            className={cn(INPUT, "mt-1.5 h-11 w-full px-3 text-sm font-medium")}
          />
          <p className="mt-1.5 text-xs text-muted-foreground">
            El número del comprobante de la transferencia, para conciliar.
          </p>
        </div>
      )}
      {active.requiresReference && !isTransfer && (
        <div>
          <label htmlFor="checkout-opref" className={LABEL}>
            Número de operación
          </label>
          {/* Al elegir un medio que pide número (Ualá Bis QR/POS/Tap, Directo...),
              el foco va directo al campo; la key lo remonta al cambiar de medio. */}
          <input
            key={active.id}
            id="checkout-opref"
            autoFocus
            value={opRef}
            maxLength={64}
            autoComplete="off"
            onChange={(e) => setOpRef(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && onCta()}
            placeholder="Ej. 123456"
            className={cn(INPUT, "mt-1.5 h-11 w-full px-3 text-sm font-medium")}
          />
          <p className="mt-1.5 text-xs text-muted-foreground">
            {active.referenceHelp
              ? active.referenceHelp.replace("{monto}", money(settle.amount))
              : `Cobrá ${money(settle.amount)} en el portal de ${active.brandLabel} y cargá el número que te da al aprobarse.`}
          </p>
        </div>
      )}
      {/* Cuenta corriente v2: saldo, disponible, vencido, cuotas y bloqueo
          con autorización (motivo de encargado o PIN de supervisor). */}
      {isAccount && renderAccount && settle.amount > 0 && (
        <div>{renderAccount({ amount: settle.amount, onChange: onAccountChange })}</div>
      )}
      {belowMin && active.minAmount && (
        <Callout tone="warning" className="p-3 text-xs">
          {active.brandLabel} acepta cobros desde {money(active.minAmount)}. Usá otro medio para montos menores.
        </Callout>
      )}
      {settle.surcharge > 0 && !isPosnet && (
        <p className="text-xs text-muted-foreground">Incluye recargo de {money(settle.surcharge)}.</p>
      )}
      {active.flow === "qr" && (active.qrSurchargePct || 0) > 0 && settle.amount > 0 && (
        <QrSurchargeSummary amount={settle.amount} pct={active.qrSurchargePct} />
      )}
      {isElectronic && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {active.flow === "point" ? <Smartphone size={13} /> : active.channel === "link" ? <Link2 size={13} /> : <QrCode size={13} />}
          Al aprobarse se registra solo{settle.closes ? " y se cierra la venta" : ""}.
        </p>
      )}
    </>
  ) : null;

  // Editor completo (Dos columnas / Botones grandes / Lista compacta).
  const showEditor = Boolean(active) && !readyToConfirm;
  const editorBody = (
    <div className={cn("space-y-4", dense && "space-y-3")}>
      {amountField}
      {cashBlock}
      {cardBlock}
      {otherBlock}
      {keypad && <Keypad square compact={!big} lastKey="," onKey={onKeypad} />}
    </div>
  );
  const editorCard = showEditor ? (
    <div ref={editorRef} className={cn("mt-4 rounded-lg border border-border bg-card", dense ? "p-3" : "p-4")}>
      {editorHeader}
      <div className="mt-4">{editorBody}</div>
    </div>
  ) : null;

  const extras =
    tipPresets.length > 0 || warrantyTargets.length > 0 || professionals.length > 0 ? (
      <div className="mt-4 rounded-lg border border-border bg-card">
        <button
          type="button"
          onClick={() => setExtrasOpen((o) => !o)}
          className="flex w-full items-center justify-between gap-2 rounded-lg px-3.5 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-expanded={extrasOpen}
        >
          <span className="flex items-center gap-2 text-sm font-semibold">
            <SlidersHorizontal size={15} className="text-muted-foreground" />
            Propina, garantía y vendedor
          </span>
          <ChevronDown size={16} className={cn("text-muted-foreground transition", extrasOpen && "rotate-180")} />
        </button>
        {extrasOpen && (
          <div className="space-y-4 border-t border-border px-3.5 pb-4 pt-3">
            {tipPresets.length > 0 && (
              <div>
                <p className={cn(LABEL, "mb-1.5 flex items-center gap-1.5")}>
                  <Gift size={12} /> Propina
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Segmented scrollOnMobile
                    size="sm"
                    aria-label="Propina"
                    value={tipPct == null ? ((Number(tipCustom) || 0) === 0 ? "none" : "custom") : String(tipPct)}
                    onChange={(v) => {
                      setTipCustom("");
                      setTipPct(v === "none" ? null : Number(v));
                    }}
                    options={[
                      { value: "none", label: "Sin propina" },
                      ...tipPresets.map((p) => ({ value: String(p), label: `${p}%` })),
                    ]}
                  />
                  <input
                    inputMode="decimal"
                    value={tipCustom}
                    onChange={(e) => {
                      setTipPct(null);
                      setTipCustom(e.target.value.replace(/[^\d.]/g, ""));
                    }}
                    placeholder="Otro $"
                    aria-label="Propina en pesos"
                    className={cn(INPUT, "h-9 w-24 px-3 text-center text-[13px] font-medium")}
                  />
                </div>
                {/* PRD-25 (ADR-335): repartir la propina entre varios profesionales. */}
                {tipSplitEnabled && tip > 0 && professionals.length > 1 && (
                  <div className="mt-2">
                    <label className="flex cursor-pointer items-center gap-2 py-1 text-sm">
                      <Checkbox checked={tipSplitOn} onCheckedChange={setTipSplitOn} />
                      Repartir propina
                    </label>
                    {tipSplitOn && (
                      <TipSplitEditor
                        className="mt-1"
                        tip={tip}
                        professionals={professionals.map((p) => ({ id: p.id, name: p.name }))}
                        value={tipSplitDraft}
                        onChange={setTipSplitDraft}
                      />
                    )}
                  </div>
                )}
              </div>
            )}
            {wTarget && (
              <div>
                <p className={cn(LABEL, "mb-1.5 flex items-center gap-1.5")}>
                  <ShieldCheck size={12} /> Garantía extendida
                </p>
                {warrantyTargets.length > 1 && (
                  <div className="mb-2">
                    <p className={cn(LABEL, "mb-1.5")}>Cubre a</p>
                    <Segmented
                      scrollOnMobile
                      size="sm"
                      aria-label="Producto que cubre la garantía"
                      value={wTarget.lineId}
                      onChange={setWarrantyLineId}
                      options={warrantyTargets.map((t) => ({ value: t.lineId, label: t.label }))}
                    />
                  </div>
                )}
                <WarrantyOptionCards
                  options={wTarget.options}
                  value={wpick ? warrantyId : ""}
                  onChange={setWarrantyId}
                  quantity={wTarget.quantity}
                  factoryMonths={wTarget.factoryMonths}
                />
              </div>
            )}
            {professionals.length > 0 && (
              <div>
                <p className={cn(LABEL, "mb-1.5 flex items-center gap-1.5")}>
                  <UserRound size={12} /> Vendedor
                </p>
                <Segmented scrollOnMobile
                  size="sm"
                  aria-label="Vendedor"
                  value={professionalId || "none"}
                  onChange={(v) => setProfessionalId(v === "none" ? "" : v)}
                  options={[
                    { value: "none", label: "Sin asignar" },
                    ...professionals.map((p) => ({
                      value: p.id,
                      label: `${p.name}${p.commission_pct != null ? ` · ${Number(p.commission_pct)}%` : ""}`,
                    })),
                  ]}
                />
              </div>
            )}
          </div>
        )}
      </div>
    ) : null;

  const ctaHint = readyToConfirm
    ? "Se registra la venta y se imprime el ticket si está activo."
    : lines.length > 0
      ? "Elegí otro medio para cobrar lo que resta."
      : "Podés dividir el pago entre varios medios.";
  const cta = (
    <div className={cn("shrink-0 border-t border-border bg-popover px-4 pb-4 pt-3", layoutKind === "two_columns" || big ? "md:px-5" : "md:px-6")}>
      <button
        type="button"
        onClick={onCta}
        disabled={ctaDisabled}
        className={cn(
          "flex w-full items-center justify-center gap-2 rounded-lg font-semibold tracking-tight",
          // Mismo CTA sólido que "Cobrar" en el POS (posStyles, --pos-solid).
          POS_CTA,
          // Deshabilitado ("Elegí la entidad…"): relleno neutro legible, no el acento al 40%.
          "disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover",
          big ? "h-16 text-lg" : "h-14 text-base",
        )}
      >
        {loading || electronic ? <Spinner size={18} className="border-current/30 border-t-current" /> : null}
        <span>{electronic ? "Esperando el cobro" : ctaLabel}</span>
      </button>
      <p className="mt-2 text-center text-xs text-muted-foreground">{ctaHint}</p>
      {pause && (
        <div className="mt-2 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={doPause}
            aria-keyshortcuts="Shift+F8 Pause"
            title="Pausar la venta con sus pagos (Shift + F8)"
            className="flex h-11 items-center justify-center gap-2 rounded-lg bg-fg-6 px-3 text-sm font-semibold text-foreground transition-colors hover:bg-fg-10"
          >
            <Pause size={16} aria-hidden className="shrink-0" />
            <span className="whitespace-nowrap">Pausar venta</span>
          </button>
          {pause.onClear && (
            <button
              type="button"
              onClick={doClear}
              aria-keyshortcuts="Shift+F4"
              className="flex h-11 items-center justify-center gap-2 rounded-lg bg-fg-6 px-3 text-sm font-semibold text-foreground transition-colors hover:bg-danger/15 hover:text-danger"
            >
              <Eraser size={16} aria-hidden /> Limpiar
            </button>
          )}
        </div>
      )}
      {reserve && (
        <button
          type="button"
          onClick={doReserve}
          aria-disabled={Boolean(reserve.blockedReason) || undefined}
          title={reserve.locked ? "Señas de venta: no incluidas en tu plan" : (reserve.blockedReason ?? "Apartar los productos con una seña y cobrar el saldo cuando retira")}
          className={cn(
            "mt-2 flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-fg-6 px-3 text-sm font-semibold text-foreground transition-colors hover:bg-fg-10",
            (reserve.locked || reserve.blockedReason) && "text-muted-foreground",
          )}
        >
          {reserve.locked ? (
            <Lock size={16} aria-hidden className="shrink-0 text-ninja-flameSoft" />
          ) : (
            <HandCoins size={16} aria-hidden className="shrink-0" />
          )}
          <span className="whitespace-nowrap">Reservar con seña</span>
        </button>
      )}
      {pauseNotice && (
        <p role="status" className="mt-2 text-center text-xs font-medium text-warning">
          {pauseNotice}
        </p>
      )}
    </div>
  );

  const emptyTenders = (
    <p className="rounded-lg bg-muted p-4 text-sm text-muted-foreground">
      No hay medios de cobro habilitados. Activalos en Configuración, Medios de pago.
    </p>
  );

  const picker = (variant: TenderPickerVariant, extra?: { renderExpanded?: () => React.ReactNode }) =>
    sections.length === 0 ? (
      emptyTenders
    ) : (
      <TenderPicker
        sections={sections}
        activeId={activeId}
        onPick={pickTender}
        promoBadge={promoBadge}
        disabled={readyToConfirm || Boolean(electronic)}
        variant={variant}
        channelChips={checkout.channelChips}
        dense={dense}
        renderExpanded={extra?.renderExpanded}
      />
    );

  const heading = <h2 className="font-display text-lg font-bold tracking-tight">¿Cómo paga?</h2>;

  // ── Distribuciones ─────────────────────────────────────────────────────────
  let content: React.ReactNode;
  if (layoutKind === "compact_list") {
    content = (
      <>
        <div className="slim-scrollbar min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-3 md:px-6 md:pt-6">
          <div className="pr-10">{totalBlock}</div>
          {breakdown}
          {itemsSlot}
          {fiscalSlot}
          {deliverySlot}
          {paidList}
          <div className="mb-2 mt-5">{heading}</div>
          {picker("list", {
            renderExpanded: showEditor ? () => <div ref={editorRef}>{editorBody}</div> : undefined,
          })}
          {extras}
        </div>
        {cta}
      </>
    );
  } else if (layoutKind === "keypad_first") {
    content = (
      <>
        <div className="slim-scrollbar min-h-0 flex-1 overflow-y-auto md:grid md:grid-cols-[minmax(0,1fr)_minmax(340px,380px)] md:overflow-hidden">
          <section className="px-4 pb-4 pt-3 md:slim-scrollbar md:overflow-y-auto md:px-6 md:pt-6">
            <div className="pr-10 md:pr-0">{totalBlock}</div>
            {breakdown}
          {itemsSlot}
          {fiscalSlot}
          {deliverySlot}
            {showEditor && active && (
              <div className="mt-4 space-y-3">
                <div className="flex items-center justify-end gap-1.5 text-xs text-muted-foreground">
                  <TenderLogo
                    source={active}
                    alt={active.brandLabel}
                    size={18}
                    fallback={tenderFallback(active)}
                    glyph={tenderGlyph(active)}
                    colorIcon={tenderColorIcon(active)}
                  />
                  {active.group === "cash" || active.group === "transfer" || active.group === "card" || active.group === "cheque" || active.group === "customer"
                    ? active.label
                    : `${active.brandLabel} ${active.label}`}
                </div>
                {/* Campos del teclado: el que está marcado es el que escribe. En
                    efectivo hay dos (monto con este medio y recibido). */}
                {kfEditable ? (
                  <div className={cn("grid gap-2", active.flow === "cash" && "grid-cols-2")}>
                    <KeypadFieldBox
                      label="Monto con este medio"
                      value={portionStr === "" ? money(maxPortion) : `$ ${portionStr}`}
                      sub={portionStr === "" ? "Todo el saldo" : settle.closes ? "Cierra la cuenta" : "Pago parcial"}
                      on={keypadTarget === "portion"}
                      showOn={active.flow === "cash"}
                      ariaLabel="Escribir con el teclado el monto con este medio"
                      onClick={() => setKeypadChoice("portion")}
                    />
                    {active.flow === "cash" && (
                      <KeypadFieldBox
                        label="Recibido"
                        value={receivedStr === "" ? money(settle.amount) : `$ ${receivedStr}`}
                        sub={receivedStr === "" ? "Exacto" : `Cobro ${money(settle.amount)}`}
                        on={keypadTarget === "received"}
                        showOn
                        ariaLabel="Escribir con el teclado el monto recibido"
                        onClick={() => setKeypadChoice("received")}
                      />
                    )}
                  </div>
                ) : null}
                {kfEditable && splitControls(true)}
                {active.flow === "cash" && (
                  <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4">
                    <AmountButton
                      on={receivedStr === ""}
                      onClick={() => {
                        setReceivedStr("");
                        setKeypadChoice("received");
                      }}
                    >
                      Exacto
                    </AmountButton>
                    {quick.map((q) => (
                      <AmountButton
                        key={q}
                        on={received === q}
                        onClick={() => {
                          setReceivedStr(String(q));
                          setKeypadChoice("received");
                        }}
                      >
                        {money(q)}
                      </AmountButton>
                    ))}
                  </div>
                )}
                {kfEditable && <Keypad square lastKey="," onKey={onKeypad} />}
                {active.flow === "cash" && (
                  <ChangeBox short={receivedShort} amount={receivedShort ? settle.amount - (received ?? 0) : changePreview} />
                )}
              </div>
            )}
          </section>
          <aside className="border-t border-border bg-fg-4 px-4 pb-4 pt-4 md:slim-scrollbar md:overflow-y-auto md:border-l md:border-t-0 md:px-5 md:pt-6">
            <div className="mb-2">{heading}</div>
            {picker("compact")}
            {paidList}
            {showEditor && active && active.flow !== "cash" && (
              <div ref={editorRef} className={cn("mt-4 space-y-4 rounded-lg border border-border bg-card", dense ? "p-3" : "p-4")}>
                {editorHeader}
                {cardBlock}
                {otherBlock}
              </div>
            )}
            {extras}
          </aside>
        </div>
        {cta}
      </>
    );
  } else {
    // Dos columnas (y Botones grandes, con la misma estructura en grande).
    content = (
      <div
        className={cn(
          "grid min-h-0 flex-1",
          big ? "md:grid-cols-[minmax(0,1fr)_minmax(380px,430px)]" : "md:grid-cols-[minmax(0,1fr)_minmax(340px,390px)]",
        )}
      >
        <section
          className={cn(
            "slim-scrollbar min-h-0 overflow-y-auto px-4 pb-6 pt-3 md:px-6 md:pt-6",
            view === "editor" && "max-md:hidden",
          )}
        >
          <div className="mb-4 pr-10 md:hidden">{totalBlock}</div>
          <div className="mb-3 hidden md:block">{heading}</div>
          {picker(big ? "big" : "tiles")}
        </section>

        <aside
          className={cn(
            "flex min-h-0 flex-col bg-fg-4 md:border-l md:border-border",
            view === "tenders" && "max-md:hidden",
          )}
        >
          <div className="slim-scrollbar min-h-0 flex-1 overflow-y-auto px-4 pb-4 pt-3 md:px-5 md:pt-6">
            <button
              type="button"
              onClick={() => setView("tenders")}
              className="mb-3 flex items-center gap-1 text-sm font-semibold text-muted-foreground md:hidden"
            >
              <ChevronLeft size={16} /> Medios de pago
            </button>
            <div className="pr-10 md:pr-8">{totalBlock}</div>
            {breakdown}
          {itemsSlot}
          {fiscalSlot}
          {deliverySlot}
            {paidList}
            {editorCard}
            {extras}
          </div>
          {cta}
        </aside>
      </div>
    );
  }

  return (
    <PosSheet
      open={open}
      onOpenChange={(o) => (o ? onOpenChange(true) : requestClose())}
      onRequestClose={requestClose}
      title="Cobrar"
      description={`Total ${money(totals.grandTotal)}`}
      size="xl"
      style={style}
      focusContainer
      className={cn(
        "rounded-t-xl md:rounded-xl",
        layoutKind === "compact_list" && "md:h-[min(92dvh,860px)] md:max-w-xl",
        layoutKind === "keypad_first" && "md:h-[min(92dvh,860px)] md:max-w-4xl",
        layoutKind !== "compact_list" && layoutKind !== "keypad_first" && "md:h-[min(92dvh,860px)]",
      )}
    >
      <CheckoutTabsProvider value={tabsState.value}>
        {tabsState.tabs.length > 1 && (
          <CheckoutTabBar tabs={tabsState.tabs} tab={tabsState.tab} warnings={tabsState.registered} onTab={tabsState.setTab} />
        )}
        <div
          id="checkout-panel-pago"
          role={tabsState.tabs.length > 1 ? "tabpanel" : undefined}
          aria-labelledby={tabsState.tabs.length > 1 ? "checkout-tab-pago" : undefined}
          className={tabsState.tab === "pago" ? "contents" : "hidden"}
        >
          {content}
        </div>
        {/* Cliente y Envío: contenedores fijos (lo de adentro no se desmonta al cambiar de pestaña). */}
        <div className={cn("min-h-0 flex-1 flex-col", tabsState.tab === "pago" ? "hidden" : "flex")}>
          <div className="slim-scrollbar min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-3 md:px-6 md:pt-4">
            {(["cliente", "envio"] as const).map((t) => (
              <div
                key={t}
                id={`checkout-panel-${t}`}
                role="tabpanel"
                aria-labelledby={`checkout-tab-${t}`}
                ref={tabsState.panelRef(t)}
                hidden={tabsState.tab !== t}
                className="mx-auto w-full max-w-2xl"
              />
            ))}
          </div>
          <div className="shrink-0 border-t border-border px-4 py-3 md:px-6">
            <Button size="lg" className="w-full" onClick={() => tabsState.setTab("pago")}>
              Seguir con el pago · {money(totals.grandTotal)}
            </Button>
          </div>
        </div>
      </CheckoutTabsProvider>

      {/* Confirmación inline: salir con cobros electrónicos aprobados */}
      {confirmLeave && (
        <div className="absolute inset-0 z-10 flex items-end bg-[color-mix(in_srgb,var(--popover)_92%,transparent)] backdrop-blur-sm md:items-center md:justify-center">
          <div className="w-full rounded-t-xl border border-border bg-popover p-5 md:max-w-md md:rounded-xl">
            <p className="font-display text-lg font-bold">Hay cobros aprobados</p>
            <p className="mt-1.5 text-sm text-muted-foreground">
              Ya se cobraron {money(lockedTotal)} con QR o Point. Si salís sin confirmar la venta, el cobro queda
              en Cobros QR para conciliar y el carrito sigue abierto.
              {pause && !pauseBlocked ? " Si el cliente vuelve después, pausala: el pago queda guardado con la venta." : ""}
            </p>
            {pause && !pauseBlocked && (
              <Button
                className="mt-5 w-full"
                size="lg"
                onClick={() => {
                  setConfirmLeave(false);
                  doPause();
                }}
              >
                <Pause size={16} aria-hidden /> Pausar venta
              </Button>
            )}
            <div className={cn("grid grid-cols-2 gap-2", pause && !pauseBlocked ? "mt-2" : "mt-5")}>
              <Button variant="secondary" size="lg" onClick={() => setConfirmLeave(false)}>
                Volver al cobro
              </Button>
              <Button
                variant="destructive"
                size="lg"
                onClick={() => {
                  setConfirmLeave(false);
                  onOpenChange(false);
                }}
              >
                Salir igual
              </Button>
            </div>
          </div>
        </div>
      )}

      {terminalCharge &&
        renderTerminal?.({
          amount: terminalCharge.amount,
          installments: terminalCharge.installments,
          cardKind: terminalCharge.kind,
          cardBrand: terminalCharge.brand,
          onApproved: onTerminalApproved,
          onManual: toManualCard,
          onClose: () => setTerminalCharge(null),
        })}
      {electronic &&
        renderElectronic({
          tender: electronic.tender,
          amount: electronic.amount,
          onApproved: onElectronicApproved,
          onClose: () => setElectronic(null),
          onTryOther: (kind) => {
            // PAY-18: con el proveedor caído, el respaldo configurado va primero.
            setSuggestedId(kind === "provider_down" ? (electronic.tender.fallbackTenderId ?? null) : null);
            setElectronic(null);
            setActiveId(null);
            setView("tenders");
          },
          park:
            park && electronic.tender.flow === "qr"
              ? {
                  blockedReason: parkBlockedReason,
                  label: park.label,
                  customerName: park.customerName,
                  customerEmail: park.customerEmail,
                  customerPhone: park.customerPhone,
                  onPark: parkElectronic,
                  onEmail: park.onEmail,
                }
              : undefined,
          pause:
            pause && electronic.tender.flow === "qr"
              ? {
                  blockedReason: pause.blockedReason,
                  onPause: (live) => {
                    const t = electronic.tender;
                    const snap = snapshot();
                    // Se desmonta sin cerrar: el QR o link sigue vivo para el cliente.
                    setElectronic(null);
                    pause.onPause(
                      snap,
                      live ? { ...live, tenderId: t.id, title: `${t.brandLabel} ${t.label}`, logo: t.logo } : null,
                    );
                  },
                  registerPause: (fn) => {
                    qrPauseRef.current = fn;
                  },
                }
              : undefined,
        })}
    </PosSheet>
  );
}

// Detalle de la línea de cuenta corriente (cuotas / autorización).
function accountDetail(reference: string | undefined): string | undefined {
  if (!reference) return undefined;
  try {
    const r = JSON.parse(reference) as { installments?: number; override_reason?: string; override_token?: string };
    const parts: string[] = [];
    if (r.installments && r.installments > 1) parts.push(`${r.installments} cuotas`);
    if (r.override_reason || r.override_token) parts.push("Autorizado");
    return parts.length ? parts.join(" · ") : undefined;
  } catch {
    return undefined;
  }
}

function Row({ label, value, tone }: { label: string; value: string; tone?: "success" }) {
  return (
    <div className={cn("flex justify-between gap-3", tone === "success" ? "text-success" : "text-muted-foreground")}>
      <dt className="truncate">{label}</dt>
      <dd className="shrink-0 font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function AmountButton({
  on,
  onClick,
  big,
  children,
}: {
  on: boolean;
  onClick: () => void;
  big?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={cn(
        "rounded-lg font-price text-sm font-semibold tabular-nums transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        big ? "h-14 text-base" : "h-11",
        on ? "choice-on border border-transparent" : "border border-border bg-card text-foreground hover:bg-muted/60",
      )}
    >
      {children}
    </button>
  );
}

// Campo del teclado en "Teclado primero": tocarlo lo vuelve el destino del
// teclado. `showOn` marca el activo sólo cuando hay más de un campo.
function KeypadFieldBox({
  label,
  value,
  sub,
  on,
  showOn,
  ariaLabel,
  onClick,
}: {
  label: string;
  value: string;
  sub: string;
  on: boolean;
  showOn: boolean;
  ariaLabel: string;
  onClick: () => void;
}) {
  const marked = on && showOn;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      aria-label={ariaLabel}
      className={cn(
        "min-w-0 rounded-lg border px-3 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        marked ? "border-ring bg-card ring-1 ring-ring" : "border-border bg-card hover:bg-muted/60",
      )}
    >
      <span className="flex items-center justify-between gap-2">
        <span className={cn(LABEL, "truncate")}>{label}</span>
        {marked && (
          <span className="shrink-0 rounded bg-fg-10 px-1.5 py-0.5 text-[10px] font-semibold text-foreground">
            Teclado
          </span>
        )}
      </span>
      <span className="mt-1 block truncate text-right font-price text-3xl font-semibold tabular-nums text-foreground">
        {value}
      </span>
      <span className="block truncate text-right text-xs text-muted-foreground">{sub}</span>
    </button>
  );
}

function ChangeBox({ short, amount }: { short: boolean; amount: number }) {
  return (
    <div
      className={cn(
        "mt-3 flex items-center justify-between rounded-lg px-4 py-3",
        short ? "bg-danger/10" : "bg-success/10",
      )}
    >
      <span className={cn("text-sm font-semibold", short ? "text-danger" : "text-success")}>
        {short ? "Falta" : "Vuelto"}
      </span>
      <span
        key={amount}
        className={cn("pos-pop font-price text-2xl font-bold tabular-nums", short ? "text-danger" : "text-success")}
      >
        {money(amount)}
      </span>
    </div>
  );
}

// Resumen tipo recibo del recargo que el QR / link suma solo: monto, recargo y
// lo que paga el cliente, cada uno en su fila.
function QrSurchargeSummary({ amount, pct }: { amount: number; pct: number }) {
  const surcharge = round2((amount * pct) / 100);
  return (
    <dl className="space-y-1.5 rounded-md bg-muted px-3 py-2.5 text-[13px] tabular-nums">
      <div className="flex items-baseline justify-between gap-3">
        <dt className="text-muted-foreground">Monto</dt>
        <dd>{money(amount)}</dd>
      </div>
      <div className="flex items-baseline justify-between gap-3">
        <dt className="text-muted-foreground">Recargo del medio ({pct}%)</dt>
        <dd>+{money(surcharge)}</dd>
      </div>
      <div className="flex items-baseline justify-between gap-3 border-t border-border pt-1.5">
        <dt className="font-semibold">Paga el cliente</dt>
        <dd className="font-semibold">{money(round2(amount + surcharge))}</dd>
      </div>
    </dl>
  );
}
