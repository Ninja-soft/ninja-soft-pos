// =============================================================================
// Edge Function: audit_anchor (SEC-40 · ADR-207): ancla diaria de la cadena de
// auditoría fuera de la base.
//
// Cron (pg_cron + pg_net, job `audit-anchor`, 03:00 ART): header
// X-Cron-Secret == platform_secrets('internal_cron').token.
// Lee audit_chain_heads, arma el documento del ancla del día (fecha ART) en
// JSON canónico y su sha256 (_shared/auditAnchor.ts) y lo manda a dos destinos:
//   1. email a operaciones: platform_secrets('audit_anchor').secrets.email
//      (uno o varios, separados por coma) o el secret AUDIT_ANCHOR_EMAIL, por
//      la cadena de proveedores del sistema (sendWithChain), con el JSON
//      adjunto;
//   2. bucket privado audit-anchors, objeto AAAA/MM/DD.json con upsert false:
//      si ya existe no se sobrescribe; se compara y se anota exists_same o
//      exists_different.
// La fila de audit_anchors se inserta primero (anchor_date unique: dos
// corridas el mismo día no duplican). El fallo de un destino no frena al otro
// y queda en destinations; una corrida posterior del mismo día reintenta sólo
// los destinos que fallaron, con las cabezas ya ancladas (mismo digest).
// Deja audit_logs (actor system:audit_anchor) antes de responder.
//
// Deploy: verify_jwt = true (el cron manda el anon key como Bearer para pasar
// el gateway; la autenticación real es el X-Cron-Secret).
// =============================================================================
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import {
  anchorDigest,
  anchorDocument,
  anchorObjectPath,
  artDate,
  base64Utf8,
  opsRecipients,
  pendingDestinations,
  type AnchorDocument,
  type DestinationResult,
} from "../_shared/auditAnchor.ts";
import { sendWithChain } from "../_shared/mailer.ts";
import { edgeAuditRow, writeEdgeAudit } from "../_shared/edgeAudit.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const BUCKET = "audit-anchors";
const PAGE = 1000;

addEventListener("unhandledrejection", (e) => {
  console.error("unhandledrejection:", (e as PromiseRejectionEvent).reason);
  (e as PromiseRejectionEvent).preventDefault();
});

const nowIso = () => new Date().toISOString();
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

interface AnchorRow {
  id: string;
  anchor_date: string;
  digest: string;
  heads: AnchorDocument["heads"];
  destinations: Record<string, DestinationResult | undefined> | null;
}

