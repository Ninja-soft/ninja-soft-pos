// @vitest-environment node
// =============================================================================
// FIS-048 (ADR-250): documentos fiscales de la plataforma
// (migración 20270207160000_fis048_platform_documents).
//
// Parte A (psql contra DB_URL, cada caso en una transacción con ROLLBACK):
//   · Idempotencia: 5 encolados del mismo cargo = 1 documento.
//   · Claim: un documento en vuelo por serie; número único por serie; un
//     aprobado no cambia; Token y Sign no se guardan.
//   · platform_fiscal_pending → ND asociada a la factura y NC asociada a la
//     ND; el tope Σ NC ≤ total + Σ ND se aplica en el servidor.
//   · Emisor incompleto (hoy) o producción sin el checklist: nada se emite.
// Parte B (supabase-js con SUPABASE_TEST_*): aislamiento entre negocios, staff
// de Cobranzas sólo con el header interno, worker sólo service_role y
// guardarraíles de RLS en 0.
// NUNCA apuntar estas variables a producción: crea datos.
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

const T = "5e048048-0000-4000-8000-000000000001";
const PV = 4321;

// Negocio en cuenta corriente con un cargo de $ 5.000 y el emisor de
// homologación listo (sólo dentro de la transacción).
const PRELUDE = `
begin;
insert into tenants (id, name, slug, status, industry) values ('${T}', 'FIS048 Kiosco', 'fis048-test', 'active', 'kiosco');
insert into tenant_billing_terms (tenant_id, billing_mode) values ('${T}', 'account');
create temp table _c on commit drop as
  select platform_create_charge('${T}', null, 'one_off', 'Cuota de prueba', null, null, platform_ar_date(now()),
           '[{"source": "manual", "description": "Cuota de prueba", "amount_cents": 500000}]'::jsonb,
           'fis048:c1', null, 'staff', 'Cargo de prueba') as id;
update platform_issuer_profile set is_active = false where is_active and environment <> 'homologacion';
update platform_issuer_profile
   set is_active = true, cuit = '30000000007', razon_social = 'NinjaSoft prueba', iva_condition = 'responsable_inscripto',
       domicilio_comercial = 'Calle de prueba 123', pto_vta = ${PV}
 where environment = 'homologacion';
update arca_platform
   set cuit = '30000000007', cert_pem = '-----BEGIN CERTIFICATE-----x', key_enc = 'v1:x', not_after = now() + interval '30 days'
 where environment = 'homologacion';
`;

// Factura del cargo aprobada con el número n (claim → mark_sending → apply_result).
const APPROVE_INVOICE = (n: number) => `
create temp table _inv on commit drop as select platform_doc_enqueue_for_charge((select id from _c)) as id;
create temp table _cl on commit drop as select platform_doc_claim(50) as r;
select platform_doc_mark_sending((select id from _inv), jsonb_build_object('cbte_nro', ${n}, 'issue_date', platform_ar_date(now())));
select platform_doc_apply_result((select id from _inv), jsonb_build_object(
  'outcome', 'approved', 'cae', '75123456789012', 'cae_vto', platform_ar_date(now()) + 10, 'cbte_nro', ${n},
  'request_xml', '<Auth><ns1:Token>TOKENSECRETO</ns1:Token><Sign>FIRMASECRETA</Sign></Auth>'));
`;

