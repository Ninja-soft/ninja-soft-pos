"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PaymentPlansGridModal } from "@/components/dashboard-team/PaymentPlansGridModal";
import { createClient } from "@/lib/supabase/client";
import { withDefaultMethods } from "@/lib/payments/defaults";
import { useToast } from "@/components/ui/Toast";
import { useGating, useGlobalPlansForUpgrade } from "@/modules/saas/gating";
import { usePaymentPlans } from "@/modules/pos/hooks";
import { summarizePlans } from "@/modules/pos/planConstants";
import {
  BRAND_BY_KEY,
  SANDBOX_PROVIDERS,
  connectionKeyOf,
  groupProvidersByBrand,
  type ProviderRow,
} from "@/lib/payments/catalog";
import { PaymentMethodsView } from "@/components/dashboard-team/payments/PaymentMethodsView";
import {
  ConnectProviderModal,
  type ConnectProbe,
  type ConnectSave,
} from "@/components/dashboard-team/payments/ConnectProviderModal";
import type { GetnetProbeResult } from "@/lib/payments/getnetProbe";
import {
  getnetSlotClearKeys,
  getnetSlotsFromKeys,
  getnetSlotsOf,
  type GetnetSlot,
} from "@/lib/payments/getnetSlots";
import { MpQrPosSetup } from "@/components/dashboard-team/payments/MpQrPosSetup";
import { DirectoInfo } from "@/components/dashboard-team/payments/DirectoInfo";
import { UalaBisInfo } from "@/components/dashboard-team/payments/UalaBisInfo";
import { ViumiInfo } from "@/components/dashboard-team/payments/ViumiInfo";
import { TaloInfo } from "@/components/dashboard-team/payments/TaloInfo";
import { DlocalGoInfo } from "@/components/dashboard-team/payments/DlocalGoInfo";
import { TransferAccountsSetup } from "@/components/dashboard-team/payments/TransferAccountsSetup";
import { MpRefundSetting } from "@/components/dashboard-team/payments/MpRefundSetting";
import type { Method, MpEnvChange } from "@/components/dashboard-team/payments/types";
import { ScopeBar, type ScopeSel } from "@/components/config/ScopedConfig";
import { useBranchContext } from "@/modules/branches/hooks";
import { posApi } from "@/modules/pos/api";
import { fetchMyMembership } from "@/lib/tenant/myMembership";
import { FallbackMethodPicker } from "@/components/dashboard-team/payments/FallbackMethodPicker";
import { fallbackOptions, readFallbackConfig, type ProviderStatus } from "@/lib/pos/tenders";

// Alcances con credencial propia (F17 · ADR-057). Sin la migración la RPC no
// existe: no hay credenciales por sucursal.
type SecretScope = { provider_key: string; store_id: string | null; keys: string[] };

// Configuración de medios de pago, agrupada por marca → canal (QR + link ·
// Point). Este componente sólo trae datos y guarda; la vista vive en
// components/dashboard-team/payments/*. PROVIDER_FEATURE decide qué canal se
// puede ACTIVAR acá; el bloqueo real es el trigger de payments + las Edge.

async function invokeSecret(body: Record<string, unknown>) {
  const supabase = createClient();
  const { data, error } = await supabase.functions.invoke("set_payment_secret", { body });
  if (error) {
    // Non-2xx: el código estable viene en el cuerpo (p. ej. Getnet rechaza
    // credenciales de Checkout API / Plugin VTEX, ADR-069 adenda).
    const ctx = (error as { context?: Response }).context;
    const code = ctx ? ((await ctx.json().catch(() => null)) as { error?: string } | null)?.error : undefined;
    throw code ? new Error(code) : error;
  }
  if ((data as { error?: string })?.error) throw new Error((data as { error: string }).error);
}

