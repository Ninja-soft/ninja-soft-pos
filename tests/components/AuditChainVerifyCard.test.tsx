// SEC-41: botón "Verificar cadena" en la ficha del negocio (panel interno).
// Resultado de internal_audit_chain_verify mockeado para cada estado de la
// cadena (ok, gap, link_broken, altered, hash_mismatch, tail_missing,
// altered_unsealed) y para el ancla (coincide, no coincide, sin ancla).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { parseAuditChainResult, type AuditChainResult } from "@/lib/internal/auditChain";

const mutate = vi.fn();
let hookState: { data?: AuditChainResult; error?: Error | null; isPending?: boolean } = {};

vi.mock("@/modules/internal/opsHooks", () => ({
  useVerifyAuditChain: () => ({ mutate, isPending: false, error: null, data: undefined, ...hookState }),
}));

import { AuditChainVerifyCard } from "@/components/internal/AuditChainVerifyCard";

const TENANT = "11111111-1111-1111-1111-111111111111";
const ROW_ID = "22222222-2222-2222-2222-222222222222";
const ANCHOR_OK = {
  anchor_date: "2026-12-29",
  created_at: "2026-12-29T06:00:05Z",
  digest: "a".repeat(64),
  destinations: { email: { ok: true }, storage: { ok: true } },
  ok: true,
  tenant_ok: true,
  head: { seq: 40, hash: "b".repeat(64) },
  issues: [],
  issues_total: 0,
};

function raw(issues: unknown[], extra: Record<string, unknown> = {}, anchor: unknown = ANCHOR_OK) {
  return {
    ok: issues.length === 0 && (anchor === null || (anchor as { tenant_ok: boolean }).tenant_ok),
    tenant_id: TENANT,
    verified_at: "2026-12-30T15:00:00Z",
    chain: {
      ok: issues.length === 0,
      tenant_id: TENANT,
      checked: 42,
      last_seq: 42,
      head_seq: 42,
      unsealed: 0,
      issues,
      verified_at: "2026-12-30T15:00:00Z",
      ...extra,
    },
    anchor,
  };
}

const row = (seq: number | null) => ({
  id: ROW_ID,
  seq,
  created_at: "2026-12-20T13:30:00Z",
  action: "sale_voided",
  entity_type: "sales",
});

function show(r: unknown) {
  hookState = { data: parseAuditChainResult(r) };
  render(<AuditChainVerifyCard tenantId={TENANT} />);
}

beforeEach(() => {
  mutate.mockReset();
  hookState = {};
});

describe("AuditChainVerifyCard", () => {
  it("el botón llama a la verificación desde el principio", () => {
    render(<AuditChainVerifyCard tenantId={TENANT} />);
    fireEvent.click(screen.getByRole("button", { name: "Verificar cadena" }));
    expect(mutate).toHaveBeenCalledWith(null);
    expect(screen.queryByTestId("chain-result")).toBeNull();
  });

  it("ok: cadena íntegra y ancla que coincide", () => {
    show(raw([], { unsealed: 3 }));
    expect(screen.getByText("Cadena íntegra")).toBeInTheDocument();
    expect(screen.getByText(/42 filas selladas \(hasta #42\) y 3 sin sellar/)).toBeInTheDocument();
    const anchor = screen.getByTestId("anchor-block");
    expect(within(anchor).getByText("Coincide")).toBeInTheDocument();
    expect(within(anchor).getByText("29/12/2026", { exact: false })).toBeInTheDocument();
    expect(within(anchor).getByText("a".repeat(64))).toBeInTheDocument();
    expect(within(anchor).getByText(/#40 · hoy #42/)).toBeInTheDocument();
    expect(screen.queryAllByTestId("chain-issue")).toHaveLength(0);
    expect(screen.getByText(/quedó registrado en la auditoría/)).toBeInTheDocument();
  });

  const cases: Array<[string, Record<string, unknown>, string, RegExp]> = [
    ["gap", { kind: "gap", seq: 12, expected: 11, row: row(12) }, "Falta un eslabón", /se esperaba #11/],
    ["link_broken", { kind: "link_broken", seq: 13, row: row(13) }, "Enlace roto", /#13/],
    ["altered", { kind: "altered", seq: 14, id: ROW_ID, row: row(14) }, "Fila alterada", /#14/],
    ["hash_mismatch", { kind: "hash_mismatch", seq: 15, row: row(15) }, "Hash no coincide", /#15/],
    ["tail_missing", { kind: "tail_missing", seq: 50, row: null }, "Falta el final de la cadena", /#50/],
    ["altered_unsealed", { kind: "altered_unsealed", id: ROW_ID, row: row(null) }, "Fila sin sellar alterada", /20\/12\/2026/],
  ];

  it.each(cases)("%s: muestra el problema con la fila", (_kind, issue, title, detail) => {
    show(raw([issue]));
    expect(screen.getByText("La cadena tiene 1 problema")).toBeInTheDocument();
    const item = screen.getByTestId("chain-issue");
    expect(within(item).getByText(title)).toBeInTheDocument();
    expect(item.textContent).toMatch(detail);
    if ((issue as { row: unknown }).row) {
      expect(within(item).getByText(ROW_ID)).toBeInTheDocument();
      expect(within(item).getByText(/10:30/)).toBeInTheDocument();
    }
  });

  it("ancla que no coincide: muestra el problema del negocio", () => {
    show(
      raw([], {}, {
        ...ANCHOR_OK,
        ok: false,
        tenant_ok: false,
        issues: [{ kind: "anchor_mismatch", tenant: TENANT, seq: 40 }],
        issues_total: 1,
      }),
    );
    const anchor = screen.getByTestId("anchor-block");
    expect(within(anchor).getByText("No coincide")).toBeInTheDocument();
    expect(within(anchor).getByTestId("anchor-issues").textContent).toMatch(/La fila anclada cambió de hash \(#40\)/);
  });

  it("ancla con problemas sólo en otros negocios: coincide con aviso", () => {
    show(raw([], {}, { ...ANCHOR_OK, ok: false, issues_total: 2 }));
    const anchor = screen.getByTestId("anchor-block");
    expect(within(anchor).getByText("Coincide")).toBeInTheDocument();
    expect(within(anchor).getByText(/2 problemas en otros negocios/)).toBeInTheDocument();
  });

  it("sin anclas todavía", () => {
    show(raw([], {}, null));
    expect(screen.getByText("Todavía no hay anclas")).toBeInTheDocument();
    expect(screen.queryByTestId("anchor-block")).toBeNull();
  });

  it("negocio sin cabeza anclada", () => {
    show(raw([], {}, { ...ANCHOR_OK, head: null }));
    expect(screen.getByText("Sin cabeza anclada")).toBeInTheDocument();
  });

  it("verificación parcial: ofrece seguir desde el siguiente seq", () => {
    show(raw([], { checked: 20000, last_seq: 20000, head_seq: 25000 }));
    expect(screen.getByText("Verificación parcial")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Seguir desde #20.001/ }));
    expect(mutate).toHaveBeenCalledWith(20001);
  });

  it("error de permiso", () => {
    hookState = { error: new Error("forbidden") };
    render(<AuditChainVerifyCard tenantId={TENANT} />);
    expect(screen.getByText("No se pudo verificar")).toBeInTheDocument();
    expect(screen.getByText(/no puede verificar la cadena/)).toBeInTheDocument();
  });
});
