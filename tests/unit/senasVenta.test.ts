// PRD-13 (ADR-302): create_sale aplica la seña de venta de una reserva
// (reservation_deposits, ADR-299) al cobrar el saldo. Chequeos estáticos de la
// migración: copia fiel de la definición anterior (PRD-62) más los bloques
// marcados PRD-13, y el trigger que devuelve la seña a `held` al anular. El
// comportamiento contra la base está en tests/integration/rls-senas-venta-cobro.test.ts.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");
const DIR = join(ROOT, "supabase", "migrations");
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const FILE = "20270212180000_prd13_sena_create_sale.sql";
const PREV = "20270129100000_prd62_coupon_base.sql";
const MIG = read(FILE);
const ws = (s: string) => s.replace(/\s+/g, " ").trim();

const fnText = (s: string, start: RegExp) => {
  const i = s.search(start);
  expect(i, String(start)).toBeGreaterThanOrEqual(0);
  const rest = s.slice(i);
  const m = rest.match(/\n(AS|as) (\$[a-z]*\$)\n/)!;
  const from = m.index! + m[0].length;
  return { head: rest.slice(0, m.index!), body: rest.slice(from, rest.indexOf(`\n${m[2]}`, from - 1)) };
};
const CS = /create or replace function public\.create_sale\(/;
const mine = fnText(MIG, CS);
const prev = fnText(read(PREV), CS);
const B = ws(mine.body);
const at = (s: string) => {
  const i = B.indexOf(ws(s));
  expect(i, s).toBeGreaterThanOrEqual(0);
  return i;
};

// Lo que PRD-13 reemplaza de la definición de PRD-62 (y nada más): cada línea
// queda dentro de un bloque PRD-13 con su versión nueva.
const REPLACED = [
  "  elsif v_sena_paid <> 0 then\n",
  "  if v_appt_id is not null and (v_sena_avail > 0 or v_sena_paid > 0) then\n",
];
const stripPrd13 = (s: string) =>
  s
    .replace(/[ \t]*-- PRD-13 >>>[\s\S]*?-- <<< PRD-13\n/g, "")
    .split("\n")
    .filter((l) => !l.includes("-- PRD-13"))
    .join("\n");

describe(`migración ${FILE}`, () => {
  it("create_sale es la anterior (PRD-62) más los bloques PRD-13, sin otros cambios", () => {
    let base = prev.body;
    for (const r of REPLACED) {
      expect(base.split(r).length - 1, r).toBe(1);
      base = base.replace(r, "");
    }
    expect(prev.body.length).toBeGreaterThan(1000);
    expect(ws(stripPrd13(mine.body))).toBe(ws(base));
    // Cinco bloques: declaración, guardia del pago 'sena', señas bloqueadas,
    // control exacto y aplicación.
    expect(mine.body.match(/-- PRD-13 >>>/g)).toHaveLength(5);
    expect(mine.body.match(/-- <<< PRD-13/g)).toHaveLength(5);
    // Mismo encabezado: firma de 15 argumentos, SECURITY DEFINER y search_path.
    expect(mine.head).toBe(prev.head);
    expect(mine.head).toContain(" SECURITY DEFINER\n SET search_path TO 'public', 'pg_temp'");
  });

  it("misma firma y grants, sin drop", () => {
    const SIG = "jsonb, jsonb, numeric, uuid, text, jsonb, uuid, uuid, numeric, uuid, text, uuid, uuid, jsonb, uuid";
    expect(MIG).not.toMatch(/drop function/i);
    expect(MIG).toContain(`revoke all on function public.create_sale(${SIG}) from public, anon;`);
    expect(MIG).toContain(`grant execute on function public.create_sale(${SIG}) to authenticated, service_role;`);
  });

  it("es la última definición de create_sale", () => {
    const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > FILE);
    for (const f of later) expect(read(f), f).not.toMatch(/function (public\.)?create_sale\(/);
  });

  it("el pago 'sena' vale con el extra reservation; sin turno ni reserva sigue siendo deposit_needs_appointment", () => {
    expect(B).toContain(
      ws(`elsif v_sena_paid <> 0 and not exists (
          select 1 from jsonb_to_recordset(coalesce(p_extras, '[]'::jsonb)) as e(kind text)
           where lower(coalesce(e.kind, '')) = 'reservation') then`),
    );
    expect(B).toContain(ws("raise exception 'deposit_needs_appointment';"));
    // Montos negativos de 'sena' siguen rechazados antes.
    expect(at("where x.method = 'sena' and coalesce(x.amount, 0) < 0")).toBeLessThan(at("elsif v_sena_paid <> 0 and not exists"));
  });

  it("las señas held se bloquean después de la reserva y lo disponible descuenta aplicado, devuelto y perdido", () => {
    const lockResv = at("select * into v_resv from stock_reservations where id = v_resv_id and tenant_id = v_tenant for update;");
    const lockDeps = at(
      "perform 1 from reservation_deposits d where d.reservation_id = v_resv_id and d.tenant_id = v_tenant and d.status = 'held' for update;",
    );
    expect(lockResv).toBeLessThan(lockDeps);
    expect(B).toContain(ws("coalesce(sum(d.amount - d.applied_amount - d.refunded_amount - d.forfeited_amount), 0)"));
    expect(B).toContain(ws("raise exception 'deposit_appointment_and_reservation';"));
    // La seña ya cobrada se aplica aunque el plan haya bajado: no hay gating de senas_venta acá.
    expect(B).not.toContain("senas_venta");
  });

  it("la seña tiene que ser exacta (hasta el total), antes de controlar el pago", () => {
    const check = at("if (v_appt_id is not null or v_resv_id is not null) and (v_sena_avail > 0 or v_sena_paid > 0) then");
    expect(at("v_sena_exp := round(least(v_sena_avail, v_total), 2);")).toBeGreaterThan(check);
    expect(at("'deposit_mismatch:'")).toBeGreaterThan(check);
    expect(check).toBeLessThan(at("if v_paid < v_total + v_tip_amount then"));
    // El total incluye percepciones: el control va después de calcularlas.
    expect(at("v_total := v_total_np + v_perc;")).toBeLessThan(check);
  });

  it("aplica las señas en la misma transacción, después de grabar la venta y sus pagos", () => {
    const apply = at("if v_resv_id is not null and v_appt_id is null and v_sena_exp > 0 then");
    expect(at("insert into payments (tenant_id, sale_id, method, amount, reference, card_voucher)")).toBeLessThan(apply);
    expect(at("set status = 'entregada', sale_id = v_sale_id")).toBeLessThan(apply);
    const block = B.slice(apply, at("'reservation_deposit_applied'"));
    expect(block).toContain(ws("order by d.created_at, d.id"));
    expect(block).toContain(ws("set applied_amount = applied_amount + v_amt, sale_id = v_sale_id,"));
    expect(block).toContain(
      ws("status = _reservation_deposit_status(amount, applied_amount + v_amt, refunded_amount, forfeited_amount)"),
    );
    // Sólo lo que entra: nunca más que el saldo de cada seña.
    expect(block).toContain(
      ws("v_amt := least(v_dep.amount - v_dep.applied_amount - v_dep.refunded_amount - v_dep.forfeited_amount, v_sena_left);"),
    );
  });

  it("el reintento con la misma clave (SEC-43) vuelve antes de tocar las señas", () => {
    expect(at("v_replay := _sale_request_replay(v_tenant, p_client_request_id, v_req_hash);")).toBeLessThan(
      at("perform 1 from reservation_deposits d"),
    );
  });

  it("la caja no cuenta la seña dos veces: va como medio 'sena', no como efectivo", () => {
    // Mismo insert de caja por pago que con la seña de turnos (ADR-088).
    expect(B).toContain(
      ws("insert into cash_movements (tenant_id, cash_shift_id, type, amount, payment_method, reference_id) values (v_tenant, v_shift, 'sale', v_pay.amount, v_pay.method, v_sale_id);"),
    );
    expect(B).not.toMatch(/reservation_deposits[^;]*cash_movements/);
  });
});

describe("anular la venta devuelve la seña de venta a held", () => {
  const trg = fnText(MIG, /create or replace function _reservation_deposits_on_sale_void\(/);
  const T = ws(trg.body);

  it("trigger AFTER UPDATE OF status al pasar a voided, SECURITY DEFINER con search_path, sin grants", () => {
    expect(trg.head).toMatch(/security definer\nset search_path = public, pg_temp/);
    expect(MIG).toContain("revoke all on function _reservation_deposits_on_sale_void() from public, anon, authenticated;");
    expect(ws(MIG)).toContain(
      ws(`create trigger reservation_deposits_on_sale_void
  after update of status on sales
  for each row
  when (new.status = 'voided' and old.status is distinct from 'voided')
  execute function _reservation_deposits_on_sale_void();`),
    );
  });

  it("desaplica sólo las señas de esa venta y del negocio, con auditoría", () => {
    expect(T).toContain(ws("where d.sale_id = new.id and d.tenant_id = new.tenant_id and d.applied_amount > 0"));
    expect(T).toContain(ws("set applied_amount = 0, sale_id = null, status = _reservation_deposit_status(amount, 0, refunded_amount, forfeited_amount)"));
    expect(T).toContain("'reservation_deposit_unapplied'");
  });

  it("cancela la reserva entregada con esa venta (para poder devolver o dar por perdida la seña)", () => {
    expect(T).toContain(ws("where id = v_res and tenant_id = new.tenant_id and status = 'entregada' and sale_id = new.id;"));
    expect(T).toContain(ws("set status = 'cancelada'"));
    expect(T).toContain("'stock_reservation_cancelled'");
  });

  it("no recrea void_sale", () => {
    expect(MIG).not.toMatch(/function (public\.)?void_sale\(/);
  });
});