// "Probar credenciales" de Getnet (ADR-065, ADR-069): la Edge prueba el slot
// pedido (Web Checkout o Checkout API) y no guarda nada. Sin secrets prueba
// la credencial guardada del alcance (con su propio ambiente).
async function probeGetnet(v: ConnectProbe, storeId: string | null): Promise<GetnetProbeResult> {
  const supabase = createClient();
  const api = v.slot === "checkout_api";
  const id = api ? v.secrets?.api_client_id : v.secrets?.client_id;
  const secret = api ? v.secrets?.api_client_secret : v.secrets?.client_secret;
  const { data, error } = await supabase.functions.invoke("getnet", {
    body: {
      action: "probe",
      slot: v.slot ?? "web_checkout",
      // Credencial guardada del slot Checkout API: la Edge usa su ambiente.
      ...(api && !id ? {} : { environment: v.env }),
      ...(id ? { client_id: id } : {}),
      ...(secret ? { client_secret: secret } : {}),
      ...(storeId ? { store_id: storeId } : {}),
    },
  });
  if (error) throw error;
  return data as GetnetProbeResult;
}

// "Probar conexión" de Ualá Bis (ADR-143): la Edge pide un token con las
// credenciales tipeadas (o, sin tipear, las guardadas del alcance). No guarda nada.
async function probeUalaBis(v: ConnectProbe, storeId: string | null): Promise<GetnetProbeResult> {
  const supabase = createClient();
  const { data, error } = await supabase.functions.invoke("ualabis", {
    body: {
      action: "probe",
      environment: v.env,
      ...(v.secrets?.username ? { username: v.secrets.username } : {}),
      ...(v.secrets?.client_id ? { client_id: v.secrets.client_id } : {}),
      ...(v.secrets?.client_secret_id ? { client_secret_id: v.secrets.client_secret_id } : {}),
      ...(storeId ? { store_id: storeId } : {}),
    },
  });
  if (error) throw error;
  return data as GetnetProbeResult;
}

// "Probar conexión" de Viumi (ADR-173): la Edge pide un token con las
// credenciales tipeadas (o, sin tipear, las guardadas del alcance). No guarda nada.
async function probeViumi(v: ConnectProbe, storeId: string | null): Promise<GetnetProbeResult> {
  const supabase = createClient();
  const { data, error } = await supabase.functions.invoke("viumi", {
    body: {
      action: "probe",
      environment: v.env,
      ...(v.secrets?.client_id ? { client_id: v.secrets.client_id } : {}),
      ...(v.secrets?.client_secret ? { client_secret: v.secrets.client_secret } : {}),
      ...(storeId ? { store_id: storeId } : {}),
    },
  });
  if (error) throw error;
  return data as GetnetProbeResult;
}

// "Probar conexión" de Talo (ADR-175): la Edge pide un token TL- con las
// credenciales tipeadas (o, sin tipear, las guardadas del alcance). No guarda nada.
// "Probar conexión" de dLocal Go (ADR-180): la Edge hace una consulta
// autenticada sin efectos con las credenciales tipeadas (o, sin tipear, las
// guardadas del alcance). No guarda nada.
async function probeDlocalGo(v: ConnectProbe, storeId: string | null): Promise<GetnetProbeResult> {
  const supabase = createClient();
  const { data, error } = await supabase.functions.invoke("dlocalgo", {
    body: {
      action: "probe",
      environment: v.env,
      ...(v.secrets?.api_key ? { api_key: v.secrets.api_key } : {}),
      ...(v.secrets?.secret_key ? { secret_key: v.secrets.secret_key } : {}),
      ...(storeId ? { store_id: storeId } : {}),
    },
  });
  if (error) throw error;
  return data as GetnetProbeResult;
}

async function probeTalo(v: ConnectProbe, storeId: string | null): Promise<GetnetProbeResult> {
  const supabase = createClient();
  const { data, error } = await supabase.functions.invoke("talo", {
    body: {
      action: "probe",
      environment: v.env,
      ...(v.secrets?.user_id ? { user_id: v.secrets.user_id } : {}),
      ...(v.secrets?.client_id ? { client_id: v.secrets.client_id } : {}),
      ...(v.secrets?.client_secret ? { client_secret: v.secrets.client_secret } : {}),
      ...(storeId ? { store_id: storeId } : {}),
    },
  });
  if (error) throw error;
  return data as GetnetProbeResult;
}

