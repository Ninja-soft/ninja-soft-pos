"use client";

// PLT-07 (ADR-336): diseño del comprobante por sucursal con vista previa.
// Configuración › Ticket, con el selector de alcance de H92 en una sucursal:
// modelo A4, modelo de ticket, color y logo del comprobante pisan el diseño
// del negocio (config_overrides, dominio "ticket", sólo scope store). El
// servidor valida los valores y exige tickets_pro para lo Pro (trigger
// config_overrides_invoice_style_guard); acá sólo se muestra el candado. La
// vista previa usa la marca efectiva de esa sucursal (textos, logo, contacto).
import { useMemo, useState } from "react";
import { Lock } from "lucide-react";
import { Callout } from "@/components/ui/Callout";
import { Segmented } from "@/components/ui/Segmented";
import { Select, type SelectOption } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import { SettingsCard } from "@/components/settings/Settings";
import { InheritBadge, useScopeNamer, type ScopeSel } from "@/components/config/ScopedConfig";
import { InvoiceDocument, type InvoiceFormat } from "@/components/invoices/InvoiceDocument";
import { InvoiceFit } from "@/components/invoices/InvoiceFit";
import { configErrorMessage, inheritState } from "@/lib/config/inheritance";
import { A4_MODELS, TICKET_MODELS, type ModelInfo } from "@/lib/invoices/models";
import { NINJA_POS_ACCENT, normalizeInvoiceStyle, resolveInvoiceStyle } from "@/lib/invoices/style";
import { previewBrand, sampleInvoice } from "@/lib/invoices/samples";
import { docOptions } from "@/lib/invoices/fromTicket";
import { useConfigMutations, useConfigOverrides, useStoreLogo } from "@/modules/config/hooks";
import { useInvoiceEntitlements, useInvoiceSettings } from "@/modules/invoices/hooks";
import { useTicketBranding } from "@/modules/tickets/hooks";

const HEX = /^#[0-9a-fA-F]{6}$/;
const INHERIT = "__inherit";

type Field = "invoice_model" | "ticket_model" | "invoice_accent" | "invoice_logo_url";

function modelOptions<K extends string>(models: ModelInfo<K>[], inherited: string, pro: boolean): SelectOption<string>[] {
  return [
    { value: INHERIT, label: `Igual que el negocio (${inherited})` },
    ...models.map((m) => ({
      value: m.key,
      label: m.name,
      description: m.pro && !pro ? "Requiere personalización de comprobantes" : undefined,
      icon: m.pro && !pro ? <Lock size={12} aria-hidden /> : undefined,
      disabled: m.pro && !pro,
    })),
  ];
}

export function BranchInvoiceStyle({ scope }: { scope: Exclude<ScopeSel, { scope: "tenant" }> }) {
  if (scope.scope !== "store") {
    return (
      <Callout tone="neutral">
        El diseño del comprobante (modelo, color y logo) se personaliza por sucursal. Elegí una sucursal arriba.
      </Callout>
    );
  }
  return <BranchInvoiceStyleEditor storeId={scope.id} />;
}