/** Todas las cabezas, paginadas (PostgREST corta en max_rows). */
async function readHeads(admin: SupabaseClient) {
  const out: Array<{ tenant_key: string; last_seq: number; last_hash: string | null }> = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await admin
      .from("audit_chain_heads")
      .select("tenant_key, last_seq, last_hash")
      .gt("last_seq", 0)
      .order("tenant_key", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`heads_failed: ${error.message}`);
    const rows = (data ?? []) as typeof out;
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

async function sendEmail(admin: SupabaseClient, doc: AnchorDocument, canonical: string, digest: string): Promise<DestinationResult> {
  try {
    const { data } = await admin.from("platform_secrets").select("secrets").eq("key", "audit_anchor").maybeSingle();
    const raw = (data?.secrets as { email?: unknown } | null)?.email ?? Deno.env.get("AUDIT_ANCHOR_EMAIL") ?? "";
    const to = opsRecipients(raw);
    if (to.length === 0) return { ok: false, status: "no_recipient", at: nowIso() };

    const subject = `Ancla de auditoría ${doc.anchor_date} · ${digest.slice(0, 12)}`;
    const text =
      `Ancla diaria de la cadena de auditoría de NinjaPos (ADR-207).\n\n` +
      `Fecha: ${doc.anchor_date}\nNegocios: ${doc.heads.length}\nsha256: ${digest}\n\n` +
      `Guardá este email: el digest es la copia de la cabeza de la cadena fuera de la base. ` +
      `Para verificar: select audit_chain_verify_anchor('${doc.anchor_date}') y comparar el digest.`;
    const html = `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;color:#111827;line-height:1.55">
  <p style="font-weight:600;margin:0 0 8px">Ancla de auditoría ${doc.anchor_date}</p>
  <p style="margin:0 0 4px">Negocios anclados: ${doc.heads.length}</p>
  <p style="margin:0 0 12px">sha256: <code style="word-break:break-all">${digest}</code></p>
  <p style="margin:0;color:#6b7280;font-size:13px">Guardá este email: el digest es la copia de la cabeza de la cadena fuera de la base. El JSON canónico va adjunto. Verificación: <code>select audit_chain_verify_anchor('${doc.anchor_date}')</code>.</p>
</div>`;
    const attachment = {
      filename: `audit-anchor-${doc.anchor_date}.json`,
      content: base64Utf8(canonical),
      contentType: "application/json",
    };
    const sent: string[] = [];
    const failed: string[] = [];
    let lastError = "";
    for (const addr of to) {
      const res = await sendWithChain(admin, { to: addr, subject, html, text, attachments: [attachment] });
      if (res.providerUsed) sent.push(addr);
      else {
        failed.push(addr);
        lastError = res.noProvider ? "no_provider" : res.lastError;
      }
    }
    if (sent.length === 0) return { ok: false, status: "failed", at: nowIso(), detail: lastError.slice(0, 500) };
    return {
      ok: true,
      status: failed.length ? "partial" : "sent",
      at: nowIso(),
      ...(failed.length ? { detail: `fallaron ${failed.length}: ${lastError}`.slice(0, 500) } : {}),
    };
  } catch (e) {
    return { ok: false, status: "error", at: nowIso(), detail: errText(e) };
  }
}

async function putObject(admin: SupabaseClient, doc: AnchorDocument, canonical: string): Promise<DestinationResult> {
  const path = anchorObjectPath(doc.anchor_date);
  try {
    const { error } = await admin.storage
      .from(BUCKET)
      .upload(path, new Blob([canonical], { type: "application/json" }), { contentType: "application/json", upsert: false });
    if (!error) return { ok: true, status: "stored", at: nowIso(), detail: path };

    const exists = /exist|duplicate|409/i.test(`${error.message} ${(error as { statusCode?: string }).statusCode ?? ""}`);
    if (!exists) return { ok: false, status: "failed", at: nowIso(), detail: errText(error.message) };

    // Ya estaba: no se sobrescribe. Se compara con lo que se iba a guardar.
    const { data: blob, error: dlErr } = await admin.storage.from(BUCKET).download(path);
    if (dlErr || !blob) return { ok: false, status: "exists_unreadable", at: nowIso(), detail: errText(dlErr?.message ?? "") };
    const same = (await blob.text()) === canonical;
    console.warn(JSON.stringify({ fn: "audit_anchor", step: "storage", path, exists: true, same }));
    return { ok: same, status: same ? "exists_same" : "exists_different", at: nowIso(), detail: path };
  } catch (e) {
    return { ok: false, status: "error", at: nowIso(), detail: errText(e) };
  }
}

async function run(admin: SupabaseClient) {
  const date = artDate(new Date());

  const { data: existing, error: exErr } = await admin
    .from("audit_anchors")
    .select("id, anchor_date, digest, heads, destinations")
    .eq("anchor_date", date)
    .maybeSingle();
  if (exErr) return json({ error: "anchor_read_failed", detail: exErr.message }, 500);

  let row = existing as AnchorRow | null;
  let created = false;
  if (!row) {
    const doc = anchorDocument(date, await readHeads(admin));
    const { digest } = await anchorDigest(doc);
    const { data: ins, error: insErr } = await admin
      .from("audit_anchors")
      .insert({ anchor_date: date, digest, heads: doc.heads, destinations: {} })
      .select("id, anchor_date, digest, heads, destinations")
      .single();
    if (insErr) {
      // Otra corrida del mismo día ganó la fila: se sigue con la suya.
      if (insErr.code !== "23505") return json({ error: "anchor_insert_failed", detail: insErr.message }, 500);
      const { data: again } = await admin
        .from("audit_anchors")
        .select("id, anchor_date, digest, heads, destinations")
        .eq("anchor_date", date)
        .maybeSingle();
      row = (again ?? null) as AnchorRow | null;
      if (!row) return json({ error: "anchor_race" }, 500);
    } else {
      row = ins as AnchorRow;
      created = true;
    }
  }

  // El documento sale de la fila (mismo digest que el que se guardó).
  const doc = anchorDocument(row.anchor_date, row.heads);
  const { canonical, digest } = await anchorDigest(doc);
  if (digest !== row.digest) {
    console.error(JSON.stringify({ fn: "audit_anchor", step: "digest", date, stored: row.digest, computed: digest }));
  }

  const pending = pendingDestinations(row.destinations);
  const [email, storage] = await Promise.all([
    pending.includes("email") ? sendEmail(admin, doc, canonical, digest) : Promise.resolve(undefined),
    pending.includes("storage") ? putObject(admin, doc, canonical) : Promise.resolve(undefined),
  ]);
  const destinations = {
    ...(row.destinations ?? {}),
    ...(email ? { email } : {}),
    ...(storage ? { storage } : {}),
  };
  if (pending.length > 0) {
    const { error: upErr } = await admin.from("audit_anchors").update({ destinations }).eq("id", row.id);
    if (upErr) console.error(JSON.stringify({ fn: "audit_anchor", step: "destinations", error: upErr.message }));
  }

  if (created || pending.length > 0) {
    await writeEdgeAudit(
      admin,
      edgeAuditRow({
        edge: "audit_anchor",
        actorUserId: null,
        entityType: "audit_anchors",
        entityId: row.id,
        action: created ? "audit_anchor_created" : "audit_anchor_retry",
        after: {
          anchor_date: row.anchor_date,
          digest: row.digest,
          heads: doc.heads.length,
          retried: pending,
          destinations: Object.fromEntries(Object.entries(destinations).map(([k, v]) => [k, v?.status ?? null])),
        },
      }),
    );
  }

  const ok = Object.values(destinations).every((d) => d?.ok);
  return json({
    ok,
    anchor_date: row.anchor_date,
    digest: row.digest,
    heads: doc.heads.length,
    created,
    retried: pending,
    destinations,
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

    const cronSecret = req.headers.get("X-Cron-Secret") ?? "";
    if (!cronSecret) return json({ error: "forbidden" }, 403);
    const { data: sec } = await admin.from("platform_secrets").select("secrets").eq("key", "internal_cron").maybeSingle();
    const token = (sec?.secrets as { token?: string } | null)?.token ?? "";
    if (!token || cronSecret !== token) return json({ error: "forbidden" }, 403);
    return await run(admin);
  } catch (e) {
    return json({ error: "internal", detail: errText(e) }, 500);
  }
});
