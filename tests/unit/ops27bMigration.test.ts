// @vitest-environment node
// OPS-27b (ADR-267): la migración 20270208220000 recrea RPC de escritura con el
// guard de rol ANTES de buscar la fila. Cada copia tiene que ser su última
// definición + sólo las líneas marcadas "-- OPS-27b", el guard tiene que quedar
// antes de la primera búsqueda y los grants no cambian.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270208220000_ops27b_guard_antes_lookup.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

// función → [migración de la última definición, guard esperado, grants]
const VIEWER = "if member_role_in(";
const LOGI = "if stock_my_role() is null or stock_my_role() = 'viewer' then";
const BASES: Record<string, { base: string; guard: string; grants: string[] }> = {
  _pc_lock_for_user: { base: "20261014100000_cobros_en_espera.sql", guard: VIEWER, grants: ["revoke all on function _pc_lock_for_user(uuid, integer) from public, anon, authenticated;"] },
  _pc_on_close: { base: "20261014100000_cobros_en_espera.sql", guard: VIEWER, grants: ["grant execute on function _pc_on_close(uuid, text) to authenticated;"] },
  park_pending_charge: { base: "20261014100000_cobros_en_espera.sql", guard: VIEWER, grants: ["grant execute on function park_pending_charge(uuid, jsonb, jsonb, jsonb, uuid, text, text, text, text, text, text, integer, text) to authenticated;"] },
  mark_pending_charge_shared: { base: "20261014100000_cobros_en_espera.sql", guard: VIEWER, grants: ["grant execute on function mark_pending_charge_shared(uuid, text, text) to authenticated;"] },
  open_cash_shift: { base: "20261017120000_propiedad_caja.sql", guard: VIEWER, grants: ["grant execute on function public.open_cash_shift(uuid, numeric) to authenticated;"] },
  close_cash_shift: { base: "20261015120000_venta_config_efectiva.sql", guard: VIEWER, grants: ["grant  execute on function close_cash_shift(uuid, numeric, text, text) to authenticated;"] },
  return_sale: { base: "20261013120000_venta_sucursal_del_turno.sql", guard: VIEWER, grants: ["grant execute on function public.return_sale(uuid, jsonb, text, text) to authenticated;"] },
  redeem_store_credit_voucher: { base: "20260608240000_returns_overhaul.sql", guard: VIEWER, grants: ["grant execute on function redeem_store_credit_voucher(text, uuid, uuid) to authenticated;"] },
  register_production: { base: "20261105100300_produccion_por_sucursal.sql", guard: VIEWER, grants: ["grant execute on function register_production(uuid, numeric, text, uuid) to authenticated;"] },
  stock_adjustment_decide: { base: "20261204100300_ajustes_stock_aprobacion.sql", guard: "if not _stock_can_approve(v_tenant, v_pol.approver) then", grants: ["grant execute on function stock_adjustment_decide(uuid, boolean, text) to authenticated;"] },
  config_override_copy: { base: "20261015100000_config_heredable.sql", guard: "if not is_tenant_manager() then", grants: ["grant execute on function config_override_copy(text, uuid, text, uuid, text[], text) to authenticated;"] },
  config_override_set: { base: "20261015100000_config_heredable.sql", guard: "if not is_tenant_manager() then", grants: ["grant execute on function config_override_set(text, uuid, text, text, jsonb, text[]) to authenticated;"] },
  _dispatch_lock: { base: "20261221100000_logistica_l0_arreglos.sql", guard: LOGI, grants: ["revoke all on function public._dispatch_lock(uuid) from public, anon, authenticated;"] },
  dispatch_cancel: { base: "20261221100000_logistica_l0_arreglos.sql", guard: LOGI, grants: ["grant execute on function public.dispatch_cancel(uuid, text) to authenticated;"] },
  dispatch_create_for_sale: { base: "20261221100000_logistica_l0_arreglos.sql", guard: LOGI, grants: ["grant execute on function public.dispatch_create_for_sale(uuid, jsonb) to authenticated;"] },
  dispatch_check_justify: { base: "20270103100000_logistica_l5_expedicion.sql", guard: LOGI, grants: ["grant execute on function public.dispatch_check_justify(jsonb) to authenticated;"] },
  dispatch_check_reset: { base: "20270103100000_logistica_l5_expedicion.sql", guard: LOGI, grants: ["grant execute on function public.dispatch_check_reset(jsonb) to authenticated;"] },
  dispatch_scan: { base: "20270103100000_logistica_l5_expedicion.sql", guard: LOGI, grants: ["grant execute on function public.dispatch_scan(jsonb) to authenticated;"] },
  route_remove_stop: { base: "20261230100000_logistica_l2_flota.sql", guard: LOGI, grants: ["grant execute on function public.route_remove_stop(uuid) to authenticated;"] },
  // Encontradas por la sonda con entidades reales.
  cash_drawer_open: { base: "20261026100100_balanza_cajon.sql", guard: VIEWER, grants: ["grant execute on function cash_drawer_open(uuid, text, text, uuid) to authenticated;"] },
  cash_shift_save_count: { base: "20270110100000_h159_caja_pro.sql", guard: VIEWER, grants: ["grant execute on function public.cash_shift_save_count(uuid, jsonb) to authenticated;"] },
  log_cart_removal: { base: "20270110100000_h159_caja_pro.sql", guard: VIEWER, grants: ["grant execute on function public.log_cart_removal(text, jsonb, numeric, uuid) to authenticated;"] },
  customer_note_add: { base: "20261030100200_cliente_360.sql", guard: VIEWER, grants: ["grant execute on function customer_note_add(uuid, text, boolean) to authenticated;"] },
  customer_attachment_add: { base: "20270108100000_cliente_360_completo.sql", guard: VIEWER, grants: ["grant execute on function public.customer_attachment_add(uuid, text, text, text, bigint, text) to authenticated;"] },
  stock_adjustment_decide_many: { base: "20261204100300_ajustes_stock_aprobacion.sql", guard: "if not _stock_can_approve(current_tenant_id()", grants: ["grant execute on function stock_adjustment_decide_many(uuid[], boolean, text) to authenticated;"] },
};

