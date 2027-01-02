// @vitest-environment node
// PRD-26 (ADR-337) · Recordatorios automáticos por email: corrida de la Edge
// con puerto y transporte FALSOS (nunca se manda un email real), link de baja
// y controles estáticos de la migración 20270219120000_prd26_recordatorios.sql.
// Lo que pasa contra la base (encolar, idempotencia, gating, baja) está en
// tests/integration/rls-prd26-recordatorios.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  htmlToText,
  runReminders,
  type ClaimedReminder,
  type ReminderOutcome,
  type ReminderPort,
  type SendArgs,
} from "@/supabase/functions/_shared/reminderDispatch";
import { isUnsubToken, parseUnsubscribe, unsubscribeMessage } from "@/lib/reminders/unsubscribe";
import { featureInfo } from "@/lib/saas/featureInfo";
import { diffPlans, type ComparableFeature, type ComparablePlan } from "@/lib/saas/planComparison";

const ROOT = join(__dirname, "..", "..");
const sql = readFileSync(join(ROOT, "supabase/migrations/20270219120000_prd26_recordatorios.sql"), "utf8").replace(/\r\n/g, "\n");
const code = sql.replace(/--.*$/gm, "");
const ws = (s: string) => s.replace(/\s+/g, " ").trim();
const body = (name: string) => {
  const i = code.indexOf(`create or replace function ${name}(`);
  expect(i, name).toBeGreaterThanOrEqual(0);
  const end = code.indexOf("$$;", code.indexOf("$$", i) + 2);
  return code.slice(i, end);
};

type Cfg = { ok: boolean };

function fakeWorld(rows: ClaimedReminder[], cfgs: Record<string, Cfg | null>) {
  const marks: { id: string; status: ReminderOutcome; error: string | null }[] = [];
  const sent: { tenant: string; args: SendArgs }[] = [];
  let queue = [...rows];
  const port: ReminderPort<Cfg> = {
    tick: async () => ({ queued: rows.length }),
    // Como reminders_claim: lo tomado sale de la cola (queued → sending).
    claim: async (limit) => {
      const batch = queue.slice(0, limit);
      queue = queue.slice(limit);
      return batch;
    },
    mark: async (id, status, error) => {
      marks.push({ id, status, error });
    },
    tenantConfig: async (t) => cfgs[t] ?? null,
  };
  return { port, marks, sent };
}

const row = (id: string, tenant = "t1", extra: Partial<ClaimedReminder> = {}): ClaimedReminder => ({
  log_id: id,
  tenant_id: tenant,
  kind: "appointment",
  recipient: `${id}@cliente.test`,
  subject: "Recordatorio de tu turno",
  html: "<div>Hola Ana:<br><br>Tu turno &amp; más</div>",
  ...extra,
});

