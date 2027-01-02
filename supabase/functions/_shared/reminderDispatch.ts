// =============================================================================
// _shared/reminderDispatch.ts: corrida de los recordatorios automáticos por
// email (PRD-26 · ADR-337). Sin dependencias de Deno: la Edge reminders_email
// le pasa el puerto a la base y el envío real; Vitest le pasa fakes
// (tests/unit/reminderDispatch.test.ts), así los tests nunca mandan emails.
//
//   1. tick: reminders_tick encola en reminder_log + system_emails lo que
//      corresponde ahora (idempotente por índice único).
//   2. claim: reminders_claim toma un lote queued → sending (FOR UPDATE SKIP
//      LOCKED: dos corridas a la vez no toman la misma fila).
//   3. por cada uno: email del negocio listo → send; sin email → skipped
//      (tenant_email_not_configured); error del complemento NinjaSoft (cupo,
//      addon vencido: trae `reason`) → skipped con ese motivo; otro error →
//      failed. Nada se reintenta: a lo sumo un envío por recordatorio.
//   4. mark: reminders_mark deja el resultado en reminder_log y system_emails.
// =============================================================================

export interface ClaimedReminder {
  log_id: string;
  tenant_id: string;
  kind: string;
  recipient: string;
  subject: string;
  html: string;
}

export type ReminderOutcome = "sent" | "failed" | "skipped";

export interface ReminderPort<Cfg> {
  tick(limit: number): Promise<{ queued: number }>;
  claim(limit: number): Promise<ClaimedReminder[]>;
  mark(id: string, status: ReminderOutcome, error: string | null): Promise<void>;
  /** Config de email del negocio (null = no tiene). */
  tenantConfig(tenantId: string): Promise<Cfg | null>;
}

export interface SendArgs {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

export interface ReminderDeps<Cfg> {
  port: ReminderPort<Cfg>;
  ready(cfg: Cfg | null): boolean;
  send(tenantId: string, cfg: Cfg, args: SendArgs): Promise<void>;
}

export interface ReminderRunResult {
  queued: number;
  processed: number;
  sent: number;
  failed: number;
  skipped: number;
}

/** Tope de envíos por corrida (el resto sale en la próxima, cada 15 minutos). */
export const MAX_SENDS = 60;
/** Cuánto se encola como máximo por corrida (todos los negocios). */
export const TICK_LIMIT = 500;

function errText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 500);
}

/** Texto plano a partir del HTML del recordatorio (fallback para clientes sin HTML). */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function runReminders<Cfg>(
  deps: ReminderDeps<Cfg>,
  opts: { tickLimit?: number; maxSends?: number } = {},
): Promise<ReminderRunResult> {
  const { port } = deps;
  const { queued } = await port.tick(opts.tickLimit ?? TICK_LIMIT);
  const batch = await port.claim(opts.maxSends ?? MAX_SENDS);
  const res: ReminderRunResult = { queued, processed: batch.length, sent: 0, failed: 0, skipped: 0 };
  const cfgs = new Map<string, Cfg | null>();

  for (const r of batch) {
    if (!cfgs.has(r.tenant_id)) cfgs.set(r.tenant_id, await port.tenantConfig(r.tenant_id));
    const cfg = cfgs.get(r.tenant_id) ?? null;
    if (!cfg || !deps.ready(cfg)) {
      await port.mark(r.log_id, "skipped", "tenant_email_not_configured");
      res.skipped++;
      continue;
    }
    try {
      await deps.send(r.tenant_id, cfg, {
        to: r.recipient,
        subject: r.subject,
        html: r.html,
        text: htmlToText(r.html),
      });
      await port.mark(r.log_id, "sent", null);
      res.sent++;
    } catch (e) {
      const reason = (e as { reason?: unknown } | null)?.reason;
      if (typeof reason === "string" && reason) {
        // Complemento NinjaSoft: cupo del mes, addon vencido, dominio sin verificar.
        await port.mark(r.log_id, "skipped", reason);
        res.skipped++;
      } else {
        await port.mark(r.log_id, "failed", errText(e));
        res.failed++;
      }
    }
  }
  return res;
}