export function PaymentMethodsCard() {
  const supabase = createClient();
  const qc = useQueryClient();
  const { toast } = useToast();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [connectBrand, setConnectBrand] = useState<string | null>(null);
  const [plansFor, setPlansFor] = useState<{ key: string; name: string } | null>(null);
  // Credencial que se edita: del negocio (null) o de una sucursal.
  const [connectScope, setConnectScope] = useState<string | null>(null);
  const branchCtx = useBranchContext();
  const liveBranches = branchCtx.all.filter((b) => !b.deleted_at);

  // Resultado del redirect del OAuth de Mercado Pago (?mp=ok|err|denied).
  useEffect(() => {
    const mp = searchParams.get("mp");
    if (!mp) return;
    if (mp === "ok") toast({ title: "Mercado Pago conectado", variant: "success" });
    else if (mp === "denied") toast({ title: "Conexión cancelada", variant: "error" });
    else toast({ title: "No se pudo conectar Mercado Pago", variant: "error" });
    qc.invalidateQueries({ queryKey: ["tenant-payment-methods"] });
    router.replace("/configuracion");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  const { data: ctx } = useQuery({
    queryKey: ["my-payments-ctx"],
    queryFn: async (): Promise<{ tenantId: string; canManage: boolean } | null> => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return null;
      const mem = await fetchMyMembership<{ tenant_id: string; role: string }>(supabase, user, "tenant_id, role");
      if (!mem) return null;
      return { tenantId: mem.tenant_id, canManage: ["owner", "manager"].includes(mem.role) };
    },
  });
  const tenantId = ctx?.tenantId ?? "";

  // brand/channel pueden no existir todavía en la base (migración
  // 20261011150000): si el select falla, se reintenta sin ellas y la UI usa el
  // mapeo local de lib/payments/catalog.
  const { data: providers = [] } = useQuery({
    queryKey: ["payment-providers"],
    queryFn: async (): Promise<ProviderRow[]> => {
      const full = await supabase
        .from("payment_providers")
        .select("key, name, kind, sort, brand, channel")
        .eq("is_active", true)
        .order("sort");
      if (!full.error) return (full.data ?? []) as ProviderRow[];
      const { data } = await supabase
        .from("payment_providers")
        .select("key, name, kind, sort")
        .eq("is_active", true)
        .order("sort");
      return (data ?? []) as ProviderRow[];
    },
  });

  const { data: methods = [] } = useQuery({
    queryKey: ["tenant-payment-methods", tenantId],
    enabled: !!tenantId,
    queryFn: async (): Promise<Method[]> => {
      const { data } = await supabase
        .from("tenant_payment_methods")
        .select("provider_key, enabled, sandbox, surcharge_pct, config")
        .eq("tenant_id", tenantId);
      // Efectivo y transferencia sin fila cuentan como prendidos, igual que
      // en el POS (lib/payments/defaults).
      return withDefaultMethods((data ?? []) as Method[], (provider_key) => ({
        provider_key,
        enabled: true,
        sandbox: false,
        surcharge_pct: 0,
        config: null,
      }));
    },
  });

  const { data: secretScopes = [] } = useQuery({
    queryKey: ["payment-secret-scopes", tenantId],
    enabled: !!tenantId && liveBranches.length > 1,
    queryFn: async (): Promise<SecretScope[]> => {
      const { data, error } = await supabase.rpc("payment_secret_scopes" as never);
      if (error) return [];
      return (data ?? []) as SecretScope[];
    },
  });

  const byKey = useMemo(() => {
    const m = new Map<string, Method>();
    methods.forEach((x) => m.set(x.provider_key, x));
    return m;
  }, [methods]);

  const { data: gating } = useGating();
  // Planes de cuotas activos por medio: cantidad + tarjetas en cada canal.
  const { data: activePlans } = usePaymentPlans(null);
  const planSummary = useMemo(() => summarizePlans(activePlans ?? []), [activePlans]);
  const { data: plans = [] } = useGlobalPlansForUpgrade();
  const invalidate = () => qc.invalidateQueries({ queryKey: ["tenant-payment-methods", tenantId] });

  const upsertMethod = async (key: string, patch: Partial<Pick<Method, "enabled" | "sandbox" | "surcharge_pct">>) => {
    const cur = byKey.get(key);
    const { error } = await supabase.from("tenant_payment_methods").upsert(
      {
        tenant_id: tenantId,
        provider_key: key,
        enabled: patch.enabled ?? cur?.enabled ?? false,
        sandbox: patch.sandbox ?? cur?.sandbox ?? true,
        surcharge_pct: patch.surcharge_pct ?? cur?.surcharge_pct ?? 0,
      },
      { onConflict: "tenant_id,provider_key" },
    );
    if (error) throw error;
  };

  const save = useMutation({
    mutationFn: (v: { key: string; enabled?: boolean; surcharge_pct?: number }) =>
      upsertMethod(v.key, { enabled: v.enabled, surcharge_pct: v.surcharge_pct }),
    onSuccess: invalidate,
    onError: () => toast({ title: "No se pudo guardar", variant: "error" }),
  });

  // OAuth: pide la URL de autorización y redirige a Mercado Pago.
  const oauthStart = useMutation({
    mutationFn: async (storeId: string | null = null) => {
      const { data, error } = await supabase.functions.invoke("mp_oauth_start", {
        body: storeId ? { store_id: storeId } : {},
      });
      if (error) throw error;
      const res = data as { url?: string; error?: string };
      if (res?.error || !res?.url) throw new Error(res?.error ?? "no_url");
      return res.url;
    },
    onSuccess: (url) => {
      window.location.href = url;
    },
    onError: (e: Error) =>
      toast({
        title:
          e.message === "platform_not_configured"
            ? "Mercado Pago no está configurado por NinjaSoft todavía"
            : "No se pudo iniciar la conexión",
        variant: "error",
      }),
  });

  // Checkout propio de Getnet habilitado (flag PCI como booleano de la Edge,
  // ADR-069 adenda). Apagado: el asistente muestra sólo Web Checkout.
  const { data: getnetOwnCheckout = false } = useQuery({
    queryKey: ["getnet-own-checkout"],
    queryFn: () => posApi.getnetOwnCheckoutEnabled(),
    enabled: connectBrand !== null && connectionKeyOf(connectBrand) === "getnet",
    staleTime: 5 * 60_000,
  });

  if (!ctx || !ctx.canManage) return null;

  const brand = connectBrand ? BRAND_BY_KEY[connectBrand] : undefined;
  const connKey = connectBrand ? connectionKeyOf(connectBrand) : null;
  const connectChannels = connectBrand
    ? (groupProvidersByBrand(providers)
        .find((g) => g.brand.key === connectBrand)
        ?.channels.filter((c) => c.implemented) ?? [])
    : [];
  const channelNames = connectChannels.map((c) =>
    c.channel === "point" ? "la terminal Point" : c.channel === "manual" ? "la terminal sin integrar" : "QR y link",
  );
  const channelKeys = connectChannels.map((c) => c.key);

  // Guarda credenciales (y el ambiente elegido, en proveedores con prueba
  // real). Con sucursal, la credencial es propia de esa sucursal y el
  // ambiente sigue siendo el del negocio.
  const saveConnection = async (key: string, v: ConnectSave, storeId: string | null) => {
    await invokeSecret({
      provider_key: key,
      secrets: v.secrets ?? { access_token: v.token },
      // Getnet (ADR-069): cada slot se guarda sin pisar el otro.
      ...(v.merge ? { merge: true, remove: v.remove ?? [] } : {}),
      ...(storeId ? { store_id: storeId } : {}),
    });
    if (!storeId && v.env && SANDBOX_PROVIDERS.has(key)) await upsertMethod(key, { sandbox: v.env === "test" });
    await invalidate();
    await qc.invalidateQueries({ queryKey: ["payment-secret-scopes", tenantId] });
  };

  const scopeBranch = connectScope ? (liveBranches.find((b) => b.id === connectScope) ?? null) : null;
  const ownScopes = connKey
    ? secretScopes.filter((s) => s.provider_key === connKey && s.store_id)
    : [];
  const ownNames = ownScopes
    .map((s) => liveBranches.find((b) => b.id === s.store_id)?.name)
    .filter(Boolean) as string[];
  const tenantMethod = connKey ? byKey.get(connKey) : undefined;
  // En una sucursal, "conectado" es tener credencial propia.
  const scopedMethod: Method | undefined =
    connKey && connectScope
      ? ({
          ...(tenantMethod ?? { provider_key: connKey, enabled: false, sandbox: false, surcharge_pct: 0 }),
          config: {
            ...(tenantMethod?.config ?? {}),
            connected: ownScopes.some((s) => s.store_id === connectScope),
            test_connected: ownScopes.some(
              (s) => s.store_id === connectScope && s.keys.includes("test_access_token"),
            ),
          },
        } as Method)
      : tenantMethod;
  // Getnet: slots cargados en el alcance que se edita (ADR-069).
  const getnetSlots: Record<GetnetSlot, boolean> | undefined =
    connKey !== "getnet"
      ? undefined
      : connectScope
        ? getnetSlotsFromKeys(ownScopes.find((s) => s.store_id === connectScope)?.keys ?? [])
        : getnetSlotsOf(tenantMethod?.config ?? null);
  // PAY-18: medio de respaldo de la conexión (config.fallback, del negocio).
  // Sólo medios habilitados, conectados y con el plan confirmado.
  const statusRows: ProviderStatus[] = methods.map((m) => ({
    provider_key: m.provider_key,
    enabled: m.enabled,
    connected: Boolean(m.config?.connected),
    ...(m.provider_key === "getnet"
      ? (() => {
          const sl = getnetSlotsOf(m.config ?? null);
          return { web_checkout_connected: sl.web_checkout, checkout_api_connected: sl.checkout_api };
        })()
      : {}),
  }));
  const saveFallback = async (key: string, id: string | null) => {
    // Se relee la config para no pisar lo que guardaron las Edge (conexión).
    const { data: row, error: readErr } = await supabase
      .from("tenant_payment_methods")
      .select("config")
      .eq("tenant_id", tenantId)
      .eq("provider_key", key)
      .maybeSingle();
    if (readErr) throw readErr;
    if (!row) throw new Error("method_not_found");
    const next: Record<string, unknown> = { ...((row.config as Record<string, unknown> | null) ?? {}) };
    if (id) next.fallback = id;
    else delete next.fallback;
    const { error } = await supabase
      .from("tenant_payment_methods")
      .update({ config: next as never })
      .eq("tenant_id", tenantId)
      .eq("provider_key", key);
    if (error) throw error;
    await invalidate();
    await qc.invalidateQueries({ queryKey: ["pos", "payment-methods-status"] });
  };
  const fallbackSlot =
    brand && connKey && !connectScope && tenantMethod?.config?.connected ? (
      <FallbackMethodPicker
        brandName={brand.name}
        value={readFallbackConfig(tenantMethod.config)}
        options={fallbackOptions(connKey, statusRows, gating?.features)}
        onChange={(id) => saveFallback(connKey, id)}
      />
    ) : null;
  const clearGetnetSlot = async (slot: GetnetSlot) => {
    await invokeSecret({
      provider_key: "getnet",
      merge: true,
      secrets: {},
      remove: getnetSlotClearKeys(slot),
      ...(connectScope ? { store_id: connectScope } : {}),
    });
    await invalidate();
    await qc.invalidateQueries({ queryKey: ["payment-secret-scopes", tenantId] });
  };
  const scopeSel: ScopeSel = connectScope ? { scope: "store", id: connectScope } : { scope: "tenant" };
  const scopeSlot =
    liveBranches.length > 1 ? (
      <div className="space-y-2">
        <ScopeBar
          value={scopeSel}
          onChange={(s) => setConnectScope(s.scope === "store" ? s.id : null)}
          allowRegister={false}
          allowGroup={false}
        />
        <p className="text-xs text-muted-foreground">
          {connectScope
            ? `${scopeBranch?.name ?? "Esta sucursal"} usa sus propias credenciales si las cargás acá; si no, cobra con las del negocio.`
            : ownNames.length > 0
              ? `Con credenciales propias: ${ownNames.join(", ")}. El resto de las sucursales cobra con estas.`
              : "Todas las sucursales cobran con estas credenciales. Elegí una sucursal para cargarle las suyas."}
        </p>
      </div>
    ) : undefined;

  // MP: token de prueba (sin pisar producción) y ambiente (ADR-032).
  const changeMpEnv = async (v: MpEnvChange) => {
    if (v.testToken || v.clearTest) {
      await invokeSecret({
        provider_key: "mercadopago",
        merge: true,
        secrets: v.testToken ? { test_access_token: v.testToken } : {},
        remove: v.clearTest ? ["test_access_token"] : [],
      });
    }
    await upsertMethod("mercadopago", { sandbox: v.env === "test" });
    toast({
      title: v.env === "test" ? "Mercado Pago en modo prueba" : "Mercado Pago en producción",
      variant: "success",
    });
    await invalidate();
  };

  return (
    <>
      <PaymentMethodsView
        providers={providers}
        methods={methods}
        features={gating?.features}
        plans={plans}
        planSummary={planSummary}
        handlers={{
          onToggle: (key, enabled) => save.mutate({ key, enabled }),
          onSurcharge: (key, pct) => save.mutate({ key, surcharge_pct: pct }),
          onOpenPlans: (key, name) => setPlansFor({ key, name }),
          onConnect: (b) => setConnectBrand(b),
          renderChannelExtra: (key, m) =>
            key === "mercadopago" && m?.config?.connected ? (
              <div className="space-y-4">
                <MpQrPosSetup
                  method={m}
                  onReconnect={() => setConnectBrand("mercadopago")}
                  onOpenPlans={() => setPlansFor({ key: "mercadopago", name: "Mercado Pago" })}
                />
                <MpRefundSetting enabled={m?.config?.mp_refunds_enabled === true} />
              </div>
            ) : key === "transfer" ? (
              <TransferAccountsSetup
                showScreen={m?.config?.transfer_show_screen !== false}
                requireReference={m?.config?.transfer_require_reference === true}
              />
            ) : key === "directo" ? (
              <DirectoInfo connected={Boolean(m?.config?.connected)} onConnect={() => setConnectBrand("directo")} />
            ) : key === "ualabis" ? (
              <UalaBisInfo connected={Boolean(m?.config?.connected)} onConnect={() => setConnectBrand("ualabis")} />
            ) : key === "viumi" ? (
              <ViumiInfo connected={Boolean(m?.config?.connected)} onConnect={() => setConnectBrand("viumi")} />
            ) : key === "talo" ? (
              <TaloInfo connected={Boolean(m?.config?.connected)} onConnect={() => setConnectBrand("talo")} />
            ) : key === "dlocalgo" ? (
              <DlocalGoInfo connected={Boolean(m?.config?.connected)} onConnect={() => setConnectBrand("dlocalgo")} />
            ) : null,
        }}
      />

      {brand && connKey && (
        <ConnectProviderModal
          key={`${connKey}:${connectScope ?? "tenant"}`}
          open
          onOpenChange={(o) => {
            if (o) return;
            setConnectBrand(null);
            setConnectScope(null);
          }}
          brand={brand}
          providerKey={connKey}
          method={scopedMethod}
          channelNames={channelNames}
          channelKeys={channelKeys}
          scopeSlot={scopeSlot}
          scopeName={scopeBranch?.name ?? null}
          onSave={(v) => saveConnection(connKey, v, connectScope)}
          onDisconnect={async () => {
            await invokeSecret({
              provider_key: connKey,
              action: "clear",
              ...(connectScope ? { store_id: connectScope } : {}),
            });
            await invalidate();
            await qc.invalidateQueries({ queryKey: ["payment-secret-scopes", tenantId] });
          }}
          onProbe={
            connKey === "getnet"
              ? (v) => probeGetnet(v, connectScope)
              : connKey === "ualabis"
                ? (v) => probeUalaBis(v, connectScope)
                : connKey === "viumi"
                  ? (v) => probeViumi(v, connectScope)
                  : connKey === "talo"
                    ? (v) => probeTalo(v, connectScope)
                    : connKey === "dlocalgo"
                      ? (v) => probeDlocalGo(v, connectScope)
                      : undefined
          }
          getnetSlots={getnetSlots}
          getnetOwnCheckout={getnetOwnCheckout}
          onClearSlot={connKey === "getnet" ? clearGetnetSlot : undefined}
          fallbackSlot={fallbackSlot}
          onOAuth={connKey === "mercadopago" ? () => oauthStart.mutate(connectScope) : undefined}
          oauthPending={oauthStart.isPending}
          // El ambiente y el token de prueba son del negocio.
          onMpEnv={connKey === "mercadopago" && !connectScope ? changeMpEnv : undefined}
        />
      )}

      {/* Planes (cuotas por tarjeta + recargo). Se abren desde el canal que
          los usa; se guardan con su provider_key (MP: 'mercadopago'). */}
      {plansFor && (
        <PaymentPlansGridModal
          open
          onOpenChange={(o) => !o && setPlansFor(null)}
          providerKey={plansFor.key}
          providerName={plansFor.name}
        />
      )}
    </>
  );
}
