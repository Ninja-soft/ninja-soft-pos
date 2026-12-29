// @vitest-environment node
// =============================================================================
// FIS-049 (ADR-252): RPC del worker platform_invoicing
// (migración 20270207190000_fis049_platform_invoicing).
//
// psql contra DB_URL, cada caso en una transacción con ROLLBACK:
//   · platform_invoicing_context / platform_invoicing_due: sin CUIT (hoy) no
//     hay nada para hacer; con el emisor configurado y cola, sí.
//   · platform_doc_snapshot: documento congelado, líneas y última fecha de la
//     serie.
//   · platform_doc_set_pdf: sólo aprobados y sólo en la carpeta del negocio.
//   · platform_doc_link_auto_documents: el programado de FIS-053 encola la
//     factura de su cargo (idempotente) y guarda document_id.
// Las funciones nuevas no se ejecutan como anon ni authenticated (grants).
// NUNCA apuntar DB_URL a producción: crea datos.
// =============================================================================
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";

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

const T = "5e049049-0000-4000-8000-000000000001";
const PV = 4322;

const TENANT = `
begin;
insert into tenants (id, name, slug, status, industry) values ('${T}', 'FIS049 Kiosco', 'fis049-test', 'active', 'kiosco');
insert into tenant_billing_terms (tenant_id, billing_mode) values ('${T}', 'account');
create temp table _c on commit drop as
  select platform_create_charge('${T}', null, 'one_off', 'Cuota de prueba', null, null, platform_ar_date(now()),
           '[{"source": "manual", "description": "Cuota de prueba", "amount_cents": 500000}]'::jsonb,
           'fis049:c1', null, 'staff', 'Cargo de prueba') as id;
update platform_issuer_profile set is_active = false where is_active and environment <> 'homologacion';
update platform_issuer_profile set is_active = true where environment = 'homologacion';
`;

const ISSUER = `
update platform_issuer_profile
   set cuit = '30000000007', razon_social = 'NinjaSoft prueba', iva_condition = 'responsable_inscripto',
       domicilio_comercial = 'Calle de prueba 123', pto_vta = ${PV}
 where environment = 'homologacion';
update arca_platform
   set cuit = '30000000007', cert_pem = '-----BEGIN CERTIFICATE-----x', key_enc = 'v1:x', not_after = now() + interval '30 days'
 where environment = 'homologacion';
`;

const APPROVE = `
create temp table _inv on commit drop as select platform_doc_enqueue_for_charge((select id from _c)) as id;
-- Sin platform_doc_claim: su advisory lock lo comparten otras suites que corren
-- en paralelo (devolvería skipped: running). Se pone en vuelo a mano.
update platform_documents set status = 'sending', claimed_at = now(), attempts = 1 where id = (select id from _inv);
select platform_doc_mark_sending((select id from _inv), jsonb_build_object('cbte_nro', 9, 'issue_date', platform_ar_date(now())));
select platform_doc_apply_result((select id from _inv), jsonb_build_object(
  'outcome', 'approved', 'cae', '75123456789012', 'cae_vto', platform_ar_date(now()) + 10, 'cbte_nro', 9));
`;

