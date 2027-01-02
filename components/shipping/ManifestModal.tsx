"use client";

// "Manifiesto del día" (LOG-05, ADR-325): se elige logística, sucursal y
// fecha y se descarga el PDF con la lista de envíos, los bultos y la firma de
// quien retira. Sólo lee `shipments` (RLS del negocio y la sucursal); no llama
// al carrier ni agenda el retiro.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileDown } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/Toast";
import { ManifestDocument } from "@/components/shipping/ManifestDocument";
import { downloadInvoicePdf } from "@/lib/invoices/exportPdf";
import { buildManifest, isManifestDate, manifestFileName, todayAr } from "@/lib/shipping/manifest";
import { shippingErrorMessage } from "@/lib/shipping/form";
import { useManifestShipments } from "@/modules/shipping/hooks";
import type { ShippingProvider } from "@/modules/shipping/api";

export function ManifestModal({
  open,
  onOpenChange,
  providers,
  stores,
  business,
  defaultProvider,
  defaultStoreId,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  providers: ShippingProvider[];
  stores: { id: string; name: string }[];
  business: string;
  defaultProvider?: string | null;
  defaultStoreId?: string | null;
}) {
  const { toast } = useToast();
  const carriers = providers.filter((p) => p.status !== "planned");
  const [provider, setProvider] = useState("");
  const [storeId, setStoreId] = useState("");
  const [date, setDate] = useState(todayAr());
  const [busy, setBusy] = useState(false);
  const pdfRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setProvider((p) => p || defaultProvider || carriers[0]?.key || "");
    setStoreId((s) => s || defaultStoreId || stores[0]?.id || "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const valid = Boolean(provider && storeId && isManifestDate(date));
  const filter = valid ? { provider, storeId, date } : null;
  const { data: list = [], isLoading, error } = useManifestShipments(open ? filter : null);
  const manifest = useMemo(() => (filter ? buildManifest(list, filter) : null), [list, filter?.provider, filter?.storeId, filter?.date]); // eslint-disable-line react-hooks/exhaustive-deps
  const providerName = carriers.find((p) => p.key === provider)?.name ?? provider;
  const storeName = stores.find((s) => s.id === storeId)?.name ?? "Sucursal";

  async function download() {
    if (!pdfRef.current || !manifest) return;
    setBusy(true);
    try {
      await downloadInvoicePdf(pdfRef.current, manifestFileName(providerName, storeName, date));
    } catch (e) {
      toast({ title: shippingErrorMessage(e), variant: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Manifiesto del día"
      description="La lista de envíos que retira la logística, con bultos y firma del retiro."
      footer={
        <Button onClick={download} loading={busy} disabled={!manifest || manifest.rows.length === 0 || isLoading}>
          <FileDown size={16} /> Descargar PDF
        </Button>
      }
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <Select label="Logística" value={provider} onChange={setProvider} options={carriers.map((p) => ({ value: p.key, label: p.name }))} />
        <Select label="Sucursal" value={storeId} onChange={setStoreId} options={stores.map((s) => ({ value: s.id, label: s.name }))} />
        <Input label="Fecha" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      </div>
      <p className="mt-4 text-sm text-muted-foreground" aria-live="polite">
        {!valid
          ? "Elegí logística, sucursal y fecha."
          : isLoading
            ? "Buscando envíos…"
            : error
              ? shippingErrorMessage(error)
              : manifest && manifest.rows.length > 0
                ? `${manifest.totals.shipments} envíos · ${manifest.totals.packages} bultos`
                : "No hay envíos de esa logística y sucursal en ese día."}
      </p>
      {open &&
        manifest &&
        typeof document !== "undefined" &&
        createPortal(
          <div ref={pdfRef} aria-hidden className="pointer-events-none fixed -left-[9999px] top-0">
            <ManifestDocument
              manifest={manifest}
              business={business}
              providerName={providerName}
              storeName={storeName}
              generatedAt={new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })}
            />
          </div>,
          document.body,
        )}
    </Modal>
  );
}
