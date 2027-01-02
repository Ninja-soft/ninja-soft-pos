// @vitest-environment node
// scripts/security/grants-migration.mjs (SEC-07): objetivo y SQL de grants explícitos.
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

type T = { name: string; kind: string; rls: boolean; policies: number; anon: string; authenticated: string };
type Snap = { tables: T[]; functions: unknown[] };
type Mod = { toTarget: (s: Snap) => Snap; migrationSql: (s: Snap) => string };

const ROOT = path.resolve(__dirname, "..", "..");
let mod: Mod;
beforeAll(async () => {
  mod = (await import(/* @vite-ignore */ pathToFileURL(path.join(ROOT, "scripts", "security", "grants-migration.mjs")).href)) as Mod;
});

const snap = (tables: T[]): Snap => ({ tables, functions: [] });

/** Cambios de grants de tabla posteriores a SEC-07, con la migración que los hace. */
const POST_SEC07_TABLE_GRANTS: Record<
  string,
  { migration: string; sql: string; sec07: Pick<T, "anon" | "authenticated">; now: Pick<T, "anon" | "authenticated"> }
> = {
  // SEC-23 (ADR-186): el flag internal_mfa_required vive acá; nadie escribe por el Data API.
  system_settings: {
    migration: "20270122100000_sec23_internal_mfa.sql",
    sql: "revoke insert, update, delete on table public.system_settings from authenticated;",
    sec07: { anon: "s", authenticated: "siud" },
    // anon pierde además el SELECT en SEC-67 (ADR-238).
    now: { anon: "", authenticated: "s" },
  },
  // SEC-49c (ADR-211): catálogos sin lector anon; authenticated no cambia.
  feature_flags: {
    migration: "20270202150000_sec49c_anon_catalog_tables.sql",
    sql: "revoke select on table public.feature_flags from anon;",
    sec07: { anon: "s", authenticated: "siud" },
    now: { anon: "", authenticated: "siud" },
  },
  payment_providers: {
    migration: "20270202150000_sec49c_anon_catalog_tables.sql",
    sql: "revoke select on table public.payment_providers from anon;",
    sec07: { anon: "s", authenticated: "siud" },
    now: { anon: "", authenticated: "siud" },
  },
  plan_addons: {
    migration: "20270202150000_sec49c_anon_catalog_tables.sql",
    sql: "revoke select on table public.plan_addons from anon;",
    sec07: { anon: "s", authenticated: "siud" },
    now: { anon: "", authenticated: "siud" },
  },
  shipping_providers: {
    migration: "20270202150000_sec49c_anon_catalog_tables.sql",
    sql: "revoke select on table public.shipping_providers from anon;",
    sec07: { anon: "s", authenticated: "s" },
    now: { anon: "", authenticated: "s" },
  },
};

/**
 * SEC-67 (ADR-238): anon sólo conserva el SELECT de las tablas de
 * anon-public-tables.json. La migración revoca tabla por tabla; acá se lee esa
 * lista para deshacerla al comparar contra el objetivo de SEC-07.
 */
const SEC67_MIGRATION = "20270204170000_sec67_anon_select_allowlist.sql";
const sec67Revoked = (): Set<string> =>
  new Set(
    [
      ...fs
        .readFileSync(path.join(ROOT, "supabase", "migrations", SEC67_MIGRATION), "utf8")
        .matchAll(/^revoke select on table public\.([a-z_][a-z0-9_]*) from anon;$/gm),
    ].map((m) => m[1]!),
  );

/**
 * Tablas creadas DESPUÉS de SEC-07, con la migración que las crea y deja sus
 * grants: no existían en el objetivo de SEC-07, así que se sacan al comparar.
 */
