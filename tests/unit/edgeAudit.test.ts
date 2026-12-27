// @vitest-environment node
// =============================================================================
// Guard estático del criterio F2 sobre las Edges de plataforma (SEC-33 ·
// ADR-204, CLAUDE.md §3 regla 3). Toda Edge con guard de staff (is_internal,
// internal_level, rpc("internal_*")) o de cron (X-Cron-Secret) que escribe
// tablas directo con service_role (.from(t).insert|update|upsert|delete) tiene
// que dejar rastro en audit_logs (referencia a `audit_logs` o a
// writeEdgeAudit) o figurar en supabase/security/edge-audit-allowlist.json con
// motivo y con la lista EXACTA de escrituras que hace hoy.
// También prueba el armado puro de la fila (edgeAuditRow, mpLookupAuditRow).
// No necesita base: corre en el job `quality`.
// =============================================================================
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { edgeAuditRow, writeEdgeAudit, type AuditLogRow } from "@/supabase/functions/_shared/edgeAudit";
import { mpLookupAuditRow } from "@/supabase/functions/_shared/staff/audit";

const ROOT = path.resolve(__dirname, "..", "..");
const FUNCTIONS = path.join(ROOT, "supabase", "functions");
const ALLOWLIST = path.join(ROOT, "supabase", "security", "edge-audit-allowlist.json");

/** Saca comentarios (bloque y de línea; no corta los `://` de las URLs). */
export function stripTsComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1 ");
}