function BranchInvoiceStyleEditor({ storeId }: { storeId: string }) {
  const { toast } = useToast();
  const name = useScopeNamer();
  const { data: overrides } = useConfigOverrides();
  const { data: settings } = useInvoiceSettings();
  const { data: brand } = useTicketBranding(true, storeId);
  const storeLogo = useStoreLogo(storeId);
  const ent = useInvoiceEntitlements();
  const mut = useConfigMutations();
  const [format, setFormat] = useState<InvoiceFormat>("a4");
  // El selector de color dispara cambios mientras se arrastra: se guarda al soltar.
  const [accentDraft, setAccentDraft] = useState<string | null>(null);

  const ovs = overrides ?? [];
  const tenantStyle = normalizeInvoiceStyle(settings?.invoice_style ?? {});
  const own = ovs.find(
    (o) => !o.deleted_at && o.scope === "store" && o.scope_id === storeId && o.domain === "ticket" && (o.domain_key ?? "") === "",
  );
  const value = (f: Field): string | null => {
    const v = own?.patch?.[f];
    return typeof v === "string" && v ? v : null;
  };
  const custom = (f: Field) => inheritState(ovs, "store", storeId, "ticket", "", f) === "custom";

  const save = (f: Field, v: string | null) =>
    mut.set.mutate(
      v === null
        ? { scope: "store", scopeId: storeId, domain: "ticket", clear: [f] }
        : { scope: "store", scopeId: storeId, domain: "ticket", patch: { [f]: v } },
      { onError: (e) => toast({ title: configErrorMessage(e), variant: "error" }) },
    );

  const preview = useMemo(() => {
    const b = previewBrand(brand ?? null, "B");
    const override = accentDraft ? { ...(brand?.invoice_override ?? {}), invoice_accent: accentDraft } : (brand?.invoice_override ?? null);
    const style = resolveInvoiceStyle(settings?.invoice_style ?? {}, { ...b, invoice_override: override }, { pro: ent.pro, unbranded: ent.unbranded });
    return { style, doc: sampleInvoice("B", b, docOptions(style)) };
  }, [brand, settings, ent.pro, ent.unbranded, accentDraft]);

  const a4Name = A4_MODELS.find((m) => m.key === tenantStyle.a4_model)?.name ?? "Clásico";
  const ticketName = TICKET_MODELS.find((m) => m.key === tenantStyle.ticket_model)?.name ?? "Clásico";
  const accent = value("invoice_accent");
  const logo = value("invoice_logo_url");
  const busy = mut.set.isPending;
  const lock = !ent.pro ? <Lock size={12} className="inline text-muted-foreground" aria-label="Requiere personalización de comprobantes" /> : null;

  const row = (f: Field, label: string, control: React.ReactNode, hint?: string) => (
    <div className="flex flex-col gap-2 px-5 py-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 sm:max-w-[45%]">
        <p className="text-sm font-medium">{label}</p>
        <div className="mt-1">
          <InheritBadge custom={custom(f)} source={custom(f) ? undefined : "Todo el negocio"} onReset={() => save(f, null)} busy={busy} />
        </div>
        {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
      </div>
      <div className="min-w-0 sm:w-64">{control}</div>
    </div>
  );

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <SettingsCard
        title={`Diseño del comprobante · ${name("store", storeId)}`}
        description="Lo que no elijas acá sale del diseño del negocio."
      >
        {row(
          "invoice_model",
          "Modelo de factura A4",
          <Select
            aria-label="Modelo de factura A4"
            value={value("invoice_model") ?? INHERIT}
            options={modelOptions(A4_MODELS, a4Name, ent.pro)}
            onChange={(v) => save("invoice_model", v === INHERIT ? null : v)}
            disabled={busy}
          />,
        )}
        {row(
          "ticket_model",
          "Modelo de ticket",
          <Select
            aria-label="Modelo de ticket"
            value={value("ticket_model") ?? INHERIT}
            options={modelOptions(TICKET_MODELS, ticketName, ent.pro)}
            onChange={(v) => save("ticket_model", v === INHERIT ? null : v)}
            disabled={busy}
          />,
        )}
        {row(
          "invoice_accent",
          "Color del comprobante",
          <label className="flex items-center gap-2 text-sm">
            <input
              type="color"
              aria-label="Color del comprobante de la sucursal"
              className="h-8 w-12 cursor-pointer rounded border border-border bg-transparent disabled:cursor-not-allowed"
              value={accentDraft ?? (accent && HEX.test(accent) ? accent : brand?.accent && HEX.test(brand.accent) ? brand.accent : NINJA_POS_ACCENT)}
              onChange={(e) => setAccentDraft(e.target.value)}
              onBlur={() => {
                if (accentDraft && accentDraft !== accent) save("invoice_accent", accentDraft);
                setAccentDraft(null);
              }}
              disabled={busy || !ent.pro}
            />
            <span className="text-muted-foreground">{accent ?? "El del negocio"}</span>
            {lock}
          </label>,
        )}
        {row(
          "invoice_logo_url",
          "Logo del comprobante",
          <Select
            aria-label="Logo del comprobante"
            value={logo ? "store" : INHERIT}
            options={[
              { value: INHERIT, label: "Igual que el negocio" },
              {
                value: "store",
                label: "Logo de la sucursal",
                description: storeLogo ? undefined : "Subí el logo de la sucursal en Configuración › Marca",
                disabled: !storeLogo || !ent.pro,
                icon: !ent.pro ? <Lock size={12} aria-hidden /> : undefined,
              },
            ]}
            onChange={(v) => save("invoice_logo_url", v === INHERIT ? null : storeLogo)}
            disabled={busy}
          />,
          "Usa el logo de la sucursal aunque el negocio tenga un logo propio para comprobantes.",
        )}
      </SettingsCard>
      <SettingsCard title="Vista previa" description={`Factura B de ejemplo con los datos de ${name("store", storeId)}.`} padded>
        <div className="space-y-3">
          <Segmented
            value={format}
            onChange={setFormat}
            aria-label="Formato de la vista previa"
            options={[
              { value: "a4", label: "A4" },
              { value: "80", label: "80 mm" },
              { value: "58", label: "58 mm" },
            ]}
            size="sm"
          />
          <div className="overflow-hidden rounded-lg bg-white" data-testid="branch-invoice-preview">
            {format === "a4" ? (
              <div className="mx-auto max-w-[520px]">
                <InvoiceFit>
                  <InvoiceDocument doc={preview.doc} style={preview.style} format="a4" />
                </InvoiceFit>
              </div>
            ) : (
              <div className="flex justify-center bg-neutral-100 py-4">
                <InvoiceDocument doc={preview.doc} style={preview.style} format={format} />
              </div>
            )}
          </div>
        </div>
      </SettingsCard>
    </div>
  );
}
