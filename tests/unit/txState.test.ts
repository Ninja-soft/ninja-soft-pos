// @vitest-environment node
// PAY-15 (ADR-290): regla de estado central de transacciones (lib/payments/txState.ts)
// y forma de la migración 20270211130000_pay15_estado_transacciones.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { txState, TX_STATES, type TxStateInput } from "@/lib/payments/txState";
import { TX_STATE_CASES } from "../fixtures/txStateCases";

const MIGRATION = path.resolve(
  __dirname,
  "..",
  "..",
  "supabase",
  "migrations",
  "20270211130000_pay15_estado_transacciones.sql",
);
const sql = fs.readFileSync(MIGRATION, "utf8").replace(/\r\n/g, "\n");
// Sin comentarios: lo que de verdad ejecuta Postgres.
const code = sql.replace(/--[^\n]*/g, "");

const base: TxStateInput = {
  intentStatus: "approved",
  amount: 1000,
  refunded: 0,
  openDispute: false,
  chargebackLost: false,
  settled: false,
};

describe("txState", () => {
  it("estados iniciales del intent sin señal de cobro", () => {
    expect(txState({ ...base, intentStatus: "pending" })).toBe("iniciada");
    expect(txState({ ...base, intentStatus: "rejected" })).toBe("rechazada");
    expect(txState({ ...base, intentStatus: "cancelled" })).toBe("anulada");
    expect(txState({ ...base, intentStatus: "expired" })).toBe("anulada");
  });

  it("aprobado o pago sin intent: autorizada", () => {
    expect(txState(base)).toBe("autorizada");
    expect(txState({ ...base, intentStatus: null })).toBe("autorizada");
  });

  it("vencido que se aprueba tarde (PAY-26) pasa de anulada a autorizada", () => {
    expect(txState({ ...base, intentStatus: "expired" })).toBe("anulada");
    expect(txState({ ...base, intentStatus: "approved" })).toBe("autorizada");
  });

  it("reintegro total: reversada; parcial: no cambia el estado", () => {
    expect(txState({ ...base, refunded: 1000 })).toBe("reversada");
    expect(txState({ ...base, refunded: 999.996 })).toBe("reversada");
    expect(txState({ ...base, refunded: 400 })).toBe("autorizada");
    expect(txState({ ...base, refunded: 400, settled: true })).toBe("conciliada");
  });

  it("prioridad: en_disputa > reversada > conciliada > autorizada", () => {
    expect(txState({ ...base, settled: true })).toBe("conciliada");
    expect(txState({ ...base, settled: true, refunded: 1000 })).toBe("reversada");
    expect(txState({ ...base, settled: true, chargebackLost: true })).toBe("reversada");
    expect(txState({ ...base, settled: true, refunded: 1000, openDispute: true })).toBe("en_disputa");
  });

  it("gana el estado más avanzado aunque el intent no esté aprobado", () => {
    expect(txState({ ...base, intentStatus: "expired", settled: true })).toBe("conciliada");
    expect(txState({ ...base, intentStatus: "pending", openDispute: true })).toBe("en_disputa");
    expect(txState({ ...base, intentStatus: "rejected", refunded: 1000 })).toBe("reversada");
  });

  it("los casos de paridad cubren los 7 estados y coinciden con lo esperado", () => {
    const seen = new Set(TX_STATE_CASES.map((c) => c.expected));
    expect([...seen].sort()).toEqual([...TX_STATES].sort());
    for (const c of TX_STATE_CASES) expect(txState(c.input), JSON.stringify(c.input)).toBe(c.expected);
  });
});

describe("migración PAY-15", () => {
  it("vista con security_invoker y sólo lectura para authenticated, nada para anon", () => {
    expect(code).toMatch(/create or replace view public\.payment_transactions_v\s+with \(security_invoker = true\) as/);
    expect(code).toContain("revoke all on table public.payment_transactions_v from anon, authenticated;");
    expect(code).toContain("grant select on table public.payment_transactions_v to authenticated;");
    expect(code).not.toMatch(/grant [^;]*(insert|update|delete)[^;]* payment_transactions_v/);
    expect(code).not.toMatch(/grant [^;]* payment_transactions_v to [^;]*anon/);
  });

  it("nunca is_internal(); el staff entra por internal_scope() y el resto sólo dueño / encargado", () => {
    expect(code).not.toContain("is_internal()");
    expect(code).toContain("(select public.is_tenant_manager())");
    expect(code).toContain("(select public.internal_scope())");
    expect(code).not.toMatch(/security definer/i);
  });

  it("función de estado pura, con search_path fijo y sin anon", () => {
    expect(code).toMatch(/function public\.payment_tx_state\([\s\S]*?\)\s*returns text\s*language sql\s*immutable\s*set search_path = public, pg_temp/);
    expect(code).toMatch(/revoke all on function public\.payment_tx_state\([^)]*\) from public, anon;/);
    expect(code).toMatch(/grant execute on function public\.payment_tx_state\([^)]*\) to authenticated, service_role;/);
  });

  it("no expone datos de tarjeta salvo marca y últimos 4", () => {
    expect(code).not.toMatch(/\b(pan|bin|card_number|titular|holder|cardholder)\b/i);
    expect(code).toContain("right(x.d, 4)");
  });

  it("no crea tablas ni índices (vista reversible y sin backfill)", () => {
    expect(code).not.toMatch(/create (unique )?index/i);
    expect(code).not.toMatch(/create table/i);
  });
});