describe.skipIf(!sqlEnabled)("FIS-049 · RPC del worker (psql, ROLLBACK)", () => {
  it("sin CUIT: el contexto no está configurado y el cron no tiene nada para hacer", () => {
    const r = run(`${TENANT}
update platform_issuer_profile set cuit = null where environment = 'homologacion';
select 'ctx=' || concat_ws(':', platform_invoicing_context() ->> 'configured', platform_invoicing_context() ->> 'reason');
select 'due=' || platform_invoicing_due();
select 'claim=' || (platform_doc_claim(5) ->> 'skipped');
rollback;`);
    expect(r.ctx).toBe("false:issuer_cuit_missing");
    expect(r.due).toBe("false");
    expect(r.claim).toBe("issuer_not_ready");
  });

  it("emisor configurado con cola: due y snapshot con líneas y última fecha de la serie", () => {
    const r = run(`${TENANT}${ISSUER}
${APPROVE}
create temp table _c2 on commit drop as
  select platform_create_charge('${T}', null, 'one_off', 'Cuota 2', null, null, platform_ar_date(now()),
           '[{"source": "manual", "description": "Cuota 2", "amount_cents": 300000}]'::jsonb,
           'fis049:c2', null, 'staff', 'Cargo de prueba') as id;
create temp table _d2 on commit drop as select platform_doc_enqueue_for_charge((select id from _c2)) as id;
select 'ctx=' || concat_ws(':', platform_invoicing_context() ->> 'configured', platform_invoicing_context() ->> 'ready',
                           platform_invoicing_context() ->> 'pto_vta');
select 'due=' || platform_invoicing_due();
create temp table _s on commit drop as select platform_doc_snapshot((select id from _d2)) as s;
select 'doc=' || concat_ws(':', s -> 'document' ->> 'kind', s -> 'document' ->> 'letter', s -> 'document' ->> 'cbte_tipo',
                           s -> 'document' ->> 'total_cents', s -> 'document' -> 'receptor' ->> 'iva_condition',
                           s -> 'document' -> 'issuer' ->> 'cuit') from _s;
select 'lines=' || jsonb_array_length(s -> 'lines') || ':' || (s -> 'lines' -> 0 ->> 'amount_cents') from _s;
select 'last=' || ((s ->> 'last_fch')::date = platform_ar_date(now()))::text || ':' || (s ->> 'nro_taken') from _s;
select 'missing=' || (platform_doc_snapshot(gen_random_uuid()) is null)::text;
rollback;`);
    expect(r.ctx).toBe(`true:true:${PV}`);
    expect(r.due).toBe("true");
    expect(r.doc).toBe("invoice:B:6:300000:consumidor_final:30000000007");
    expect(r.lines).toBe("1:300000");
    expect(r.last).toBe("true:false");
    expect(r.missing).toBe("true");
  });

  it("set_pdf: un aprobado, en la carpeta del negocio, con auditoría", () => {
    const r = run(`${TENANT}${ISSUER}
${APPROVE}
select 'set=' || platform_doc_set_pdf((select id from _inv), '${T}/' || (select id from _inv) || '.pdf', repeat('a', 64));
select 'again=' || platform_doc_set_pdf((select id from _inv), '${T}/' || (select id from _inv) || '.pdf', repeat('a', 64));
select 'row=' || (pdf_path = '${T}/' || id || '.pdf')::text || ':' || pdf_sha256 from platform_documents where id = (select id from _inv);
select 'audit=' || count(*) from audit_logs where entity_id = (select id from _inv) and action = 'platform_document_pdf_stored';
rollback;`);
    expect(r.set).toBe("true");
    expect(r.again).toBe("false");
    expect(r.row).toBe(`true:${"a".repeat(64)}`);
    expect(r.audit).toBe("1");
  });

  it("set_pdf rechaza otra carpeta y un documento sin aprobar", () => {
    expect(() =>
      run(`${TENANT}${ISSUER}
${APPROVE}
select platform_doc_set_pdf((select id from _inv), '00000000-0000-4000-8000-000000000000/x.pdf', repeat('a', 64));
rollback;`),
    ).toThrow(/invalid_pdf_path/);
    expect(() =>
      run(`${TENANT}${ISSUER}
${APPROVE}
select platform_doc_set_pdf((select id from _inv), '${T}/../x.pdf', repeat('a', 64));
rollback;`),
    ).toThrow(/invalid_pdf_path/);
    expect(() =>
      run(`${TENANT}${ISSUER}
create temp table _p on commit drop as select platform_doc_enqueue_for_charge((select id from _c)) as id;
select platform_doc_set_pdf((select id from _p), '${T}/x.pdf', repeat('a', 64));
rollback;`),
    ).toThrow(/not_approved/);
  });

  it("puente FIS-053: el programado encola la factura de su cargo una sola vez", () => {
    const r = run(`${TENANT}${ISSUER}
insert into platform_auto_documents (tenant_id, source, charge_id, trigger, status, amount_cents, scheduled_at, idempotency_key)
values ('${T}', 'charge', (select id from _c), 'on_charge', 'sent', 500000, now() - interval '1 minute', 'auto:chg:fis049');
select 'first=' || (platform_doc_link_auto_documents(50) ->> 'linked');
select 'second=' || (platform_doc_link_auto_documents(50) ->> 'linked');
select 'doc=' || concat_ws(':', d.kind, d.status, d.total_cents, (d.idempotency_key = 'inv:' || (select id from _c))::text)
  from platform_auto_documents a join platform_documents d on d.id = a.document_id
 where a.idempotency_key = 'auto:chg:fis049';
select 'docs=' || count(*) from platform_documents where tenant_id = '${T}';
rollback;`);
    expect(r.first).toBe("1");
    expect(r.second).toBe("0");
    expect(r.doc).toBe("invoice:pending:500000:true");
    expect(r.docs).toBe("1");
  });

  it("grants: las funciones nuevas son sólo service_role", () => {
    const r = run(`
select 'anon=' || bool_or(has_function_privilege('anon', p.oid, 'execute'))
       || ':auth=' || bool_or(has_function_privilege('authenticated', p.oid, 'execute'))
       || ':svc=' || bool_and(has_function_privilege('service_role', p.oid, 'execute'))
       || ':n=' || count(*)
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('platform_invoicing_context', 'platform_doc_snapshot', 'platform_doc_set_pdf',
                     'platform_doc_link_auto_documents', 'platform_invoicing_due');`);
    expect(r.anon).toBe("false:auth=false:svc=true:n=5");
  });
});
