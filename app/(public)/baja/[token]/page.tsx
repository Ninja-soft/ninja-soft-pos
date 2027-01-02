"use client";

// Baja de los recordatorios automáticos por email (PRD-26 · ADR-337). La abre
// el cliente final desde el link del email, sin sesión. No da de baja al
// cargar: los antivirus de correo abren los links solos; hace falta el botón.
// Página SIEMPRE clara (es del cliente final, fuera del tema del POS).
import { useState } from "react";
import { useParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { isUnsubToken, parseUnsubscribe, unsubscribeMessage, type UnsubscribeResult } from "@/lib/reminders/unsubscribe";

type Loose = { rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }> };

export default function ReminderUnsubscribePage() {
  const { token } = useParams<{ token: string }>();
  const valid = isUnsubToken(token);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<UnsubscribeResult | null>(valid ? null : { ok: false, reason: "invalid" });

  async function confirm() {
    setBusy(true);
    try {
      const { data, error } = await (createClient() as unknown as Loose).rpc("reminders_unsubscribe", {
        p_token: String(token).trim().toLowerCase(),
      });
      setResult(error ? { ok: false, reason: "error" } : parseUnsubscribe(data));
    } catch {
      setResult({ ok: false, reason: "error" });
    } finally {
      setBusy(false);
    }
  }

  const msg = result ? unsubscribeMessage(result) : null;
  return (
    <main style={{ background: "#f4f5f7", minHeight: "100dvh", color: "#1b1f2a" }} className="px-4 py-10">
      <div className="mx-auto w-full max-w-md rounded-xl bg-white p-8 text-center">
        {msg ? (
          <>
            <p className="text-lg font-bold">{msg.title}</p>
            <p className="mt-2 text-sm" style={{ color: "#6b7080" }}>
              {msg.body}
            </p>
          </>
        ) : (
          <>
            <p className="text-lg font-bold">Recordatorios por email</p>
            <p className="mt-2 text-sm" style={{ color: "#6b7080" }}>
              Si no querés recibir más recordatorios de turnos, cumpleaños y novedades de este negocio, tocá el botón.
            </p>
            <button
              type="button"
              onClick={() => void confirm()}
              disabled={busy}
              className="mt-6 min-h-11 w-full rounded-lg px-4 text-sm font-semibold text-white disabled:opacity-60"
              style={{ background: "#1b1f2a" }}
            >
              {busy ? "Dando de baja" : "No quiero recibir más recordatorios"}
            </button>
          </>
        )}
      </div>
    </main>
  );
}