const POST_SEC07_NEW_TABLES: Record<string, { migration: string; sql: string }> = {
  // PRD-29 (ADR-339): membresías prepagas; el negocio sólo lee (escriben triggers y RPC).
  customer_memberships: {
    migration: "20270220110000_prd29_membresias.sql",
    sql: "revoke all on customer_memberships from anon, authenticated;\ngrant select on customer_memberships to authenticated;",
  },
  // PRD-25 (ADR-335): reparto de la propina; se lee por RLS y se escribe sólo por set_sale_tip_split.
  sale_tip_splits: {
    migration: "20270219100000_prd25_reparto_propinas.sql",
    sql: "revoke all on sale_tip_splits from anon, authenticated;\ngrant select on sale_tip_splits to authenticated;",
  },
  // PRD-26 (ADR-337): configuración y bitácora de recordatorios; el negocio sólo lee (escriben RPC y la Edge).
  reminder_settings: {
    migration: "20270219120000_prd26_recordatorios.sql",
    sql: "revoke all on reminder_settings from anon, authenticated;\ngrant select on reminder_settings to authenticated;",
  },
  reminder_log: {
    migration: "20270219120000_prd26_recordatorios.sql",
    sql: "revoke all on reminder_log from anon, authenticated;\ngrant select on reminder_log to authenticated;",
  },
  // PRD-20 (ADR-333): segundos y toques por venta; el cajero inserta la de su venta (RLS), nadie edita.
  pos_sale_timings: {
    migration: "20270218110000_prd20_metricas_venta.sql",
    sql: "revoke all on pos_sale_timings from anon, authenticated;\ngrant select, insert on pos_sale_timings to authenticated;",
  },
  // HW-07 (ADR-327): credenciales QR de clientes; sólo por RPC SECURITY DEFINER.
  customer_qr_credentials: {
    migration: "20270217130000_hw07_qr_cliente.sql",
    sql: "revoke all on customer_qr_credentials from anon, authenticated;",
  },
  // PRD-17 (ADR-306): lotes de importación reversibles; dueño / encargado leen (escriben las RPC).
  import_batches: {
    migration: "20270213120000_prd17_importaciones_reversibles.sql",
    sql: "revoke all on import_batches from anon, authenticated;\ngrant select on import_batches to authenticated;",
  },
  import_batch_rows: {
    migration: "20270213120000_prd17_importaciones_reversibles.sql",
    sql: "revoke all on import_batch_rows from anon, authenticated;\ngrant select on import_batch_rows to authenticated;",
  },
  // PAY-25 (ADR-300): links de pago reutilizables; dueño / encargado leen (escriben RPC, Edge y triggers).
  payment_links: {
    migration: "20270212160000_pay25_links_reutilizables.sql",
    sql: "revoke all on payment_links from anon, authenticated;\ngrant select on payment_links to authenticated;",
  },
  // PRD-12 (ADR-299): señas de venta sobre reservas de stock; el negocio sólo lee (escriben las RPC).
  reservation_deposits: {
    migration: "20270212150000_prd12_sena.sql",
    sql: "revoke all on reservation_deposits from anon, authenticated;\ngrant select on reservation_deposits to authenticated;",
  },
  // PRD-06 (ADR-294): programa y libro de puntos; el negocio sólo lee (escriben triggers y RPC).
  loyalty_programs: {
    migration: "20270212100000_prd06_puntos.sql",
    sql: "revoke all on loyalty_programs from anon, authenticated;\ngrant select on loyalty_programs to authenticated;",
  },
  customer_points_ledger: {
    migration: "20270212100000_prd06_puntos.sql",
    sql: "revoke all on customer_points_ledger from anon, authenticated;\ngrant select on customer_points_ledger to authenticated;",
  },
  // PAY-17 (ADR-293): alarmas de proveedor caído; el negocio sólo lee (escribe el recolector).
  payment_provider_alerts: {
    migration: "20270211160000_pay17_alarma_proveedor.sql",
    sql: "revoke all on table public.payment_provider_alerts from anon, authenticated;\ngrant select on table public.payment_provider_alerts to authenticated;",
  },
  // PAY-15 (ADR-290): vista del estado central de transacciones; el negocio sólo lee.
  payment_transactions_v: {
    migration: "20270211130000_pay15_estado_transacciones.sql",
    sql: "revoke all on table public.payment_transactions_v from anon, authenticated;\ngrant select on table public.payment_transactions_v to authenticated;",
  },
  // PLT-61 (H163): precio por bulto en una lista; el negocio sólo lee (escribe la RPC).
  price_list_sale_unit_prices: {
    migration: "20270207300000_plt61_equivalencia_bulto.sql",
    sql: "revoke all on table public.price_list_sale_unit_prices from anon, authenticated;\ngrant select on table public.price_list_sale_unit_prices to authenticated;",
  },
  // PLT-53 (ADR-254): notas de crédito financieras; el negocio sólo lee (las escribe la RPC).
  financial_credit_notes: {
    migration: "20270207270000_plt53_nc_financiera.sql",
    sql: "revoke all on financial_credit_notes from anon, authenticated;\ngrant select on financial_credit_notes to authenticated;",
  },
  // PLT-60 (H171): cobros contra entrega en la parada; el negocio y el repartidor leen, se escribe por RPC.
  route_stop_collections: {
    migration: "20270207280000_plt60_cobro_contra_entrega.sql",
    sql: "revoke all on route_stop_collections from anon, authenticated;\ngrant select on route_stop_collections to authenticated;",
  },
  // PAY-21 (ADR-067, adenda 2): devoluciones por la API de Payway; el negocio sólo lee.
  payway_refunds: {
    migration: "20270207210000_pay21_devolucion_payway.sql",
    sql: "revoke all on payway_refunds from anon, authenticated;\ngrant select on payway_refunds to authenticated;",
  },
  // SEC-64 (ADR-195): intentos de tarjeta de los checkouts propios; sólo service_role.
  card_payment_attempts: {
    migration: "20270130100000_sec64_card_attempts.sql",
    sql: "revoke all on table public.card_payment_attempts from anon, authenticated;",
  },
  // SEC-34 (ADR-205): ventanas de rate limit de las RPC públicas; sólo por RPC.
  public_rate_windows: {
    migration: "20270201100000_sec34_public_rpc_rate_limit.sql",
    sql: "revoke all on table public.public_rate_windows from public, anon, authenticated;",
  },
  // SEC-40 (ADR-207): anclas diarias de la cadena de auditoría; sólo service_role.
  audit_anchors: {
    migration: "20270201200000_sec40_audit_anchors.sql",
    sql: "revoke all on table public.audit_anchors from anon, authenticated;",
  },
  // SEC-39 (ADR-213): preferencia de aviso del supervisor y avisos de uso de su PIN; sólo por RPC.
  supervisor_notify_prefs: {
    migration: "20270202173900_sec39_pin_use_notify.sql",
    sql: "revoke all on table public.supervisor_notify_prefs from anon, authenticated;",
  },
  supervisor_pin_notices: {
    migration: "20270202173900_sec39_pin_use_notify.sql",
    sql: "revoke all on table public.supervisor_pin_notices from anon, authenticated;",
  },  // OPS-35 (ADR-229): incidentes de operación; staff lee por RLS (internal_scope), escribe service_role.
  ops_incidents: {
    migration: "20270203180000_ops35_ops_incidents.sql",
    sql: "grant select on table public.ops_incidents to authenticated;",
  },
  ops_collector_state: {
    migration: "20270203180000_ops35_ops_incidents.sql",
    sql: "revoke all on table public.ops_collector_state from public, anon, authenticated;",
  },
  // FIS-014 (ADR-234): reversa de percepciones por devolución; lectura por RLS, la escribe un trigger.
  sale_return_tax_lines: {
    migration: "20270204130000_fis014_reversa_percepciones_devolucion.sql",
    sql: "grant select on table public.sale_return_tax_lines to authenticated;",
  },
  // FIS-055 (ADR-237): pedidos del botón de arrepentimiento; staff lee por RLS (internal_scope), escribe sólo por RPC.
  platform_withdrawal_requests: {
    migration: "20270204160000_fis055_boton_arrepentimiento.sql",
    sql: "grant select on table public.platform_withdrawal_requests to authenticated;",
  },
  // FIS-009 (ADR-243): conciliación de numeración por serie; dueño/encargado lee por RLS, escribe service_role.
  arca_series_checks: {
    migration: "20270205130000_fis009_arca_series_checks.sql",
    sql: "grant select on table public.arca_series_checks to authenticated;",
  },
  // FIS-053 (ADR-245): documentos programados de la facturación automática; staff lee por RLS (internal_scope), escribe service_role.
  platform_auto_documents: {
    migration: "20270205150000_fis053_platform_auto_invoice.sql",
    sql: "grant select on table public.platform_auto_documents to authenticated;",
  },
  // FIS-048 (ADR-250): documentos fiscales de la plataforma; Cobranzas y el dueño (aprobados) leen por RLS, escribe service_role.
  platform_documents: {
    migration: "20270207160000_fis048_platform_documents.sql",
    sql: "grant select on table public.platform_documents to authenticated;",
  },
  // PLT-56 (ADR-255): capa de conectores de ecommerce; el negocio lee por RLS, escribe service_role; tokens deny-all.
  channel_accounts: {
    migration: "20270207290000_plt56_channels_core.sql",
    sql: "grant select on channel_accounts, channel_product_links, channel_jobs to authenticated;",
  },
  channel_product_links: {
    migration: "20270207290000_plt56_channels_core.sql",
    sql: "grant select on channel_accounts, channel_product_links, channel_jobs to authenticated;",
  },
  channel_jobs: {
    migration: "20270207290000_plt56_channels_core.sql",
    sql: "grant select on channel_accounts, channel_product_links, channel_jobs to authenticated;",
  },
  channel_tokens: {
    migration: "20270207290000_plt56_channels_core.sql",
    sql: "revoke all on channel_tokens from public, anon, authenticated;",
  },
  platform_document_lines: {
    migration: "20270207160000_fis048_platform_documents.sql",
    sql: "grant select on table public.platform_document_lines to authenticated;",
  },
  platform_document_events: {
    migration: "20270207160000_fis048_platform_documents.sql",
    sql: "grant select on table public.platform_document_events to authenticated;",
  },
  // OPS-36 (ADR-230): destinatarios y registro de alertas; sólo por RPC / service_role.
  ops_alert_settings: {
    migration: "20270203210000_ops36_incident_alerts.sql",
    sql: "revoke all on table public.ops_alert_settings from public, anon, authenticated;",
  },
  ops_incident_alerts: {
    migration: "20270203210000_ops36_incident_alerts.sql",
    sql: "revoke all on table public.ops_incident_alerts from public, anon, authenticated;",
  },
  // SEC-48 (ADR-249): registro de backups diarios por negocio; sólo por RPC / service_role.
  tenant_backups: {
    migration: "20270206113000_sec48_backup_soporte.sql",
    sql: "revoke all on table public.tenant_backups from public, anon, authenticated;",
  },
  // SEC-53 (ADR-260): hashes de los links públicos de presupuestos; sólo por RPC / service_role.
  quote_public_links: {
    migration: "20270208150000_sec53_presupuesto_token_hash.sql",
    sql: "revoke all on table public.quote_public_links from public, anon, authenticated;",
  },
  // OPS-38 (ADR-268): resultado de las corridas de cron de las Edge; escribe service_role, el staff lee por RPC.
  ops_job_runs: {
    migration: "20270208230000_ops38_job_runs.sql",
    sql: "revoke all on table public.ops_job_runs from public, anon, authenticated;",
  },
};