describe("PRD-26 · corrida de la Edge (transporte falso)", () => {
  it("manda cada recordatorio una vez con el email del negocio y lo marca sent", async () => {
    const w = fakeWorld([row("a"), row("b")], { t1: { ok: true } });
    const r = await runReminders({
      port: w.port,
      ready: (c) => Boolean(c?.ok),
      send: async (tenant, _cfg, args) => {
        w.sent.push({ tenant, args });
      },
    });
    expect(r).toEqual({ queued: 2, processed: 2, sent: 2, failed: 0, skipped: 0 });
    expect(w.sent.map((s) => s.args.to)).toEqual(["a@cliente.test", "b@cliente.test"]);
    expect(w.sent[0]!.args.text).toBe("Hola Ana:\n\nTu turno & más");
    expect(w.marks).toEqual([
      { id: "a", status: "sent", error: null },
      { id: "b", status: "sent", error: null },
    ]);
  });

  it("dos corridas seguidas no repiten: lo tomado no vuelve a la cola", async () => {
    const w = fakeWorld([row("a")], { t1: { ok: true } });
    const deps = {
      port: w.port,
      ready: () => true,
      send: async (tenant: string, _c: Cfg, args: SendArgs) => {
        w.sent.push({ tenant, args });
      },
    };
    await runReminders(deps);
    const second = await runReminders(deps);
    expect(second.sent).toBe(0);
    expect(w.sent).toHaveLength(1);
  });

  it("sin email del negocio: skipped, no se manda (nunca con el de la plataforma)", async () => {
    const w = fakeWorld([row("a", "t2")], { t2: null });
    let calls = 0;
    const r = await runReminders({ port: w.port, ready: (c) => Boolean(c), send: async () => void calls++ });
    expect(calls).toBe(0);
    expect(r.skipped).toBe(1);
    expect(w.marks[0]).toEqual({ id: "a", status: "skipped", error: "tenant_email_not_configured" });
  });

  it("el cupo del complemento NinjaSoft (reason) queda skipped; otro error queda failed; nada se reintenta", async () => {
    const w = fakeWorld([row("a"), row("b")], { t1: { ok: true } });
    const r = await runReminders({
      port: w.port,
      ready: () => true,
      send: async (_t, _c, args) => {
        if (args.to.startsWith("a")) throw Object.assign(new Error("Se terminó el cupo"), { reason: "quota_exceeded" });
        throw new Error("smtp_send_timeout");
      },
    });
    expect(r).toMatchObject({ sent: 0, failed: 1, skipped: 1 });
    expect(w.marks).toEqual([
      { id: "a", status: "skipped", error: "quota_exceeded" },
      { id: "b", status: "failed", error: "smtp_send_timeout" },
    ]);
  });

  it("respeta el tope por corrida y lee la config una vez por negocio", async () => {
    const rows = Array.from({ length: 5 }, (_, i) => row(`r${i}`));
    const w = fakeWorld(rows, { t1: { ok: true } });
    let reads = 0;
    const port = { ...w.port, tenantConfig: async (t: string) => (reads++, w.port.tenantConfig(t)) };
    const r = await runReminders({ port, ready: () => true, send: async () => {} }, { maxSends: 3 });
    expect(r.processed).toBe(3);
    expect(reads).toBe(1);
  });

  it("htmlToText saca etiquetas y entidades", () => {
    expect(htmlToText('<div>A<br/>B &lt;b&gt; &quot;c&quot; &#39;d&#39;</div>')).toBe("A\nB <b> \"c\" 'd'");
  });
});

describe("PRD-26 · link de baja", () => {
  it("token de 64 hex", () => {
    expect(isUnsubToken("a".repeat(64))).toBe(true);
    expect(isUnsubToken("A".repeat(64))).toBe(true);
    expect(isUnsubToken("g".repeat(64))).toBe(false);
    expect(isUnsubToken("a".repeat(63))).toBe(false);
    expect(isUnsubToken(undefined)).toBe(false);
  });

  it("respuesta de la RPC y mensajes", () => {
    expect(parseUnsubscribe({ ok: true, business: "Pelu Ana", already: false })).toEqual({ ok: true, business: "Pelu Ana", already: false });
    expect(parseUnsubscribe({ ok: false, reason: "rate_limited" })).toEqual({ ok: false, reason: "rate_limited" });
    expect(parseUnsubscribe({ ok: false, reason: "otra" })).toEqual({ ok: false, reason: "error" });
    expect(parseUnsubscribe(null)).toEqual({ ok: false, reason: "error" });
    expect(unsubscribeMessage({ ok: true, business: "Pelu Ana", already: false }).body).toContain("Pelu Ana");
    expect(unsubscribeMessage({ ok: true, business: null, already: true }).title).toBe("Ya estabas dado de baja");
  });
});

