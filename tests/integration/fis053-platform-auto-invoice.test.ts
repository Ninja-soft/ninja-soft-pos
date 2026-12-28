// @vitest-environment node
// =============================================================================
// FIS-053 (ADR-245): facturación automática de la plataforma
// (migración 20270205150000_fis053_platform_auto_invoice).
//
//   · Con auto_invoice_enabled = false no cambia nada: un pago imputado no
//     programa ningún documento y el claim no devuelve nada.
//   · Prendido: un pago (billing_records → ledger → imputación FIFO) deja UN
//     documento programado; el claim lo devuelve con la deuda y los
//     destinatarios; complete encola el email con el PDF en
//     system_emails.attachments (FIS-052).
//   · Con demora, un contracargo dentro de la demora lo cancela.
//   · on_charge por negocio: el cargo programa y anularlo cancela.
//   · Permisos: sólo service_role usa el worker; el negocio no lee la tabla;
//     prender pide super_admin y el checklist de producción.
//
// Parte A: psql contra DB_URL, todo en una transacción que termina en
// ROLLBACK (el interruptor global no queda prendido para otras suites).
// Parte B: supabase-js con las variables SUPABASE_TEST_*. Sin ellas se saltea.
// NUNCA apuntar estas variables a producción.
// =============================================================================
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const DB_URL = process.env.DB_URL;
const isLocal = (() => {
  try {
    return ["127.0.0.1", "localhost", "host.docker.internal"].includes(new URL(DB_URL ?? "").hostname);
  } catch {
    return false;
  }
})();
const hasPsql = (() => {
  try {
    execFileSync("psql", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const sqlEnabled = Boolean(DB_URL && isLocal && hasPsql);

/** Corre SQL y devuelve las líneas `clave=valor` como objeto. */
function run(sql: string): Record<string, string> {
  const out = execFileSync("psql", [DB_URL!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    encoding: "utf8",
    input: sql,
  });
  const res: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const m = line.trim().match(/^([a-z0-9_]+)=(.*)$/);
    if (m) res[m[1]!] = m[2]!;
  }
  return res;
}

const T = "5e053053-0000-4000-8000-000000000001";

// Negocio en cuenta corriente con destinatario propio y un cargo vencido hoy.
const PRELUDE = `
begin;
insert into tenants (id, name, slug, status, industry) values ('${T}', 'FIS053 <Kiosco>', 'fis053-test', 'active', 'kiosco');
insert into tenant_billing_terms (tenant_id, billing_mode, send_to) values ('${T}', 'account', array['facturas@test.local']);
create temp table _c on commit drop as
  select platform_create_charge('${T}', null, 'one_off', 'Cuota de prueba', null, null, platform_ar_date(now()),
           '[{"source": "manual", "description": "Cuota de prueba", "amount_cents": 500000}]'::jsonb,
           'fis053:c1', null, 'staff', 'Cargo de prueba') as id;
`;

// Un pago por transferencia de $ 5.000 (lo ingesta el trigger de billing_records).
const PAY = (ref: string) => `
insert into billing_records (tenant_id, amount, currency, medium, receipt_ref, notes, paid_at)
values ('${T}', 5000, 'ARS', 'bank_transfer', '${ref}', 'Pago de prueba', now());
`;

describe.skipIf(!sqlEnabled)("FIS-053 · flujo en la base (psql, ROLLBACK)", () => {
  it("apagado: un pago imputado no programa nada y el claim no devuelve nada", () => {
    const r = run(`${PRELUDE}
update platform_billing_settings set auto_invoice_enabled = false where id;
${PAY("TRF-OFF")}
select 'docs=' || count(*) from platform_auto_documents where tenant_id = '${T}';
select 'alloc=' || count(*) from platform_allocations where tenant_id = '${T}';
select 'skipped=' || (platform_auto_invoice_claim(10) ->> 'skipped');
rollback;`);
    expect(r.alloc).not.toBe("0");
    expect(r.docs).toBe("0");
    expect(r.skipped).toBe("disabled");
  });

  it("prendido: pago → documento → claim → email encolado con el PDF adjunto", () => {
    const r = run(`${PRELUDE}
update platform_billing_settings set auto_invoice_enabled = true, invoice_trigger = 'on_payment', invoice_delay_days = 0 where id;
-- Sólo nuestro documento queda vencido para este claim.
update platform_auto_documents set scheduled_at = now() + interval '30 days' where status = 'scheduled';
${PAY("TRF-ON")}
select 'docs=' || count(*) from platform_auto_documents where tenant_id = '${T}' and status = 'scheduled' and source = 'payment';
create temp table _claim on commit drop as select platform_auto_invoice_claim(50) as r;
create temp table _it on commit drop as
  select i from _claim, jsonb_array_elements(r -> 'items') i where i ->> 'tenant_id' = '${T}';
select 'items=' || count(*) from _it;
select 'charges=' || jsonb_array_length(i -> 'charges') from _it;
select 'applied=' || (i #>> '{charges,0,applied_cents}') from _it;
select 'recipients=' || (i ->> 'recipients') from _it;
select 'status=' || status from platform_auto_documents where tenant_id = '${T}';
select 'done=' || platform_auto_invoice_complete((i ->> 'id')::uuid, jsonb_build_object(
  'bucket', 'system-email-attachments', 'path', '${T}/platform-billing/' || (i ->> 'id') || '.pdf',
  'filename', 'comprobante.pdf', 'content_type', 'application/pdf'))::text from _it;
select 'emails=' || count(*) from system_emails where tenant_id = '${T}' and attachments is not null;
select 'att=' || ((attachments -> 0 ->> 'path') like '${T}/platform-billing/%') from system_emails where tenant_id = '${T}' limit 1;
select 'subject=' || subject from system_emails where tenant_id = '${T}' limit 1;
select 'escaped=' || (html_content like '%FIS053 &lt;Kiosco&gt;%') from system_emails where tenant_id = '${T}' limit 1;
select 'audit=' || count(*) from audit_logs where tenant_id = '${T}' and action in ('platform_auto_document_scheduled', 'platform_auto_document_sent');
select 'hookfail=' || count(*) from audit_logs where tenant_id = '${T}' and action = 'platform_auto_document_hook_failed';
rollback;`);
    expect(r.docs).toBe("1");
    expect(r.items).toBe("1");
    expect(r.charges).toBe("1");
    expect(r.applied).toBe("500000");
    expect(r.recipients).toBe('["facturas@test.local"]');
    expect(r.status).toBe("processing");
    expect(JSON.parse(r.done!)).toEqual({ status: "sent", emails: 1 });
    expect(r.emails).toBe("1");
    expect(r.att).toBe("true");
    expect(r.subject).toMatch(/^Comprobante de pago NS-[0-9A-F]{10} de NinjaPos$/);
    expect(r.escaped).toBe("true");
    expect(r.audit).toBe("2");
    expect(r.hookfail).toBe("0");
  });

  it("con demora, el contracargo dentro de la demora cancela el documento", () => {
    const r = run(`${PRELUDE}
update platform_billing_settings set auto_invoice_enabled = true, invoice_trigger = 'on_payment', invoice_delay_days = 3 where id;
${PAY("TRF-CB")}
select 'future=' || (scheduled_at > now() + interval '2 days') from platform_auto_documents where tenant_id = '${T}';
create temp table _p on commit drop as
  select p.id, l.id as credit from platform_payments p join platform_ledger l on l.payment_id = p.id and l.kind = 'payment'
   where p.tenant_id = '${T}';
-- Mismo efecto que internal_billing_reverse_payment(p, 'chargeback', …).
update platform_allocations set released_at = now(), release_reason = 'Contracargo: prueba'
 where credit_movement_id = (select credit from _p) and released_at is null;
select platform_post_movement('${T}', 'payment_reversal', 500000, platform_ar_date(now()), platform_ar_date(now()),
                              'Contracargo del pago', 'Contracargo de prueba', null, (select id from _p), (select credit from _p),
                              'rev:fis053', null);
update platform_payments set status = 'charged_back' where id = (select id from _p);
select 'status=' || status || ':' || cancel_reason from platform_auto_documents where tenant_id = '${T}';
select 'docs=' || count(*) from platform_auto_documents where tenant_id = '${T}';
rollback;`);
    expect(r.future).toBe("true");
    expect(r.status).toBe("cancelled:chargeback");
    expect(r.docs).toBe("1");
  });

  it("on_charge por negocio: el cargo programa y anularlo cancela; excluido no programa", () => {
    const r = run(`${PRELUDE}
update platform_billing_settings set auto_invoice_enabled = true, invoice_trigger = 'on_payment', invoice_delay_days = 0 where id;
update tenant_billing_terms set invoice_trigger = 'on_charge' where tenant_id = '${T}';
create temp table _c2 on commit drop as
  select platform_create_charge('${T}', null, 'one_off', 'Cargo on_charge', null, null, platform_ar_date(now()),
           '[{"source": "manual", "description": "Cargo on_charge", "amount_cents": 300000}]'::jsonb,
           'fis053:c2', null, 'staff', 'Cargo de prueba') as id;
select 'scheduled=' || count(*) from platform_auto_documents where charge_id = (select id from _c2) and status = 'scheduled';
${PAY("TRF-OC")}
select 'paydocs=' || count(*) from platform_auto_documents where tenant_id = '${T}' and source = 'payment';
update platform_charges set status = 'voided', voided_at = now(), void_reason = 'Prueba' where id = (select id from _c2);
select 'voided=' || status || ':' || cancel_reason from platform_auto_documents where charge_id = (select id from _c2);
update tenant_billing_terms set auto_invoice_enabled = false where tenant_id = '${T}';
create temp table _c3 on commit drop as
  select platform_create_charge('${T}', null, 'one_off', 'Cargo excluido', null, null, platform_ar_date(now()),
           '[{"source": "manual", "description": "Cargo excluido", "amount_cents": 100000}]'::jsonb,
           'fis053:c3', null, 'staff', 'Cargo de prueba') as id;
select 'excluded=' || count(*) from platform_auto_documents where charge_id = (select id from _c3);
rollback;`);
    expect(r.scheduled).toBe("1");
    expect(r.paydocs).toBe("0");
    expect(r.voided).toBe("cancelled:charge_void");
    expect(r.excluded).toBe("0");
  });

  it("el checklist de producción da ok con emisor y certificado de producción (y no con homologación)", () => {
    const r = run(`begin;
select 'before=' || (_platform_auto_invoice_checklist() ->> 'ok');
update platform_issuer_profile set is_active = false where is_active;
update platform_issuer_profile
   set is_active = true, cuit = '30000000007', razon_social = 'Emisor de prueba', iva_condition = 'responsable_inscripto',
       domicilio_comercial = 'Calle de prueba 123'
 where environment = 'produccion';
select 'nocert=' || (_platform_auto_invoice_checklist() ->> 'ok');
update arca_platform
   set cuit = '30000000007', cert_pem = '-----BEGIN CERTIFICATE-----x', key_enc = 'v1:x', not_after = now() + interval '30 days'
 where environment = 'produccion';
select 'after=' || (_platform_auto_invoice_checklist() ->> 'ok');
rollback;`);
    expect(r.before).toBe("false");
    expect(r.nocert).toBe("false");
    expect(r.after).toBe("true");
  });

  it("un pago en disputa se retiene sin cancelarse", () => {
    const r = run(`${PRELUDE}
update platform_billing_settings set auto_invoice_enabled = true, invoice_trigger = 'on_payment', invoice_delay_days = 0 where id;
update platform_auto_documents set scheduled_at = now() + interval '30 days' where status = 'scheduled';
${PAY("TRF-DIS")}
update platform_payments set status = 'in_dispute' where tenant_id = '${T}';
create temp table _claim on commit drop as select platform_auto_invoice_claim(50) as r;
select 'items=' || count(*) from _claim, jsonb_array_elements(r -> 'items') i where i ->> 'tenant_id' = '${T}';
select 'held=' || status || ':' || last_error || ':' || (scheduled_at > now() + interval '20 hours') from platform_auto_documents where tenant_id = '${T}';
rollback;`);
    expect(r.items).toBe("0");
    expect(r.held).toBe("scheduled:payment_not_approved:true");
  });

  it("un adjunto fuera de la carpeta del negocio se rechaza", () => {
    expect(() =>
      run(`${PRELUDE}
update platform_billing_settings set auto_invoice_enabled = true, invoice_trigger = 'on_payment', invoice_delay_days = 0 where id;
${PAY("TRF-BAD")}
update platform_auto_documents set status = 'processing' where tenant_id = '${T}';
select platform_auto_invoice_complete((select id from platform_auto_documents where tenant_id = '${T}'),
  '{"bucket": "system-email-attachments", "path": "platform/otro.pdf", "filename": "a.pdf", "content_type": "application/pdf"}'::jsonb);
rollback;`),
    ).toThrow(/invalid_attachment/);
  });
});

// --- Parte B: permisos por la API -------------------------------------------------
const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const apiEnabled = Boolean(URL_ && ANON && SERVICE);
const STAMP = `fis053-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

const ctx = {} as {
  admin: SupabaseClient;
  anon: SupabaseClient;
  tenant: string;
  userIds: string[];
  owner: SupabaseClient;
  adminStaff: SupabaseClient;
  superAdmin: SupabaseClient;
};

async function signIn(email: string, internalScope: boolean): Promise<SupabaseClient> {
  const client = createClient(URL_!, ANON!, {
    auth: { persistSession: false },
    ...(internalScope ? { global: { headers: { "x-ninja-scope": "internal" } } } : {}),
  });
  const { error } = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (error) throw error;
  return client;
}

async function makeUser(email: string, appMeta: Record<string, unknown>, membership?: { tenantId: string; role: string }) {
  const { data, error } = await ctx.admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true, app_metadata: appMeta });
  if (error) throw error;
  const id = data.user!.id;
  await ctx.admin.from("users").upsert({ id, email, full_name: email.split("@")[0] });
  const level = appMeta.internal_level as string | undefined;
  if (level) await ctx.admin.from("users").update({ internal_level: level }).eq("id", id);
  if (membership) {
    await ctx.admin.from("tenant_users").insert({ tenant_id: membership.tenantId, user_id: id, role: membership.role, status: "active" });
  }
  ctx.userIds.push(id);
  return id;
}

describe.skipIf(!apiEnabled)("FIS-053 · permisos", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const { data, error } = await ctx.admin
      .from("tenants")
      .insert({ name: `Auto ${STAMP}`, slug: STAMP, status: "active", industry: "kiosco" })
      .select("id")
      .single();
    if (error) throw error;
    ctx.tenant = (data as { id: string }).id;
    await makeUser(`owner-${STAMP}@test.local`, { current_tenant_id: ctx.tenant }, { tenantId: ctx.tenant, role: "owner" });
    await makeUser(`adm-${STAMP}@test.local`, { is_internal: true, internal_level: "admin" });
    await makeUser(`super-${STAMP}@test.local`, { is_internal: true, internal_level: "super_admin" });
    ctx.owner = await signIn(`owner-${STAMP}@test.local`, false);
    ctx.adminStaff = await signIn(`adm-${STAMP}@test.local`, true);
    ctx.superAdmin = await signIn(`super-${STAMP}@test.local`, true);
  }, 180_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    for (const id of ctx.userIds) {
      try {
        await ctx.admin.from("tenant_users").delete().eq("user_id", id);
        await ctx.admin.auth.admin.deleteUser(id);
      } catch {
        /* best effort */
      }
    }
  }, 120_000);

  it("el worker es sólo de service_role", async () => {
    for (const c of [ctx.anon, ctx.owner, ctx.superAdmin]) {
      for (const [fn, args] of [
        ["platform_auto_invoice_claim", { p_limit: 1 }],
        ["platform_auto_invoice_complete", { p_id: ctx.tenant, p_attachment: {} }],
        ["platform_auto_invoice_fail", { p_id: ctx.tenant, p_error: "x" }],
      ] as const) {
        const r = await rpc(c, fn, args);
        expect(r.error, fn).not.toBeNull();
      }
    }
  });

  it("el negocio no lee los documentos programados; anon no ve la configuración", async () => {
    const own = await ctx.owner.from("platform_auto_documents" as never).select("id").limit(1);
    expect(own.error !== null || (own.data ?? []).length === 0).toBe(true);
    const anon = await ctx.anon.from("platform_auto_documents" as never).select("id").limit(1);
    expect(anon.error !== null || (anon.data ?? []).length === 0).toBe(true);
    const cfg = await rpc(ctx.owner, "internal_billing_auto_invoice_config", { p_tenant: null });
    expect(cfg.error?.message).toMatch(/forbidden/);
  });

  it("prender pide super_admin y el checklist de producción", async () => {
    const adm = await rpc(ctx.adminStaff, "internal_billing_set_auto_invoice_settings", {
      p_data: { auto_invoice_enabled: true },
      p_reason: "Prueba de admin",
    });
    expect(adm.error?.message).toMatch(/forbidden/);
    const cfg = await rpc(ctx.superAdmin, "internal_billing_auto_invoice_config", { p_tenant: null });
    expect(cfg.error).toBeNull();
    const c = cfg.data as { can_configure: boolean; checklist: { ok: boolean }; settings: { auto_invoice_enabled: boolean } };
    expect(c.can_configure).toBe(true);
    expect(c.settings.auto_invoice_enabled).toBe(false);
    // En la base de CI no hay emisor de producción con certificado.
    expect(c.checklist.ok).toBe(false);
    const sup = await rpc(ctx.superAdmin, "internal_billing_set_auto_invoice_settings", {
      p_data: { auto_invoice_enabled: true },
      p_reason: "Prueba de super_admin",
    });
    expect(sup.error?.message).toMatch(/checklist_incomplete/);
  });

  it("el override por negocio: admin sí, el dueño no", async () => {
    const own = await rpc(ctx.owner, "internal_billing_set_auto_invoice_terms", {
      p_tenant: ctx.tenant,
      p_data: { auto_invoice_enabled: false },
      p_reason: "Prueba del dueño",
    });
    expect(own.error?.message).toMatch(/forbidden/);
    const adm = await rpc(ctx.adminStaff, "internal_billing_set_auto_invoice_terms", {
      p_tenant: ctx.tenant,
      p_data: { invoice_trigger: "on_charge", invoice_delay_days: 2 },
      p_reason: "Prueba de admin",
    });
    expect(adm.error).toBeNull();
    const bad = await rpc(ctx.adminStaff, "internal_billing_set_auto_invoice_terms", {
      p_tenant: ctx.tenant,
      p_data: { invoice_trigger: "otro" },
      p_reason: "Prueba de admin",
    });
    expect(bad.error?.message).toMatch(/invalid_auto_invoice_terms/);
    const cfg = await rpc(ctx.adminStaff, "internal_billing_auto_invoice_config", { p_tenant: ctx.tenant });
    const t = (cfg.data as { tenant: { invoice_trigger: string; invoice_delay_days: number; effective: { enabled: boolean } } }).tenant;
    expect(t.invoice_trigger).toBe("on_charge");
    expect(t.invoice_delay_days).toBe(2);
    expect(t.effective.enabled).toBe(false);
  });
});