describe("grants-migration", () => {
  it("objetivo: anon sin escritura y tablas sin policy sin grants; vistas intactas", () => {
    const out = mod.toTarget(
      snap([
        { name: "sales", kind: "r", rls: true, policies: 2, anon: "siud", authenticated: "siud" },
        { name: "secrets", kind: "r", rls: true, policies: 0, anon: "siud", authenticated: "siud" },
        { name: "v_saldos", kind: "v", rls: false, policies: 0, anon: "", authenticated: "siud" },
      ]),
    );
    expect(out.tables.map((t) => [t.name, t.anon, t.authenticated])).toEqual([
      ["sales", "s", "siud"],
      ["secrets", "", ""],
      ["v_saldos", "", "siud"],
    ]);
  });

  it("SQL: revoke + grant exacto por tabla, sin grant masivo a anon ni authenticated", () => {
    const sql = mod.migrationSql(
      snap([
        { name: "sales", kind: "r", rls: true, policies: 2, anon: "s", authenticated: "siud" },
        { name: "secrets", kind: "r", rls: true, policies: 0, anon: "", authenticated: "" },
      ]),
    );
    expect(sql).toContain("revoke all on table public.sales from anon, authenticated;");
    expect(sql).toContain("grant select on table public.sales to anon;");
    expect(sql).toContain("grant select, insert, update, delete on table public.sales to authenticated;");
    expect(sql).toContain("revoke all on table public.secrets from anon, authenticated;");
    expect(sql).not.toMatch(/grant [^;]* on table public\.secrets/);
    expect(sql).not.toMatch(/on all tables in schema public to (anon|authenticated)/);
    expect(sql).toContain("grant all on all tables in schema public to service_role;");
    expect(sql).toContain("revoke insert, update, delete, truncate, references, trigger on tables from anon;");
  });

  it("la migración commiteada coincide con grants.expected.json (regenerar si cambia)", () => {
    const current = JSON.parse(fs.readFileSync(path.join(ROOT, "supabase", "security", "grants.expected.json"), "utf8")) as Snap;
    // La migración de SEC-07 ya está aplicada (inmutable): se compara contra el
    // objetivo de ese momento, deshaciendo los cambios de grants de tabla que
    // hicieron migraciones posteriores. Cada uno tiene que existir de verdad.
    for (const [name, created] of Object.entries(POST_SEC07_NEW_TABLES)) {
      expect(current.tables.some((t) => t.name === name), name).toBe(true);
      expect(fs.readFileSync(path.join(ROOT, "supabase", "migrations", created.migration), "utf8")).toContain(created.sql);
    }
    const revoked67 = sec67Revoked();
    expect(revoked67.size).toBeGreaterThan(200);
    const expected: Snap = {
      ...current,
      tables: current.tables.filter((t) => !POST_SEC07_NEW_TABLES[t.name]).map((t) => {
        const later = POST_SEC07_TABLE_GRANTS[t.name];
        if (!later) {
          if (!revoked67.has(t.name)) return t;
          expect(t.anon, `${t.name} (${SEC67_MIGRATION})`).toBe("");
          return { ...t, anon: "s" };
        }
        expect({ anon: t.anon, authenticated: t.authenticated }, `${t.name} (${later.migration})`).toEqual(later.now);
        expect(fs.readFileSync(path.join(ROOT, "supabase", "migrations", later.migration), "utf8")).toContain(later.sql);
        return { ...t, ...later.sec07 };
      }),
    };
    const file = fs.readdirSync(path.join(ROOT, "supabase", "migrations")).find((f) => f.endsWith("_explicit_data_api_grants.sql"));
    expect(file).toBeDefined();
    const committed = fs.readFileSync(path.join(ROOT, "supabase", "migrations", file!), "utf8").replace(/\r\n/g, "\n");
    expect(committed).toBe(mod.migrationSql(expected));
    expect(expected.tables.filter((t) => /[iud]/.test(t.anon))).toEqual([]);
  });
});