describe("PRD-26 · feature de plan", () => {
  it("copy en featureInfo (desde Pro)", () => {
    expect(featureInfo("recordatorios_auto")).toMatchObject({ minPlan: "Pro" });
  });

  it("la comparación de planes la muestra como diferencia Start → Pro (derivada de la matriz)", () => {
    const features: ComparableFeature[] = [
      { key: "recordatorios_auto", label: "Recordatorios automáticos por email", grupo: "clientes", is_basic: false, sort: 136 },
    ];
    const start: ComparablePlan = { key: "start", name: "Start", sort: 1, modules: { recordatorios_auto: false } };
    const pro: ComparablePlan = { key: "pro", name: "Pro", sort: 2, modules: { recordatorios_auto: true } };
    expect(JSON.stringify(diffPlans(start, pro, features))).toContain("recordatorios_auto");
  });
});

describe("PRD-26 · migración", () => {
  it("feature OPTIONAL desde Pro, sólo donde falta; flag apagado por defecto con otra key", () => {
    expect(ws(code)).toContain("'clientes', false, 136)");
    expect(ws(code)).toContain("case when p.key in ('pro', 'business', 'enterprise') then true when p.key = 'start' then false");
    expect(ws(code)).toContain("not (coalesce(p.limits -> 'modules', '{}'::jsonb) ? 'recordatorios_auto')");
    expect(ws(code)).toMatch(/values \('reminders_engine', '\[per_tenant\][^']*', false\)/);
  });

  it("gating server-side: flag + feature + configuración en el tick, el claim y el guardado", () => {
    const tick = body("reminders_tick");
    expect(tick).toContain("_reminders_flag_on(v_s.tenant_id)");
    expect(tick).toContain("tenant_has_feature_for(v_s.tenant_id, 'recordatorios_auto')");
    expect(tick).toContain("where s.enabled");
    const claim = body("reminders_claim");
    expect(claim).toContain("not _reminders_flag_on(l.tenant_id)");
    expect(claim).toContain("tenant_has_feature_for(l.tenant_id, 'recordatorios_auto')");
    const save = body("reminder_settings_save");
    expect(save).toContain("raise exception 'feature_not_in_plan: recordatorios_auto'");
    expect(save).toContain("is_tenant_manager()");
    expect(save).toContain("insert into audit_logs");
  });

  it("idempotencia: índice único por recordatorio y on conflict do nothing", () => {
    expect(ws(code)).toContain("create unique index if not exists reminder_log_dedupe_uidx on reminder_log (tenant_id, customer_id, kind, ref_key)");
    expect(ws(body("reminders_tick"))).toContain("on conflict (tenant_id, customer_id, kind, ref_key) do nothing");
    expect(body("reminders_claim")).toContain("for update of l skip locked");
  });

  it("consentimiento, email válido y hora de Argentina", () => {
    const tick = body("reminders_tick");
    expect(tick).toContain("not c.reminders_opt_out");
    expect(tick).toContain("c.email is not null");
    expect(tick).toContain("'America/Argentina/Buenos_Aires'");
    expect(body("reminders_claim")).toContain("c.reminders_opt_out or c.deleted_at is not null");
  });

  it("service_role para el motor; anon sólo la baja; sin is_internal()", () => {
    for (const sig of ["reminders_tick(int)", "reminders_claim(int)", "reminders_mark(uuid, text, text)"]) {
      expect(ws(code)).toContain(`revoke all on function ${sig} from public, anon, authenticated;`);
      expect(ws(code)).toContain(`grant execute on function ${sig} to service_role;`);
    }
    expect(ws(code)).toContain("grant execute on function reminders_unsubscribe(text) to anon, authenticated;");
    expect(body("reminders_unsubscribe")).toContain("_public_rate_hit('reminders_unsubscribe:ip'");
    expect(code).not.toMatch(/\bis_internal\(\)/);
  });

  it("la plantilla escapa el HTML y el asunto no lleva caracteres de control", () => {
    const r = body("_reminder_render");
    expect(r).toContain("_reminder_fill(_reminder_escape(v_body), p_vars, true)");
    expect(r).toContain("'[[:cntrl:]]+'");
    expect(r).toContain("No quiero recibir más recordatorios");
  });
});
