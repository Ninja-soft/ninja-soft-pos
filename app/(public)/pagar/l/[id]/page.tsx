"use client";

// PAY-25 (ADR-300): página pública mínima de un link de pago reutilizable.
// Pide los datos del link a la Edge pública mp_payment_link (info) y, si está
// vivo, la preferencia de Checkout Pro (checkout) para redirigir a Mercado
// Pago. Monto fijo: redirige solo. Monto abierto: quien paga elige el monto.
// Vencido, sin usos, anulado o fuera del plan: lo dice y no cobra (lo decide
// el servidor, no esta página). El pago lo verifica mp_webhook.
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useParams } from "next/navigation";
import { CircleSlash, Loader2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { LogoNinjaPos } from "@/components/brand/Logo";
import { accentPalette } from "@/lib/payments/paywayCheckout";
import { publicLinkClosedMessage as closedMessage, type PublicLinkStatus } from "@/modules/payments/paymentLinks";

type Info = {
  status: PublicLinkStatus;
  title: string;
  amount: number | null;
  open_amount: boolean;
  expires_at: string;
  tenant_name: string;
  logo_url: string | null;
  accent: string | null;
};

const fmt = (n: number) => n.toLocaleString("es-AR", { style: "currency", currency: "ARS" });

export default function PaymentLinkPage() {
  const { id } = useParams<{ id: string }>();
  const [info, setInfo] = useState<Info | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [amount, setAmount] = useState("");
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoStarted = useRef(false);
  const pal = useMemo(() => accentPalette(info?.accent), [info?.accent]);

  async function checkout(amt?: number) {
    setPaying(true);
    setError(null);
    const supabase = createClient();
    const { data, error: err } = await supabase.functions.invoke("mp_payment_link", {
      body: { action: "checkout", link_id: id, ...(amt != null ? { amount: amt } : {}) },
    });
    const url = (data as { init_point?: string } | null)?.init_point;
    if (err || !url) {
      setPaying(false);
      setError("No pudimos abrir Mercado Pago. Probá de nuevo en un rato.");
      return;
    }
    window.location.assign(url);
  }

  useEffect(() => {
    let alive = true;
    (async () => {
      const supabase = createClient();
      const { data, error: err } = await supabase.functions.invoke("mp_payment_link", {
        body: { action: "info", link_id: id },
      });
      if (!alive) return;
      if (err || !data || !(data as Info).status) {
        setNotFound(true);
        return;
      }
      setInfo(data as Info);
    })();
    return () => {
      alive = false;
    };
  }, [id]);

  // Monto fijo: directo a Mercado Pago.
  useEffect(() => {
    if (!info || info.status !== "active" || info.open_amount || autoStarted.current) return;
    autoStarted.current = true;
    void checkout();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info]);

  const closed = notFound ? closedMessage("not_found") : info ? closedMessage(info.status) : null;
  const amt = Number(amount);
  const validAmount = Number.isFinite(amt) && amt >= 1;

  return (
    <div
      className="flex min-h-dvh flex-col bg-neutral-50 text-neutral-900"
      style={{ "--acc": pal.solid } as CSSProperties}
    >
      <main className="grid flex-1 place-items-center px-4 py-10">
        <div className="w-full max-w-sm rounded-lg border border-neutral-200 bg-white p-6 text-center">
          {info && (
            <div className="mb-6 flex flex-col items-center gap-3">
              {info.logo_url && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={info.logo_url} alt={info.tenant_name || "Logo del comercio"} className="h-16 w-16 rounded-lg object-contain" />
              )}
              {info.tenant_name && <p className="text-base font-semibold">{info.tenant_name}</p>}
            </div>
          )}

          {!info && !notFound ? (
            <Loader2 className="mx-auto animate-spin text-neutral-400" size={28} aria-label="Cargando" />
          ) : closed ? (
            <>
              <CircleSlash className="mx-auto text-neutral-400" size={40} aria-hidden />
              <p className="mt-4 font-semibold">{closed}</p>
              <p className="mt-1 text-sm text-neutral-500">Pedile un link nuevo al comercio.</p>
            </>
          ) : info ? (
            <>
              <h1 className="text-lg font-bold">{info.title}</h1>
              {info.open_amount ? (
                <div className="mt-4 text-left">
                  <label htmlFor="monto" className="text-sm font-medium">
                    Monto a pagar
                  </label>
                  <input
                    id="monto"
                    type="number"
                    inputMode="decimal"
                    min="1"
                    step="0.01"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className="mt-1 h-12 w-full rounded-md border border-neutral-300 px-3.5 text-base outline-none focus:border-[color:var(--acc)]"
                  />
                  <button
                    type="button"
                    disabled={!validAmount || paying}
                    onClick={() => checkout(Math.round(amt * 100) / 100)}
                    className="mt-4 h-12 w-full rounded-md bg-[color:var(--acc)] font-semibold text-white disabled:opacity-50"
                  >
                    {paying ? "Abriendo Mercado Pago…" : validAmount ? `Pagar ${fmt(amt)}` : "Pagar"}
                  </button>
                </div>
              ) : (
                <>
                  <p className="mt-2 text-2xl font-bold">{fmt(info.amount ?? 0)}</p>
                  <p className="mt-4 text-sm text-neutral-500">
                    {paying ? "Te llevamos a Mercado Pago…" : "Pagá con Mercado Pago."}
                  </p>
                  {!paying && (
                    <button
                      type="button"
                      onClick={() => checkout()}
                      className="mt-4 h-12 w-full rounded-md bg-[color:var(--acc)] font-semibold text-white"
                    >
                      Pagar con Mercado Pago
                    </button>
                  )}
                </>
              )}
              {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
            </>
          ) : null}
        </div>
      </main>
      <footer className="flex flex-col items-center gap-2 border-t border-neutral-200 px-4 py-5 text-xs text-neutral-500">
        <LogoNinjaPos className="h-6" />
        <a href="https://soft.ninja" target="_blank" rel="noopener noreferrer" className="hover:underline">
          Un software de Ninja Soft
        </a>
      </footer>
    </div>
  );
}