// Redefiniciones posteriores conocidas: la copia de OPS-27b deja de ser la
// última, pero la nueva conserva el guard (lo verifica su propio test).
// PRD-08 (ADR-296): redeem_store_credit_voucher pasa a SECURITY DEFINER.
const SUPERSEDED: Record<string, string> = {
  redeem_store_credit_voucher: "20270212120000_prd08_gift_cards.sql",
};

const fnRe = (name: string, flags = "i") => new RegExp(`create or replace function (public\\.)?${name}\\s*\\(`, flags);
/** Texto de la ÚLTIMA definición de `name` en `s` (de create a su delimitador de cierre). */
const body = (s: string, name: string) => {
  const all = [...s.matchAll(fnRe(name, "gi"))];
  expect(all.length, name).toBeGreaterThan(0);
  const i = all[all.length - 1]!.index!;
  const rest = s.slice(i);
  const tag = /\bas\s+(\$[a-z_]*\$)/i.exec(rest)![1]!;
  const open = rest.indexOf(tag);
  const close = rest.indexOf(`\n${tag};`, open + tag.length);
  expect(close, name).toBeGreaterThan(open);
  return rest.slice(0, close);
};
const strip = (s: string) =>
  s
    .split("\n")
    .filter((l) => !l.includes("OPS-27b"))
    .join("\n")
    .replace(/\s+/g, " ");
const norm = (s: string) => s.replace(/\s+/g, " ");

describe("migración OPS-27b", () => {
  it.each(Object.keys(BASES))("%s = su última definición + sólo lo marcado", (name) => {
    const base = body(read(BASES[name]!.base), name);
    const mine = body(sql, name);
    expect(base.length).toBeGreaterThan(200);
    expect(strip(mine)).toBe(norm(base));
    // Se agregó algo, y todo lo agregado lleva la marca.
    expect(mine.split("\n").filter((l) => l.includes("OPS-27b")).length).toBeGreaterThan(0);
  });

  it.each(Object.keys(BASES))("%s: el guard corre antes de buscar la fila", (name) => {
    const mine = body(sql, name);
    const begin = mine.search(/\nbegin\n/i);
    const guard = mine.indexOf(BASES[name]!.guard, begin);
    expect(guard, name).toBeGreaterThan(begin);
    // Nada lee tablas ni llama a los helpers que buscan la fila antes del guard
    // (salvo la política del negocio que el propio guard de ajustes necesita).
    const before = mine.slice(begin, guard).replace(/^.*stock_adjustment_policy.*-- OPS-27b$/m, "");
    expect(before, name).not.toMatch(/\bselect\b|_dispatch_lock\(|_pc_lock_for_user\(|_route_lock\(|_config_scope_check\(/i);
    // El guard nuevo levanta un error de permiso (42501).
    expect(mine.slice(guard, guard + 400)).toMatch(/raise exception '(forbidden|forbidden_read_only|forbidden_approver)' using errcode = '42501'/);
  });

  it("dispatch_cancel adelanta también el corte por encargado", () => {
    const mine = body(sql, "dispatch_cancel");
    const early = mine.indexOf("'cancel_requires_manager'");
    expect(early).toBeGreaterThan(0);
    expect(early).toBeLessThan(mine.indexOf("reason_required"));
  });

  it("grants y seguridad iguales al origen", () => {
    for (const [name, { base, grants }] of Object.entries(BASES)) {
      for (const g of grants) expect(sql, name).toContain(g);
      const b = body(read(base), name);
      const m = body(sql, name);
      expect(/security definer/i.test(m), name).toBe(/security definer/i.test(b));
    }
    expect(sql).not.toMatch(/\balter table\b|\bdrop function\b/i);
  });

  it("cada origen es la última definición y nadie la redefine después", () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
    for (const [name, { base }] of Object.entries(BASES)) {
      for (const f of files) {
        if (f <= base || f === MIG || f === SUPERSEDED[name]) continue;
        expect(fnRe(name).test(read(f)), `${name} redefinida en ${f}`).toBe(false);
      }
    }
  });
});