describe.skipIf(!sqlEnabled)("FIS-048 · documentos en la base (psql, ROLLBACK)", () => {
  it("idempotencia: 5 encolados del mismo cargo = 1 documento, congelado con el emisor activo", () => {
    const r = run(`${PRELUDE}
create temp table _e (id uuid) on commit drop;
insert into _e select platform_doc_enqueue_for_charge((select id from _c));
insert into _e select platform_doc_enqueue_for_charge((select id from _c));
insert into _e select platform_doc_enqueue_for_charge((select id from _c));
insert into _e select platform_doc_enqueue_for_charge((select id from _c));
insert into _e select platform_doc_enqueue_for_charge((select id from _c));
select 'distinct=' || count(distinct id) from _e;
select 'docs=' || count(*) from platform_documents where tenant_id = '${T}';
select 'lines=' || count(*) || ':' || sum(amount_cents) from platform_document_lines where tenant_id = '${T}';
select 'snap=' || concat_ws(':', status, letter, cbte_tipo, environment, pto_vta, net_cents, iva_cents, total_cents,
                            (idempotency_key = 'inv:' || charge_id::text)::text, issuer ->> 'cuit', receptor ->> 'iva_condition')
  from platform_documents where tenant_id = '${T}';
select 'audit=' || count(*) from audit_logs where tenant_id = '${T}' and action = 'platform_document_enqueued';
rollback;`);
    expect(r.distinct).toBe("1");
    expect(r.docs).toBe("1");
    expect(r.lines).toBe("1:500000");
    // Emisor RI → consumidor final = B (tipo 6). IVA incluido: 500000 / 1,21.
    expect(r.snap).toBe(`pending:B:6:homologacion:${PV}:413223:86777:500000:true:30000000007:consumidor_final`);
    expect(r.audit).toBe("1");
  });

  it("claim: un documento en vuelo por serie; aprobado con CAE, sin Token ni Sign en el evento", () => {
    const r = run(`${PRELUDE}
create temp table _c2 on commit drop as
  select platform_create_charge('${T}', null, 'one_off', 'Cuota 2', null, null, platform_ar_date(now()),
           '[{"source": "manual", "description": "Cuota 2", "amount_cents": 300000}]'::jsonb,
           'fis048:c2', null, 'staff', 'Cargo de prueba') as id;
create temp table _d on commit drop as
  select platform_doc_enqueue_for_charge((select id from _c)) as a, platform_doc_enqueue_for_charge((select id from _c2)) as b;
create temp table _k1 on commit drop as select platform_doc_claim(50) as r;
create temp table _i1 on commit drop as
  select (i ->> 'id')::uuid as id, (i ->> 'recovering')::boolean as rec from _k1, jsonb_array_elements(r -> 'items') i
   where (i ->> 'id')::uuid in ((select a from _d), (select b from _d));
select 'first=' || count(*) || ':' || bool_or(rec) from _i1;
select 'sending=' || count(*) from platform_documents where tenant_id = '${T}' and status = 'sending';
create temp table _k2 on commit drop as select platform_doc_claim(50) as r;
select 'second=' || count(*) from _k2, jsonb_array_elements(r -> 'items') i
 where (i ->> 'id')::uuid in ((select a from _d), (select b from _d));
select 'marked=' || platform_doc_mark_sending((select id from _i1), jsonb_build_object('cbte_nro', 1, 'issue_date', platform_ar_date(now())));
select 'applied=' || (platform_doc_apply_result((select id from _i1), jsonb_build_object(
  'outcome', 'approved', 'cae', '75123456789012', 'cae_vto', platform_ar_date(now()) + 10, 'cbte_nro', 1,
  'request_xml', '<Auth><ns1:Token>TOKENSECRETO</ns1:Token><Sign>FIRMASECRETA</Sign></Auth>')) ->> 'status');
select 'event=' || outcome || ':' || (request_xml like '%TOKENSECRETO%' or request_xml like '%FIRMASECRETA%')
  from platform_document_events where document_id = (select id from _i1);
select 'audit=' || count(*) from audit_logs where entity_id = (select id from _i1) and action = 'platform_document_approved';
create temp table _k3 on commit drop as select platform_doc_claim(50) as r;
select 'third=' || count(*) from _k3, jsonb_array_elements(r -> 'items') i
 where (i ->> 'id')::uuid in ((select a from _d), (select b from _d)) and (i ->> 'id')::uuid <> (select id from _i1);
rollback;`);
    expect(r.first).toBe("1:false");
    expect(r.sending).toBe("1");
    expect(r.second).toBe("0");
    expect(r.marked).toBe("true");
    expect(r.applied).toBe("approved");
    expect(r.event).toBe("approved:false");
    expect(r.audit).toBe("1");
    expect(r.third).toBe("1");
  });

  it("un aprobado no cambia sus datos fiscales", () => {
    expect(() =>
      run(`${PRELUDE}
${APPROVE_INVOICE(1)}
update platform_documents set total_cents = 1, net_cents = 1, iva_cents = 0 where id = (select id from _inv);
rollback;`),
    ).toThrow(/platform_document_immutable/);
  });

  it("el número es único por serie", () => {
    expect(() =>
      run(`${PRELUDE}
${APPROVE_INVOICE(7)}
insert into platform_documents (tenant_id, kind, charge_id, total_cents, net_cents, environment, pto_vta, cbte_tipo, letter,
                                cbte_nro, idempotency_key)
values ('${T}', 'invoice', (select id from _c), 100, 100, 'homologacion', ${PV}, 6, 'B', 7, 'fis048:dup');
rollback;`),
    ).toThrow(/platform_documents_number_uidx/);
  });

  it("platform_fiscal_pending → ND asociada a la factura y NC asociada a la ND, con el tope en el servidor", () => {
    const r = run(`${PRELUDE}
${APPROVE_INVOICE(1)}
insert into platform_fiscal_pending (tenant_id, kind, concept, amount_cents, charge_id, idempotency_key, note)
values ('${T}', 'debit_note', 'interest_collected', 10000, (select id from _c), 'nd:a:fis048-test', 'ND de prueba');
create temp table _f on commit drop as
  select id as nd from platform_fiscal_pending where idempotency_key = 'nd:a:fis048-test';
insert into platform_fiscal_pending (tenant_id, kind, concept, amount_cents, charge_id, assoc_id, idempotency_key)
values ('${T}', 'credit_note', 'interest_waiver', 4000, (select id from _c), (select nd from _f), 'nc:w:fis048-ok'),
       ('${T}', 'credit_note', 'interest_waiver', 999999, (select id from _c), (select nd from _f), 'nc:w:fis048-big');
select platform_doc_consume_fiscal_pending(500);
select 'nd=' || concat_ws(':', d.kind, d.letter, d.cbte_tipo, d.total_cents, (d.assoc_document_id = (select id from _inv))::text,
                          (f.document_id = d.id)::text)
  from platform_documents d join platform_fiscal_pending f on f.id = d.fiscal_pending_id
 where d.idempotency_key = 'nd:a:fis048-test';
-- La NC espera a que exista la ND: corre una segunda vuelta.
select platform_doc_consume_fiscal_pending(500);
select 'nc=' || concat_ws(':', d.kind, d.letter, d.cbte_tipo, d.total_cents,
                          (d.assoc_document_id = (select id from platform_documents where idempotency_key = 'nd:a:fis048-test'))::text)
  from platform_documents d where d.idempotency_key = 'nc:w:fis048-ok';
select 'big=' || count(*) from platform_documents where idempotency_key = 'nc:w:fis048-big';
select 'bigaudit=' || count(*) from audit_logs
 where action = 'platform_document_enqueue_failed' and after_data ->> 'error' = 'credit_note_exceeds_assoc'
   and entity_id = (select id from platform_fiscal_pending where idempotency_key = 'nc:w:fis048-big');
-- Tope directo sobre la factura: 500000 + 10000 (ND) = 510000.
create temp table _cap (msg text) on commit drop;
do $t$
begin
  begin
    insert into platform_documents (tenant_id, kind, assoc_document_id, total_cents, net_cents, idempotency_key)
    values ('${T}', 'credit_note', (select id from _inv), 510001, 510001, 'fis048:nc-over');
    insert into _cap values ('inserted');
  exception when others then
    insert into _cap values (sqlerrm);
  end;
  insert into platform_documents (tenant_id, kind, assoc_document_id, total_cents, net_cents, idempotency_key)
  values ('${T}', 'credit_note', (select id from _inv), 510000, 510000, 'fis048:nc-full');
  insert into _cap values ('full_ok');
end;
$t$;
select 'cap=' || string_agg(msg, '|' order by msg) from _cap;
rollback;`);
    expect(r.nd).toBe("debit_note:B:7:10000:true:true");
    expect(r.nc).toBe("credit_note:B:8:4000:true");
    expect(r.big).toBe("0");
    // Una falla auditada por vuelta (corrió dos veces); el pendiente sigue para revisión.
    expect(r.bigaudit).toBe("2");
    expect(r.cap).toBe("credit_note_exceeds_assoc|full_ok");
  });

  it("la ND sin factura del cargo espera; la NC de otro negocio no se asocia", () => {
    const r = run(`${PRELUDE}
insert into platform_fiscal_pending (tenant_id, kind, concept, amount_cents, charge_id, idempotency_key)
values ('${T}', 'debit_note', 'interest_collected', 10000, (select id from _c), 'nd:a:fis048-wait');
select 'res=' || ((platform_doc_consume_fiscal_pending(500) ->> 'waiting')::int >= 1);
select 'docs=' || count(*) from platform_documents where idempotency_key = 'nd:a:fis048-wait';
${APPROVE_INVOICE(1)}
insert into tenants (id, name, slug, status, industry) values ('5e048048-0000-4000-8000-000000000002', 'FIS048 Otro', 'fis048-otro', 'active', 'kiosco');
create temp table _x (msg text) on commit drop;
do $t$
begin
  insert into platform_documents (tenant_id, kind, assoc_document_id, total_cents, net_cents, idempotency_key)
  values ('5e048048-0000-4000-8000-000000000002', 'credit_note', (select id from _inv), 100, 100, 'fis048:nc-other');
  insert into _x values ('inserted');
exception when others then
  insert into _x values (sqlerrm);
end;
$t$;
select 'other=' || msg from _x;
rollback;`);
    expect(r.res).toBe("true");
    expect(r.docs).toBe("0");
    expect(r.other).toBe("assoc_other_tenant");
  });

  it("emisor incompleto (hoy, sin CUIT): el claim no emite nada", () => {
    const r = run(`${PRELUDE}
update platform_issuer_profile set cuit = null where environment = 'homologacion';
create temp table _i on commit drop as select platform_doc_enqueue_for_charge((select id from _c)) as id;
select 'claim=' || (platform_doc_claim(50) ->> 'skipped');
select 'status=' || status || ':' || attempts from platform_documents where id = (select id from _i);
rollback;`);
    expect(r.claim).toBe("issuer_not_ready");
    expect(r.status).toBe("pending:0");
  });

  it("producción no emite sin el checklist completo (§16.1)", () => {
    const r = run(`${PRELUDE}
update platform_issuer_profile set is_active = false where environment = 'homologacion';
update platform_issuer_profile
   set is_active = true, cuit = '30000000007', razon_social = 'NinjaSoft prueba', iva_condition = 'responsable_inscripto',
       domicilio_comercial = 'Calle de prueba 123', pto_vta = ${PV}, pto_vta_checked_at = now(), services_checked_at = now(),
       prod_probe_at = now()
 where environment = 'produccion';
update arca_platform
   set cuit = '30000000007', cert_pem = '-----BEGIN CERTIFICATE-----x', key_enc = 'v1:x', not_after = now() + interval '300 days'
 where environment = 'produccion';
select 'claim=' || (platform_doc_claim(50) ->> 'skipped');
select 'failing=' || string_agg(i ->> 'key', ',') from jsonb_array_elements(_platform_issuer_checklist('produccion') -> 'items') i
 where not (i ->> 'ok')::boolean;
rollback;`);
    expect(r.claim).toBe("issuer_not_ready");
    expect(r.failing).toBe("homologation");
  });
});