const PRIVILEGED = /\bis_internal\b|\binternal_level\b|x-cron-secret|\.rpc\(\s*["'`]internal_/i;
const WRITE = /\.from\(\s*["'`]([A-Za-z0-9_]+)["'`]\s*\)\s*\.(insert|update|upsert|delete)\(/g;
const AUDITS = /\baudit_logs\b|\bwriteEdgeAudit\(/;

export interface EdgeScan {
  edge: string;
  privileged: boolean;
  writes: string[];
  audits: boolean;
}

export function scanEdgeSource(edge: string, rawSrc: string): EdgeScan {
  const src = stripTsComments(rawSrc);
  const writes = new Set<string>();
  for (const m of src.matchAll(WRITE)) {
    if (m[1] !== "audit_logs") writes.add(`${m[1]}.${m[2]}`);
  }
  return { edge, privileged: PRIVILEGED.test(src), writes: [...writes].sort(), audits: AUDITS.test(src) };
}

function readEdge(dir: string): string {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
}

function scanAll(): EdgeScan[] {
  return fs
    .readdirSync(FUNCTIONS, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("_") && fs.existsSync(path.join(FUNCTIONS, d.name, "index.ts")))
    .map((d) => scanEdgeSource(d.name, readEdge(path.join(FUNCTIONS, d.name))));
}

interface AllowEntry {
  edge: string;
  writes: string[];
  reason: string;
}
const allow = JSON.parse(fs.readFileSync(ALLOWLIST, "utf8")) as { edges: AllowEntry[] };
const scans = scanAll();
const byName = new Map(scans.map((s) => [s.edge, s]));
const flagged = scans.filter((s) => s.privileged && s.writes.length > 0 && !s.audits);

describe("Edges de plataforma: escrituras directas auditadas (SEC-33)", () => {
  it("el detector reconoce Edges de staff y de cron", () => {
    for (const e of ["staff_payouts", "platform_billing", "platform_fx_sync", "platform_mp_reconcile", "internal_impersonate"]) {
      expect(byName.get(e)?.privileged, e).toBe(true);
    }
  });

  it("toda Edge de plataforma que escribe directo audita o está justificada", () => {
    const allowed = new Set(allow.edges.map((a) => a.edge));
    const missing = flagged.filter((s) => !allowed.has(s.edge)).map((s) => `${s.edge}: ${s.writes.join(", ")}`);
    expect(missing, "auditá con writeEdgeAudit (_shared/edgeAudit.ts) o justificá en edge-audit-allowlist.json").toEqual([]);
  });

  it("la allowlist está al día: misma lista de escrituras, motivo y sin entradas viejas", () => {
    for (const a of allow.edges) {
      const s = byName.get(a.edge);
      expect(s, `${a.edge} ya no existe`).toBeDefined();
      expect(a.reason.trim().length, `${a.edge} sin motivo`).toBeGreaterThan(30);
      expect(flagged.some((f) => f.edge === a.edge), `${a.edge} ya audita o no escribe: sacala de la allowlist`).toBe(true);
      expect([...a.writes].sort(), `${a.edge}: escrituras distintas de las justificadas`).toEqual(s!.writes);
    }
  });

  it("las Edges de SEC-33 auditan o sólo escriben por RPC que audita", () => {
    for (const e of ["staff_payouts", "platform_billing", "platform_fx_sync"]) expect(byName.get(e)?.audits, e).toBe(true);
    // Escribe sólo con platform_recon_begin/finish; finish graba audit_logs.
    expect(byName.get("platform_mp_reconcile")?.writes).toEqual([]);
  });

  it("detecta escrituras encadenadas e ignora comentarios y audit_logs", () => {
    const s = scanEdgeSource(
      "x",
      `// admin.from("a").insert({})\n/* .from("b").delete() */\nawait admin\n  .from("c")\n  .upsert(row);\nadmin.from("audit_logs").insert(r);\nfetch("https://x.y"); req.headers.get("X-Cron-Secret");`,
    );
    expect(s).toEqual({ edge: "x", privileged: true, writes: ["c.upsert"], audits: true });
  });
});

const ACTOR = "11111111-1111-4111-8111-111111111111";
const TENANT = "22222222-2222-4222-8222-222222222222";
const LOOKUP = "33333333-3333-4333-8333-333333333333";

describe("edgeAuditRow", () => {
  it("con usuario: actor_user_id y sin actor de sistema", () => {
    const r = edgeAuditRow({ edge: "e", actorUserId: ACTOR, tenantId: TENANT, entityType: "t", entityId: LOOKUP, action: "a", after: { k: 1 } });
    expect(r).toEqual({
      tenant_id: TENANT,
      actor_user_id: ACTOR,
      entity_type: "t",
      entity_id: LOOKUP,
      action: "a",
      before_data: null,
      after_data: { k: 1, edge: "e" },
      reason: null,
    });
  });

  it("sin usuario (cron): actor null y after_data.actor = system:<edge>; ids no uuid quedan null", () => {
    const r = edgeAuditRow({ edge: "platform_fx_sync", actorUserId: null, entityType: "platform_fx_run", entityId: "no-uuid", action: "platform_fx_sync" });
    expect(r.actor_user_id).toBeNull();
    expect(r.entity_id).toBeNull();
    expect(r.tenant_id).toBeNull();
    expect(r.after_data).toEqual({ edge: "platform_fx_sync", actor: "system:platform_fx_sync" });
  });

  it("writeEdgeAudit inserta en audit_logs y no tira si la base falla", async () => {
    const rows: AuditLogRow[] = [];
    const ok = { from: () => ({ insert: async (row: AuditLogRow) => (rows.push(row), { error: null }) }) };
    expect(await writeEdgeAudit(ok, edgeAuditRow({ edge: "e", actorUserId: ACTOR, entityType: "t", action: "a" }))).toBe(true);
    expect(rows).toHaveLength(1);
    const err = console.error;
    console.error = () => {};
    try {
      const bad = { from: () => ({ insert: async () => ({ error: { message: "boom" } }) }) };
      expect(await writeEdgeAudit(bad, rows[0]!)).toBe(false);
    } finally {
      console.error = err;
    }
  });
});

describe("mpLookupAuditRow (staff_payouts · mp_lookup)", () => {
  const summary = {
    id: "123",
    status: "approved",
    status_detail: "accredited",
    amount_cents: 150000,
    currency: "ARS",
    date_created: null,
    date_approved: null,
    description: null,
    operation_type: "money_transfer",
    payment_method_id: null,
    payer: { id: "9", email: "x@y.com", name: "Juan", identification: "20111111112" },
    collector_id: "7",
    counterpart: { name: "Juan", identification: "20111111112", account: "CBU", bank: "B" },
  };

  it("consulta ok: control, monto y cuenta, sin datos del pagador", () => {
    const r = mpLookupAuditRow({
      actorUserId: ACTOR,
      operationId: "123",
      expectedCents: 150000,
      lookupId: LOOKUP,
      summary,
      check: { ok: true, direction: "outgoing", issues: [] },
      error: null,
      account: { id: 7, nickname: "NINJASOFT" },
    });
    expect(r.actor_user_id).toBe(ACTOR);
    expect(r.tenant_id).toBeNull();
    expect(r.entity_type).toBe("staff_mp_lookup");
    expect(r.entity_id).toBe(LOOKUP);
    expect(r.action).toBe("staff_mp_lookup");
    expect(r.after_data).toMatchObject({
      operation_id: "123",
      expected_cents: 150000,
      ok: true,
      status: "approved",
      amount_cents: 150000,
      check_ok: true,
      direction: "outgoing",
      account: "NINJASOFT",
      edge: "staff_payouts",
    });
    const blob = JSON.stringify(r);
    expect(blob).not.toContain("x@y.com");
    expect(blob).not.toContain("20111111112");
  });

  it("consulta fallida: ok false con el error y sin fila de lookup", () => {
    const r = mpLookupAuditRow({
      actorUserId: ACTOR,
      operationId: "999",
      expectedCents: 1,
      lookupId: null,
      summary: null,
      check: null,
      error: "mp_not_found",
      account: null,
    });
    expect(r.entity_id).toBeNull();
    expect(r.after_data).toMatchObject({ ok: false, error: "mp_not_found", status: null, check_ok: null, issues: [] });
  });
});
