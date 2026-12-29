// @vitest-environment node
// SEC-48 · ADR-247: backup diario de los datos del negocio (lógica pura de la
// Edge tenant_backup_run), soporte prioritario por WhatsApp y el cableado con
// la migración (gating, bucket privado, cron, sin OR is_internal()).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  BACKUP_BUCKET,
  BACKUP_RETENTION_DAYS,
  BACKUP_TABLES,
  addDaysIso,
  backupDate,
  backupObjectPath,
  csvCell,
  isExpired,
  readmeText,
  salesSinceIso,
  toCsv,
} from "@/supabase/functions/_shared/tenantBackup";
import { BACKUP_FILE_LABELS, backupDateLabel, backupErrorMessage, backupSummary } from "@/lib/backups/backups";
import {
  isValidWhatsapp,
  normalizeWhatsapp,
  prioritySupportHref,
  prioritySupportMessage,
  standardSupportHref,
} from "@/lib/support/prioritySupport";
import { FEATURE_GATING_EXCEPTIONS } from "@/lib/saas/featureGatingExceptions";
import { FEATURE_INFO } from "@/lib/saas/featureInfo";

const ROOT = path.resolve(__dirname, "../..");
const MIGRATION = fs.readFileSync(
  path.join(ROOT, "supabase/migrations/20270206113000_sec48_backup_soporte.sql"),
  "utf8",
);
const TENANT = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("tenantBackup · fechas y rutas", () => {
  it("la fecha del backup es la de Argentina (UTC-3)", () => {
    expect(backupDate(new Date("2026-12-29T02:59:00Z"))).toBe("2026-12-28");
    expect(backupDate(new Date("2026-12-29T03:00:00Z"))).toBe("2026-12-29");
  });

  it("suma días cruzando meses y años", () => {
    expect(addDaysIso("2026-12-30", 3)).toBe("2027-01-02");
    expect(addDaysIso("2027-03-01", -1)).toBe("2027-02-28");
    expect(() => addDaysIso("30/12/2026", 1)).toThrow("backup_bad_date");
  });

  it("el objeto vive en la carpeta del negocio", () => {
    expect(backupObjectPath(TENANT.toUpperCase(), "2026-12-28")).toBe(`${TENANT}/2026-12-28.zip`);
    expect(() => backupObjectPath("../otro", "2026-12-28")).toThrow("backup_bad_tenant");
    expect(() => backupObjectPath(TENANT, "2026-12-28/../x")).toThrow("backup_bad_date");
  });

  it("ventas de los últimos 90 días desde las 00:00 ART", () => {
    expect(salesSinceIso("2026-12-28")).toBe("2026-09-30T03:00:00.000Z");
    expect(salesSinceIso("2026-12-28", 1)).toBe("2026-12-28T03:00:00.000Z");
  });

  it("retención: se guardan 7 días contando hoy", () => {
    expect(BACKUP_RETENTION_DAYS).toBe(7);
    const today = "2026-12-10";
    expect(isExpired("2026-12-10", today)).toBe(false);
    expect(isExpired("2026-12-04", today)).toBe(false);
    expect(isExpired("2026-12-03", today)).toBe(true);
    expect(isExpired("2026-11-30", today)).toBe(true);
  });
});

