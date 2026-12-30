// @vitest-environment node
// SEC-52 (ADR-256): la migración 20270208100000 recrea public_catalog_order_create
// con el tope de emails de confirmación. La copia tiene que ser la última
// definición (SEC-51) + sólo lo marcado, y el tope vive en el servidor.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270208100000_sec52_tope_email_pedidos.sql";
const BASE = "20270202190000_sec51_trusted_client_ip.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

const FN = /create or replace function public_catalog_order_create\(/;
const body = (s: string) => {
  const i = s.search(FN);
  expect(i).toBeGreaterThanOrEqual(0);
  const end = s.slice(i).search(/\n\$\$;/);
  return s.slice(i, i + end);
};
// Quita lo agregado por SEC-52: bloques entre marcas, la línea "era:" vuelve a
// su texto original y el resto de las líneas marcadas se van.
const strip = (s: string) =>
  s
    .replace(/[ \t]*-- SEC-52 >>>[\s\S]*?-- <<< SEC-52\n/g, "")
    .split("\n")
    .map((l) => {
      const m = /-- SEC-52 era: (.*)$/.exec(l);
      return m ? m[1]! : l;
    })
    .filter((l) => !l.includes("SEC-52"))
    .join("\n")
    .replace(/\s+/g, " ");

describe("migración SEC-52", () => {
  it("public_catalog_order_create = la de SEC-51 + sólo lo marcado", () => {
    const base = body(read(BASE)).replace(/\s+/g, " ");
    const mine = body(sql);
    expect(base.length).toBeGreaterThan(5000);
    expect(strip(mine)).toBe(base);
  });

  it("el tope está en el servidor y el pedido no depende del email", () => {
    const mine = body(sql);
    expect(mine).toContain("c_mail_rcpt_max   constant int := 3;");
    expect(mine).toContain("c_mail_tenant_max constant int := 20;");
    expect(mine).toContain("v_mail := 'skipped_business_cap';");
    expect(mine).toContain("v_mail := 'skipped_recipient_cap';");
    expect(mine).toContain("if v_email is not null and v_mail is null then");
    expect(mine).toContain("update sale_orders set confirmation_email = v_mail where id = v_id;");
    // Se cuenta después del advisory lock por negocio (sin carreras).
    expect(mine.indexOf("pg_advisory_xact_lock")).toBeLessThan(mine.indexOf("skipped_business_cap"));
    // Un tope alcanzado no rompe el pedido.
    expect(mine.slice(mine.indexOf("-- Tope de confirmaciones"))).not.toMatch(/raise exception/);
  });

  it("columna con check, índice parcial y grants iguales", () => {
    expect(sql).toMatch(/alter table public\.sale_orders add column if not exists confirmation_email text;/);
    expect(sql).toContain("'queued', 'skipped_recipient_cap', 'skipped_business_cap', 'failed'");
    expect(sql).toMatch(/where confirmation_email = 'queued';/);
    expect(sql).toContain("revoke all on function public_catalog_order_create(text, jsonb) from public;");
    expect(sql).toContain("grant execute on function public_catalog_order_create(text, jsonb) to anon, authenticated;");
    // La columna nueva no se expone al Data API.
    expect(sql).not.toMatch(/grant [^;]*confirmation_email/);
  });

  it("es la última definición de public_catalog_order_create", () => {
    const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > MIG);
    for (const f of later) expect(read(f)).not.toMatch(/function (public\.)?public_catalog_order_create\(/);
    const between = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > BASE && f < MIG);
    for (const f of between) expect(read(f)).not.toMatch(/function (public\.)?public_catalog_order_create\(/);
  });
});
