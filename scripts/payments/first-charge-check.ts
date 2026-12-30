// PAY-10 · Verificación de "primer cobro" de un intent de pago.
//
// Uso (desde la raíz del repo, con el .env.local que tiene la service role):
//   npx -y tsx scripts/payments/first-charge-check.ts <intent_id>
//
// Lee mp_payment_intents, payments, sales, webhook_events, settlement_lines,
// audit_logs y las tablas de devoluciones, y muestra un checklist ✓/✗
// (procedimiento por proveedor en docs/payments/primer-cobro.md).
//
// SOLO LECTURA: el cliente de Supabase usa un fetch que rechaza todo lo que no
// sea GET/HEAD, así que ningún bug de este script puede escribir en la base.
// Nunca imprime la clave ni datos crudos (after_data, raw, payloads): sólo
// ids, montos, estados y fechas. La service role vive sólo acá (server-side),
// nunca en el front.
//
// Sale con 0 si no hay ✗, 1 si hay alguno y 2 si no pudo correr.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  UUID_RE,
  buildFirstChargeChecklist,
  checklistExitCode,
  formatChecklist,
  readOnlyFetch,
  webhookRefs,
  type AuditRow,
  type FirstChargeRows,
  type IntentRow,
  type PaymentRow,
  type RefundRow,
  type SaleRow,
  type SettlementLineRow,
  type WebhookEventRow,
} from "./firstChargeChecklist";

const REFUND_TABLES = ["mp_refunds", "talo_refunds", "ualabis_refunds", "dlocalgo_refunds", "payway_refunds"] as const; // PAY-21: payway_refunds

function fail(msg: string): never {
  console.error(`first-charge-check: ${msg}`);
  process.exit(2);
}

function loadEnv() {
  for (const f of [".env.local", ".env"]) {
    const p = resolve(process.cwd(), f);
    if (existsSync(p)) loadEnvFile(p);
  }
}

type Unreadable = string[];

async function rowsOf<T>(
  label: string,
  unreadable: Unreadable,
  query: PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<T[]> {
  const { data, error } = await query;
  if (error) {
    unreadable.push(label);
    return [];
  }
  return (data ?? []) as T[];
}

async function collect(db: SupabaseClient, intentId: string): Promise<FirstChargeRows> {
  const unreadable: Unreadable = [];
  const { data: intentData, error: intentErr } = await db
    .from("mp_payment_intents")
    .select("*")
    .eq("id", intentId)
    .maybeSingle();
  if (intentErr) fail(`no se pudo leer mp_payment_intents (${intentErr.message})`);
  const intent = (intentData ?? null) as IntentRow | null;
  const empty: FirstChargeRows = {
    intent,
    payments: [],
    sale: null,
    webhookEvents: [],
    settlementLines: [],
    auditLogs: [],
    refunds: [],
    unreadable,
  };
  if (!intent) return empty;

  const payments = await rowsOf<PaymentRow>(
    "payments",
    unreadable,
    db.from("payments").select("id, sale_id, method, amount, reference, reconciled_at").eq("reference", intent.id),
  );
  const saleId = intent.sale_id ?? payments[0]?.sale_id ?? null;
  const sale = saleId
    ? ((
        await rowsOf<SaleRow>(
          "sales",
          unreadable,
          db.from("sales").select("id, number, status, total").eq("id", saleId).limit(1),
        )
      )[0] ?? null)
    : null;

  const webhookEvents = await rowsOf<WebhookEventRow>(
    "webhook_events",
    unreadable,
    db
      .from("webhook_events")
      .select("provider, function_name, status, http_status, payload_ref, created_at")
      .in("payload_ref", webhookRefs(intent))
      .gte("created_at", intent.created_at)
      .order("created_at", { ascending: true })
      .limit(200),
  );

  // Los ids son uuid de la base (validados): seguros para el filtro or().
  const payIds = payments.map((p) => p.id).filter((id) => UUID_RE.test(id));
  const orFilter = [`intent_id.eq.${intent.id}`, ...(payIds.length ? [`payment_id.in.(${payIds.join(",")})`] : [])].join(",");
  const settlementLines = await rowsOf<SettlementLineRow>(
    "settlement_lines",
    unreadable,
    db
      .from("settlement_lines")
      .select("id, provider_key, kind, match_status, gross, net, payment_id, intent_id")
      .or(orFilter)
      .limit(50),
  );

  const auditIds = [intent.id, ...(saleId ? [saleId] : [])];
  const auditLogs = await rowsOf<AuditRow>(
    "audit_logs",
    unreadable,
    db
      .from("audit_logs")
      .select("entity_type, entity_id, action, created_at")
      .in("entity_id", auditIds)
      .order("created_at", { ascending: true })
      .limit(200),
  );

  const refunds: RefundRow[] = [];
  for (const table of REFUND_TABLES) {
    const rows = await rowsOf<{ status: string; amount: number | string }>(
      table,
      unreadable,
      db.from(table).select("status, amount").eq("intent_id", intent.id),
    );
    for (const r of rows) refunds.push({ table, status: r.status, amount: r.amount });
  }

  return { intent, payments, sale, webhookEvents, settlementLines, auditLogs, refunds, unreadable };
}

async function main() {
  const intentId = (process.argv[2] ?? "").trim();
  if (!UUID_RE.test(intentId)) fail("uso: npx -y tsx scripts/payments/first-charge-check.ts <intent_id (uuid)>");

  loadEnv();
  const url = (process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url) fail("falta SUPABASE_URL o NEXT_PUBLIC_SUPABASE_URL");
  if (!key) fail("falta SUPABASE_SERVICE_ROLE_KEY");

  const db = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: readOnlyFetch },
  });

  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    fail("SUPABASE_URL inválida");
  }
  console.log(`Base: ${host} (sólo lectura)`);

  const rows = await collect(db, intentId);
  const items = buildFirstChargeChecklist(rows);
  console.log(formatChecklist(intentId, items, rows.unreadable));
  process.exit(checklistExitCode(items));
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : "error inesperado"));