describe("tenantBackup · CSV", () => {
  it("escapa separador, comillas y saltos de línea", () => {
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
    expect(csvCell(12.5)).toBe("12.5");
    expect(csvCell(true)).toBe("true");
    expect(csvCell("Coca; 2L")).toBe('"Coca; 2L"');
    expect(csvCell('Dijo "hola"')).toBe('"Dijo ""hola"""');
    expect(csvCell("a\nb")).toBe('"a\nb"');
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
  });

  it("neutraliza fórmulas en texto libre (inyección CSV)", () => {
    expect(csvCell("=HYPERLINK(\"x\")")).toBe("\"'=HYPERLINK(\"\"x\"\")\"");
    expect(csvCell("+54 341")).toBe("'+54 341");
    expect(csvCell("@usuario")).toBe("'@usuario");
    // Los números negativos no se tocan.
    expect(csvCell(-3)).toBe("-3");
  });

  it("arma encabezado, filas con CRLF y BOM UTF-8", () => {
    const csv = toCsv(["id", "name"], [{ id: 1, name: "Ñandú" }, { id: 2, name: null }]);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toBe("\uFEFFid;name\r\n1;Ñandú\r\n2;\r\n");
  });

  it("el LEEME lista cada archivo y avisa si se cortó", () => {
    const txt = readmeText({
      v: 1,
      tenant_id: TENANT,
      tenant_name: "Kiosco Ana",
      backup_date: "2026-12-28",
      generated_at: "2026-12-28T07:10:00Z",
      sales_since: salesSinceIso("2026-12-28"),
      max_rows: 50000,
      files: [
        { file: "productos", rows: 10, truncated: false },
        { file: "ventas", rows: 50000, truncated: true },
      ],
    });
    expect(txt).toContain("Backup de Kiosco Ana · 2026-12-28");
    expect(txt).toContain("- productos.csv: 10 filas");
    expect(txt).toContain("- ventas.csv: 50000 filas (llegó al tope");
  });
});