// --- Parte B: aislamiento y permisos por la API ----------------------------------
const URL_ = process.env.SUPABASE_TEST_URL;
const ANON = process.env.SUPABASE_TEST_ANON_KEY;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const apiEnabled = Boolean(URL_ && ANON && SERVICE);
const STAMP = `fis048-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Rls-test-1234!";
const PV_B = 9000 + Math.floor(Math.random() * 900);

type RpcResult = { data: unknown; error: { message: string } | null };
const rpc = (c: SupabaseClient, fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as Promise<RpcResult>;

const ctx = {} as {
  admin: SupabaseClient;
  anon: SupabaseClient;
  tenantA: string;
  tenantB: string;
  docA: string;
  draftA: string;
  docB: string;
  userIds: string[];
  ownerA: SupabaseClient;
  managerA: SupabaseClient;
  cashierA: SupabaseClient;
  ownerB: SupabaseClient;
  support: SupabaseClient;
  cobranzas: SupabaseClient;
  cobranzasPlain: SupabaseClient;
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

async function makeCharge(tenant: string, key: string): Promise<string> {
  const { data, error } = await rpc(ctx.admin, "platform_create_charge", {
    p_tenant: tenant,
    p_sub: null,
    p_kind: "one_off",
    p_description: "Cuota de prueba",
    p_start: null,
    p_end: null,
    p_due: new Date().toISOString().slice(0, 10),
    p_lines: [{ source: "manual", description: "Cuota de prueba", amount_cents: 500000 }],
    p_key: key,
    p_actor: null,
    p_source: "staff",
    p_reason: "Cargo de prueba",
  });
  if (error) throw new Error(error.message);
  return data as string;
}

let nro = Math.floor(Math.random() * 1_000_000) + 1;
async function insertDoc(tenant: string, charge: string, key: string, approved: boolean): Promise<string> {
  const row = approved
    ? {
        tenant_id: tenant,
        kind: "invoice",
        charge_id: charge,
        total_cents: 500000,
        net_cents: 413223,
        iva_cents: 86777,
        letter: "B",
        cbte_tipo: 6,
        environment: "produccion",
        pto_vta: PV_B,
        cbte_nro: nro++,
        issue_date: new Date().toISOString().slice(0, 10),
        cae: "75123456789012",
        status: "approved",
        idempotency_key: key,
      }
    : { tenant_id: tenant, kind: "invoice", charge_id: charge, total_cents: 500000, net_cents: 500000, status: "draft", idempotency_key: key };
  const { data, error } = await ctx.admin.from("platform_documents" as never).insert(row as never).select("id").single();
  if (error) throw new Error(error.message);
  const id = (data as { id: string }).id;
  const { error: lErr } = await ctx.admin
    .from("platform_document_lines" as never)
    .insert({ document_id: id, tenant_id: tenant, source: "manual", description: "Cuota", unit_cents: 500000, amount_cents: 500000 } as never);
  if (lErr) throw new Error(lErr.message);
  return id;
}

describe.skipIf(!apiEnabled)("FIS-048 · RLS y permisos de los documentos de plataforma", () => {
  beforeAll(async () => {
    ctx.admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    ctx.anon = createClient(URL_!, ANON!, { auth: { persistSession: false } });
    ctx.userIds = [];
    const mk = async (suffix: string) => {
      const { data, error } = await ctx.admin
        .from("tenants")
        .insert({ name: `Docs ${suffix} ${STAMP}`, slug: `${STAMP}-${suffix}`, status: "active", industry: "kiosco" })
        .select("id")
        .single();
      if (error) throw error;
      return (data as { id: string }).id;
    };
    ctx.tenantA = await mk("a");
    ctx.tenantB = await mk("b");
    const chA = await makeCharge(ctx.tenantA, `${STAMP}:a`);
    const chB = await makeCharge(ctx.tenantB, `${STAMP}:b`);
    ctx.docA = await insertDoc(ctx.tenantA, chA, `${STAMP}:inv-a`, true);
    ctx.draftA = await insertDoc(ctx.tenantA, chA, `${STAMP}:draft-a`, false);
    ctx.docB = await insertDoc(ctx.tenantB, chB, `${STAMP}:inv-b`, true);
    const { error: evErr } = await ctx.admin
      .from("platform_document_events" as never)
      .insert({ document_id: ctx.docA, tenant_id: ctx.tenantA, action: "FECAESolicitar", outcome: "approved" } as never);
    if (evErr) throw new Error(evErr.message);

    await makeUser(`owner-a-${STAMP}@test.local`, { current_tenant_id: ctx.tenantA }, { tenantId: ctx.tenantA, role: "owner" });
    await makeUser(`manager-a-${STAMP}@test.local`, { current_tenant_id: ctx.tenantA }, { tenantId: ctx.tenantA, role: "manager" });
    await makeUser(`cashier-a-${STAMP}@test.local`, { current_tenant_id: ctx.tenantA }, { tenantId: ctx.tenantA, role: "cashier" });
    await makeUser(`owner-b-${STAMP}@test.local`, { current_tenant_id: ctx.tenantB }, { tenantId: ctx.tenantB, role: "owner" });
    await makeUser(`support-${STAMP}@test.local`, { is_internal: true, internal_level: "support" });
    const cobId = await makeUser(`cob-${STAMP}@test.local`, { is_internal: true, internal_level: "support" });
    await makeUser(`adm-${STAMP}@test.local`, { is_internal: true, internal_level: "admin" });
    await makeUser(`super-${STAMP}@test.local`, { is_internal: true, internal_level: "super_admin" });
    await ctx.admin.from("platform_staff_permissions" as never).insert({ user_id: cobId, permission: "cobranzas" } as never);

    ctx.ownerA = await signIn(`owner-a-${STAMP}@test.local`, false);
    ctx.managerA = await signIn(`manager-a-${STAMP}@test.local`, false);
    ctx.cashierA = await signIn(`cashier-a-${STAMP}@test.local`, false);
    ctx.ownerB = await signIn(`owner-b-${STAMP}@test.local`, false);
    ctx.support = await signIn(`support-${STAMP}@test.local`, true);
    ctx.cobranzas = await signIn(`cob-${STAMP}@test.local`, true);
    ctx.cobranzasPlain = await signIn(`cob-${STAMP}@test.local`, false);
    ctx.adminStaff = await signIn(`adm-${STAMP}@test.local`, true);
    ctx.superAdmin = await signIn(`super-${STAMP}@test.local`, true);
  }, 180_000);

  afterAll(async () => {
    if (!ctx.admin) return;
    for (const id of ctx.userIds) {
      try {
        await ctx.admin.from("platform_staff_permissions" as never).delete().eq("user_id", id);
        await ctx.admin.from("tenant_users").delete().eq("user_id", id);
        await ctx.admin.auth.admin.deleteUser(id);
      } catch {
        /* best effort */
      }
    }
  }, 120_000);

  const ids = async (c: SupabaseClient, table: string, col = "id") => {
    const { data, error } = await c
      .from(table as never)
      .select(col)
      .in("tenant_id", [ctx.tenantA, ctx.tenantB]);
    if (error) return [];
    return ((data ?? []) as unknown as Record<string, string>[]).map((r) => r[col]!).sort();
  };

  it("el dueño y la encargada ven sólo los aprobados de su negocio; el cajero, nada", async () => {
    expect(await ids(ctx.ownerA, "platform_documents")).toEqual([ctx.docA]);
    expect(await ids(ctx.managerA, "platform_documents")).toEqual([ctx.docA]);
    expect(await ids(ctx.cashierA, "platform_documents")).toEqual([]);
    expect(await ids(ctx.ownerA, "platform_document_lines", "document_id")).toEqual([ctx.docA]);
    expect(await ids(ctx.ownerA, "platform_document_events")).toEqual([]);
  });

  it("aislamiento entre negocios", async () => {
    expect(await ids(ctx.ownerB, "platform_documents")).toEqual([ctx.docB]);
    expect(await ids(ctx.ownerB, "platform_document_lines", "document_id")).toEqual([ctx.docB]);
    expect(await ids(ctx.anon, "platform_documents")).toEqual([]);
  });

  it("staff: Cobranzas con el header interno lee todo; sin header o sin el permiso, nada", async () => {
    expect(await ids(ctx.cobranzas, "platform_documents")).toEqual([ctx.docA, ctx.draftA, ctx.docB].sort());
    expect((await ids(ctx.cobranzas, "platform_document_events")).length).toBe(1);
    expect(await ids(ctx.adminStaff, "platform_documents")).toEqual([ctx.docA, ctx.draftA, ctx.docB].sort());
    expect(await ids(ctx.cobranzasPlain, "platform_documents")).toEqual([]);
    expect(await ids(ctx.support, "platform_documents")).toEqual([]);
    expect(await ids(ctx.support, "platform_document_events")).toEqual([]);
  });

  it("nadie escribe por la API", async () => {
    for (const c of [ctx.ownerA, ctx.cobranzas, ctx.superAdmin]) {
      const ins = await c
        .from("platform_documents" as never)
        .insert({ tenant_id: ctx.tenantA, kind: "invoice", charge_id: ctx.tenantA, total_cents: 1, net_cents: 1, idempotency_key: `${STAMP}:x` } as never);
      expect(ins.error).not.toBeNull();
      const upd = await c
        .from("platform_documents" as never)
        .update({ email_status: "sent" } as never)
        .eq("id", ctx.docA)
        .select("id");
      expect(upd.error !== null || (upd.data ?? []).length === 0).toBe(true);
    }
    const { data } = await ctx.admin.from("platform_documents" as never).select("email_status").eq("id", ctx.docA).single();
    expect((data as unknown as { email_status: string }).email_status).toBe("not_sent");
  });

  it("el worker y el encolado son sólo de service_role", async () => {
    for (const c of [ctx.anon, ctx.ownerA, ctx.cobranzas, ctx.superAdmin]) {
      for (const [fn, args] of [
        ["platform_doc_claim", { p_limit: 1 }],
        ["platform_doc_mark_sending", { p_doc: ctx.docA, p: { cbte_nro: 1 } }],
        ["platform_doc_apply_result", { p_doc: ctx.docA, p: { outcome: "approved" } }],
        ["platform_doc_enqueue_for_charge", { p_charge: ctx.tenantA, p_scheduled_for: null }],
        ["platform_doc_consume_fiscal_pending", { p_limit: 1 }],
        ["platform_issuer_record_check", { p_env: "homologacion", p_check: "services", p_pto_vta: null }],
      ] as const) {
        const r = await rpc(c, fn, args);
        expect(r.error, fn).not.toBeNull();
      }
    }
  });

  it("el PV de la plataforma lo configura sólo super_admin, con motivo y auditoría", async () => {
    const adm = await rpc(ctx.adminStaff, "internal_set_platform_issuer_pos", { p_env: "homologacion", p_pto_vta: 4999, p_reason: "Prueba" });
    expect(adm.error?.message).toMatch(/forbidden/);
    const own = await rpc(ctx.ownerA, "internal_set_platform_issuer_pos", { p_env: "homologacion", p_pto_vta: 4999, p_reason: "Prueba" });
    expect(own.error?.message).toMatch(/forbidden/);
    const bad = await rpc(ctx.superAdmin, "internal_set_platform_issuer_pos", { p_env: "otro", p_pto_vta: 4999, p_reason: "Prueba" });
    expect(bad.error?.message).toMatch(/invalid_environment/);
    const { data: before } = await ctx.admin.from("platform_issuer_profile" as never).select("pto_vta").eq("environment", "homologacion").single();
    const prev = (before as unknown as { pto_vta: number | null }).pto_vta;
    const ok = await rpc(ctx.superAdmin, "internal_set_platform_issuer_pos", { p_env: "homologacion", p_pto_vta: 4999, p_reason: `Prueba ${STAMP}` });
    expect(ok.error).toBeNull();
    expect((ok.data as { environment: string }).environment).toBe("homologacion");
    const back = await rpc(ctx.superAdmin, "internal_set_platform_issuer_pos", { p_env: "homologacion", p_pto_vta: prev, p_reason: `Fin ${STAMP}` });
    expect(back.error).toBeNull();
    const { count } = await ctx.admin
      .from("audit_logs")
      .select("id", { count: "exact", head: true })
      .eq("action", "platform_issuer_pos_set")
      .eq("reason", `Prueba ${STAMP}`);
    expect(count).toBe(1);
  });

  it("guardarraíles de RLS en 0", async () => {
    for (const fn of ["rls_internal_scope_leaks", "rls_bare_current_tenant_policies", "rls_policies_without_initplan"]) {
      const { data, error } = await ctx.admin.rpc(fn as never);
      expect(error).toBeNull();
      expect(data ?? []).toHaveLength(0);
    }
  });
});
