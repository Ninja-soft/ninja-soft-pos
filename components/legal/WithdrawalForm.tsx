"use client";

// =============================================================================
// Botón de arrepentimiento público (FIS-055 · ADR-237, Res. 424/2020 SCI): sin
// registro ni sesión. Llama a public_withdrawal_request con la anon key; la
// base valida, limita por IP / email y devuelve el código de identificación,
// que se muestra en pantalla y llega por email. Texto legal en
// lib/legal/arrepentimiento.ts (a validar, FIS-056).
// =============================================================================

import { useState } from "react";
import { CheckCircle2, CircleAlert, Copy, Undo2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Callout } from "@/components/ui/Callout";
import { WITHDRAWAL_COPY as C, WITHDRAWAL_LEGAL_STATUS } from "@/lib/legal/arrepentimiento";

type Result = { ok: boolean; code: string | null };

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function withdrawalErrorMessage(raw: string): string {
  if (raw.includes("rate_limited")) return C.errors.rate_limited;
  if (raw.includes("invalid_email")) return C.errors.invalid_email;
  if (raw.includes("invalid_doc")) return C.errors.invalid_doc;
  return C.errors.generic;
}

export function WithdrawalForm() {
  const [email, setEmail] = useState("");
  const [doc, setDoc] = useState("");
  const [name, setName] = useState("");
  const [reason, setReason] = useState("");
  const [website, setWebsite] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; doc?: string }>({});
  const [result, setResult] = useState<Result | null>(null);
  const [copied, setCopied] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const digits = doc.replace(/\D/g, "");
    const fe: { email?: string; doc?: string } = {};
    if (!EMAIL_RE.test(email.trim())) fe.email = C.errors.invalid_email;
    if (digits.length < 7 || digits.length > 11) fe.doc = C.errors.invalid_doc;
    setFieldErrors(fe);
    if (fe.email || fe.doc) return;
    setBusy(true);
    try {
      const supabase = createClient() as unknown as {
        rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
      };
      const { data, error: err } = await supabase.rpc("public_withdrawal_request", {
        p_email: email.trim(),
        p_doc: digits,
        p_name: name.trim() || null,
        p_reason: reason.trim() || null,
        p_website: website || null,
      });
      if (err) {
        setError(withdrawalErrorMessage(err.message));
        return;
      }
      setResult(data as Result);
    } catch {
      setError(C.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    return (
      <div className="rounded-xl border border-border bg-card p-5 sm:p-6" role="status">
        <div className="flex items-center gap-2 text-success">
          <CheckCircle2 size={20} aria-hidden />
          <h2 className="text-lg font-semibold text-foreground">{C.done.title}</h2>
        </div>
        <p className="mt-2 text-sm text-muted-foreground">{C.done.body}</p>
        {result.code && (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <span
              data-testid="withdrawal-code"
              className="rounded-lg bg-muted px-3 py-2 font-mono text-lg font-semibold tracking-wide text-foreground"
            >
              {result.code}
            </span>
            <Button
              variant="secondary"
              size="sm"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(result.code ?? "");
                  setCopied(true);
                } catch {
                  /* sin portapapeles: el código se ve en pantalla */
                }
              }}
            >
              <Copy size={15} aria-hidden /> {copied ? "Copiado" : "Copiar"}
            </Button>
          </div>
        )}
        <p className="mt-4 text-sm text-muted-foreground">{C.done.next}</p>
      </div>
    );
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4 rounded-xl border border-border bg-card p-5 sm:p-6">
      <Input
        label={C.form.email}
        type="email"
        autoComplete="email"
        inputMode="email"
        required
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        error={fieldErrors.email}
        maxLength={254}
      />
      <Input
        label={C.form.doc}
        inputMode="numeric"
        required
        value={doc}
        onChange={(e) => setDoc(e.target.value)}
        error={fieldErrors.doc}
        hint={C.form.docHint}
        maxLength={14}
      />
      <Input
        label={C.form.name}
        autoComplete="name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        maxLength={120}
      />
      <div>
        <label htmlFor="withdrawal-reason" className="mb-2 block text-sm font-medium text-muted-foreground">
          {C.form.reason}
        </label>
        <textarea
          id="withdrawal-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={1000}
          rows={3}
          aria-describedby="withdrawal-reason-hint"
          className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <p id="withdrawal-reason-hint" className="mt-2 text-xs text-muted-foreground">
          {C.form.reasonHint}
        </p>
      </div>
      {/* Honeypot: oculto para personas; un bot que lo completa no genera pedido. */}
      <div aria-hidden="true" className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
        <label htmlFor="withdrawal-website">Sitio web</label>
        <input
          id="withdrawal-website"
          tabIndex={-1}
          autoComplete="off"
          value={website}
          onChange={(e) => setWebsite(e.target.value)}
        />
      </div>
      {error && (
        <Callout tone="danger" icon={CircleAlert}>
          <span role="alert">{error}</span>
        </Callout>
      )}
      <Button type="submit" size="lg" className="w-full" loading={busy}>
        <Undo2 size={17} aria-hidden /> {C.form.submit}
      </Button>
      <p className="text-xs text-muted-foreground">
        {C.legalNote} {WITHDRAWAL_LEGAL_STATUS}
      </p>
    </form>
  );
}
WithdrawalForm.displayName = "WithdrawalForm";