describe("tenantBackup · qué se exporta", () => {
  it("las tablas tienen tenant_id y columnas acotadas (nada de metadata ni secretos)", () => {
    const files = BACKUP_TABLES.map((t) => t.file);
    expect(files).toEqual(["productos", "sucursales", "stock", "clientes", "proveedores", "ventas", "ventas_items", "ventas_pagos"]);
    for (const t of BACKUP_TABLES) {
      expect(t.columns.length).toBeGreaterThan(0);
      for (const c of t.columns) expect(c).not.toMatch(/metadata|secret|token|password|account_config/);
      // Cada archivo tiene su etiqueta en el panel.
      expect(BACKUP_FILE_LABELS[t.file]).toBeTruthy();
    }
    // Ventas, ítems y pagos van con la ventana de 90 días.
    for (const f of ["ventas", "ventas_items", "ventas_pagos"]) {
      expect(BACKUP_TABLES.find((t) => t.file === f)?.filter).toBe("recent");
    }
  });

  it("la Edge filtra siempre por el negocio", () => {
    const src = fs.readFileSync(path.join(ROOT, "supabase/functions/tenant_backup_run/index.ts"), "utf8");
    expect(src).toMatch(/\.eq\("tenant_id", tenantId\)/);
    expect(src).toMatch(/verifyCronSecret\(/);
    expect(src).toMatch(/rpc\("tenant_backup_due_tenants"/);
    expect(src).toMatch(/writeEdgeAudit\(/);
  });

  it("la descarga pasa por la RPC que audita y firma por 60 s", () => {
    const src = fs.readFileSync(path.join(ROOT, "supabase/functions/tenant_backup_download/index.ts"), "utf8");
    expect(src).toMatch(/requireTenantMember\(req, \{[^}]*roles: \["owner", "manager"\]/);
    expect(src).toMatch(/userClient\.rpc\("tenant_backup_authorize_download"/);
    expect(src).toMatch(/SIGNED_URL_SECONDS = 60/);
    expect(src).toMatch(/startsWith\(`\$\{auth\.tenantId\}\/`\)/);
  });
});

describe("panel · backups", () => {
  it("resumen y fecha legibles", () => {
    expect(backupSummary({ productos: 1200, clientes: 3, ventas: 45, proveedores: 2, stock: 9 })).toBe(
      "1.200 productos · 3 clientes · 45 ventas · 2 proveedores",
    );
    expect(backupDateLabel("2026-12-28")).toBe("lunes 28/12/2026");
  });

  it("traduce los errores de la RPC y la Edge", () => {
    expect(backupErrorMessage("feature_not_enabled")).toMatch(/plan no incluye/);
    expect(backupErrorMessage("forbidden")).toMatch(/dueño o un encargado/);
    expect(backupErrorMessage("backup_not_found")).toMatch(/7 días/);
    expect(backupErrorMessage("x")).toMatch(/Probá de nuevo/);
  });
});

describe("soporte prioritario", () => {
  it("normaliza y valida el número como la RPC (10 a 15 dígitos o vacío)", () => {
    expect(normalizeWhatsapp("+54 9 341 555-1234")).toBe("5493415551234");
    expect(isValidWhatsapp("")).toBe(true);
    expect(isValidWhatsapp("+54 9 341 555-1234")).toBe(true);
    expect(isValidWhatsapp("12345")).toBe(false);
    expect(isValidWhatsapp("1".repeat(16))).toBe(false);
  });

  it("arma el wa.me con nombre del negocio e id corto", () => {
    const href = prioritySupportHref({ whatsapp: "5493415551234", tenant_name: "Kiosco Ana", tenant_short: "0f8fad5b" });
    expect(href).toBe(
      `https://wa.me/5493415551234?text=${encodeURIComponent(prioritySupportMessage("Kiosco Ana", "0f8fad5b"))}`,
    );
    expect(prioritySupportMessage("Kiosco Ana", "0f8fad5b")).toContain("Kiosco Ana (ID 0f8fad5b)");
  });

  it("sin número cargado no hay botón (\"Próximamente\")", () => {
    expect(prioritySupportHref({ whatsapp: null, tenant_name: "X", tenant_short: "abc" })).toBeNull();
    expect(prioritySupportHref({ whatsapp: "", tenant_name: "X", tenant_short: "abc" })).toBeNull();
  });

  it("el canal estándar es el email de soporte", () => {
    expect(standardSupportHref("Kiosco Ana", "0f8fad5b")).toMatch(/^mailto:soporte@soft\.ninja\?subject=/);
  });
});

describe("SEC-48 · migración y catálogo", () => {
  const sql = MIGRATION.replace(/--.*$/gm, "");

  it("gating real con tenant_has_feature_for en cada camino", () => {
    expect(sql.match(/tenant_has_feature_for\([^)]*'backup'\)/g)?.length).toBe(3);
    expect(sql).toMatch(/tenant_has_feature_for\(v_tenant, 'soporte_prioritario'\)/);
  });

  it("multi-tenant: sin OR is_internal(), tabla sin acceso directo y bucket privado", () => {
    expect(sql).not.toMatch(/or\s+is_internal\(\)/i);
    expect(sql).toMatch(/revoke all on table public\.tenant_backups from public, anon, authenticated/);
    expect(sql).toMatch(/values \('tenant-backups', 'tenant-backups', false/);
    expect(BACKUP_BUCKET).toBe("tenant-backups");
    // El tenant sale del JWT, nunca de un argumento.
    expect(sql).not.toMatch(/tenant_backups_list\(p_/);
    expect(sql).toMatch(/v_tenant uuid := current_tenant_id\(\)/);
  });

  it("la descarga audita y el número de soporte también", () => {
    expect(sql).toMatch(/'tenant_backup_downloaded'/);
    expect(sql).toMatch(/'support_whatsapp_saved'/);
    expect(sql).toMatch(/insert into system_settings[\s\S]*'support_whatsapp'/);
    // Vacío por defecto: no se inventa un número.
    expect(sql).toMatch(/values \('support_whatsapp', '""'::jsonb\)/);
  });

  it("cron escalonado sin URL fija en el job", () => {
    expect(sql).toMatch(/cron\.schedule\('tenant-backup', '9-59\/10 7-8 \* \* \*'/);
    const job = sql.slice(sql.indexOf("cron.schedule('tenant-backup'"));
    expect(job).toMatch(/secrets ->> 'url' from platform_secrets where key = 'internal_cron'\) \|\| '\/functions\/v1\/tenant_backup_run'/);
    expect(job.slice(0, job.indexOf("$job$);"))).not.toMatch(/https:\/\//);
  });

  it("las keys dejaron de ser marketing-futuro y tienen copy nuevo", () => {
    expect(FEATURE_GATING_EXCEPTIONS.backup).toBeUndefined();
    expect(FEATURE_GATING_EXCEPTIONS.soporte_prioritario).toBeUndefined();
    expect(FEATURE_INFO.backup?.desc).toMatch(/diari/);
    expect(FEATURE_INFO.soporte_prioritario?.desc).toMatch(/WhatsApp/);
    expect(FEATURE_INFO.soporte_prioritario?.desc).toMatch(/4 h hábiles/);
  });
});
