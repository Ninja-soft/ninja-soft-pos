"use client";

// Credencial QR del cliente (HW-07 · ADR-327): ver, imprimir en etiqueta y
// compartir. El QR es `NSP1:cu:<token>`: el token es aleatorio y propio de la
// credencial (no es el id del cliente ni lleva datos personales). Escaneado
// en el POS asocia al cliente a la venta. "Generar otro" invalida el QR
// anterior y "Revocar" lo deja sin efecto.

import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Printer, RefreshCw, Share2, ShieldOff } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { SpinnerBlock } from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { LocalQr } from "@/components/pos/LocalQr";
import { encodePosCode } from "@/lib/barcode/posCodes";
import { qrSvgDataUrl } from "@/lib/qr/qrcode";
import { printTicketIsolated } from "@/lib/print/webPrint";
import { brandDisplayName } from "@/lib/branding/businessName";
import { errorDescription } from "@/lib/permissions/errors";
import { useTicketBranding } from "@/modules/tickets/hooks";
import { useCustomerQr } from "@/modules/customers/qr";

export interface CustomerQrTarget {
  id: string;
  name: string;
}

/** Etiqueta imprimible (rollo de 58/80 mm). */
export function CustomerQrLabel({
  code,
  customerName,
  businessName,
}: {
  code: string;
  customerName: string;
  businessName: string | null;
}) {
  return (
    <div
      data-testid="customer-qr-label"
      className="mx-auto w-[72mm] space-y-2 bg-white p-3 text-center font-mono text-[12px] leading-snug text-black"
    >
      {businessName && <p className="text-sm font-bold uppercase">{businessName}</p>}
      <p className="text-base font-black tracking-widest">CREDENCIAL DE CLIENTE</p>
      <p className="break-words">{customerName}</p>
      <div className="flex justify-center" data-customer-qr={code}>
        <LocalQr value={code} label="QR de la credencial del cliente" size={180} className="rounded-none border-0" />
      </div>
      <p>Mostralo en la caja para que te identifiquen.</p>
    </div>
  );
}

/** PNG del QR (para compartir), dibujado local sin servicios externos. */
async function qrPngFile(code: string, fileName: string): Promise<File> {
  const src = qrSvgDataUrl(code, "M", 4);
  if (!src) throw new Error("qr_too_long");
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("qr_image"));
    img.src = src;
  });
  const size = 600;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("qr_canvas");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, size, size);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, 0, 0, size, size);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
  if (!blob) throw new Error("qr_blob");
  return new File([blob], fileName, { type: "image/png" });
}

export function CustomerQrModal({
  customer,
  onOpenChange,
  canManage = true,
}: {
  customer: CustomerQrTarget | null;
  onOpenChange: (open: boolean) => void;
  /** Rotar / revocar (cajero o más). Solo lectura sólo la ve si ya existe. */
  canManage?: boolean;
}) {
  const { toast } = useToast();
  const printRef = useRef<HTMLDivElement>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [sharing, setSharing] = useState(false);
  const open = customer != null;
  const { query, rotate, revoke } = useCustomerQr(customer?.id ?? null, open);
  const { data: branding } = useTicketBranding(open);
  const businessName = branding ? brandDisplayName(branding, "") || null : null;
  const portal = typeof document !== "undefined" ? document.body : null;
  const code = query.data?.token ? encodePosCode("customer", query.data.token) : null;

  function print() {
    if (!printTicketIsolated(printRef.current)) toast({ title: "No se pudo imprimir", variant: "error" });
  }

  async function share() {
    if (!code || !customer) return;
    setSharing(true);
    try {
      const file = await qrPngFile(code, "credencial-cliente.png");
      if (typeof navigator !== "undefined" && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: "Credencial de cliente" });
      } else {
        const url = URL.createObjectURL(file);
        const a = document.createElement("a");
        a.href = url;
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (e) {
      if ((e as { name?: string })?.name !== "AbortError") {
        toast({ title: "No se pudo compartir la credencial", variant: "error" });
      }
    } finally {
      setSharing(false);
    }
  }

  function doRotate() {
    rotate.mutate(undefined, {
      onSuccess: () => toast({ title: "Credencial nueva: el QR anterior ya no sirve", variant: "success" }),
      onError: (e) => toast({ title: "No se pudo generar otra credencial", description: errorDescription(e), variant: "error" }),
    });
  }

  function doRevoke() {
    revoke.mutate(undefined, {
      onSuccess: () => {
        setConfirmRevoke(false);
        toast({ title: "Credencial revocada", variant: "success" });
        onOpenChange(false);
      },
      onError: (e) => toast({ title: "No se pudo revocar la credencial", description: errorDescription(e), variant: "error" }),
    });
  }

  const err = query.error instanceof Error ? query.error.message : "";

  return (
    <>
      <Modal
        open={open}
        onOpenChange={onOpenChange}
        title="Credencial QR del cliente"
        description="Escaneada en la caja, asocia a este cliente a la venta. El QR no lleva datos personales."
        footer={
          <>
            <Button variant="secondary" className="h-11" onClick={() => onOpenChange(false)}>
              Listo
            </Button>
            <Button variant="secondary" className="h-11" disabled={!code} loading={sharing} onClick={share}>
              <Share2 size={16} aria-hidden /> Compartir
            </Button>
            <Button className="h-11" disabled={!code} onClick={print}>
              <Printer size={16} aria-hidden /> Imprimir etiqueta
            </Button>
          </>
        }
      >
        {query.isLoading ? (
          <SpinnerBlock className="py-10" label="Preparando la credencial" />
        ) : !code ? (
          <p className="rounded-xl bg-muted/40 p-4 text-sm text-muted-foreground" role="alert">
            {err.includes("forbidden")
              ? "No tenés permiso para generar la credencial de este cliente."
              : err.includes("feature_not_in_plan")
                ? "Tu plan no incluye clientes."
                : "No se pudo preparar la credencial."}
          </p>
        ) : (
          <div className="space-y-3">
            <div className="max-h-[50vh] overflow-auto rounded-xl bg-white p-2" data-testid="customer-qr-preview">
              <CustomerQrLabel code={code} customerName={customer?.name ?? ""} businessName={businessName} />
            </div>
            {canManage && (
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" size="sm" loading={rotate.isPending} onClick={doRotate}>
                  <RefreshCw size={14} aria-hidden /> Generar otro QR
                </Button>
                <Button variant="secondary" size="sm" onClick={() => setConfirmRevoke(true)}>
                  <ShieldOff size={14} aria-hidden /> Revocar
                </Button>
              </div>
            )}
          </div>
        )}
        {code &&
          portal &&
          createPortal(
            <div ref={printRef} aria-hidden className="pointer-events-none fixed -left-[9999px] top-0">
              <div className="ticket-print">
                <div data-invoice-ticket="" data-paper="80" className="bg-white">
                  <CustomerQrLabel code={code} customerName={customer?.name ?? ""} businessName={businessName} />
                </div>
              </div>
            </div>,
            portal,
          )}
      </Modal>
      <ConfirmDialog
        open={confirmRevoke}
        onOpenChange={setConfirmRevoke}
        title="Revocar la credencial"
        description="El QR impreso o compartido deja de funcionar. Podés generar uno nuevo cuando quieras."
        confirmLabel="Revocar"
        danger
        loading={revoke.isPending}
        onConfirm={doRevoke}
      />
    </>
  );
}
