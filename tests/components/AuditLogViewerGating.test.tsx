// PRD-68: sin la feature `auditoria` el visor no llama a `audit_log_search`
// (la RPC responde 400 feature_not_in_plan) y muestra el estado bloqueado.
// Tampoco mientras el gating todavía carga.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const feature = vi.hoisted(() => ({ value: undefined as boolean | undefined }));
const calls = vi.hoisted(() => ({ search: [] as boolean[], facets: [] as boolean[], people: [] as boolean[] }));

vi.mock("@/modules/saas/gating", () => ({ useFeature: () => feature.value }));
vi.mock("@/components/saas/UpgradeModal", () => ({ UpgradeModal: () => null }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/modules/branches/hooks", () => ({ useBranches: () => ({ data: [] }) }));
vi.mock("@/modules/staff/hooks", () => ({
  useStaffPeople: (enabled: boolean) => {
    calls.people.push(enabled);
    return { data: [] };
  },
}));
vi.mock("@/modules/security/hooks", () => ({
  useAuditSearch: (_f: unknown, enabled: boolean) => {
    calls.search.push(enabled);
    return { data: undefined, isFetching: false, error: null };
  },
  useAuditFacets: (enabled: boolean) => {
    calls.facets.push(enabled);
    return { data: undefined };
  },
}));
vi.mock("@/components/audit/AuditEventDetail", () => ({
  AuditEventBody: () => null,
  AuditEventHeader: () => null,
  useAuditPresentation: () => ({ presented: null, resolving: false }),
}));

import { AuditLogViewer } from "@/components/security/AuditLogViewer";

describe("AuditLogViewer · gating de auditoria (PRD-68)", () => {
  beforeEach(() => {
    calls.search = [];
    calls.facets = [];
    calls.people = [];
  });

  it("plan sin auditoria: no dispara las queries y muestra el upsell", () => {
    feature.value = false;
    render(<AuditLogViewer />);
    expect(calls.search.every((e) => e === false)).toBe(true);
    expect(calls.facets.every((e) => e === false)).toBe(true);
    expect(calls.people.every((e) => e === false)).toBe(true);
    expect(screen.getByText("El visor de auditoría está en planes superiores")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ver planes" })).toBeTruthy();
  });

  it("gating cargando: todavía no dispara las queries", () => {
    feature.value = undefined;
    render(<AuditLogViewer />);
    expect(calls.search.length).toBeGreaterThan(0);
    expect(calls.search.every((e) => e === false)).toBe(true);
    expect(calls.facets.every((e) => e === false)).toBe(true);
  });

  it("plan con auditoria: dispara la búsqueda", () => {
    feature.value = true;
    render(<AuditLogViewer />);
    expect(calls.search.at(-1)).toBe(true);
    expect(calls.facets.at(-1)).toBe(true);
    expect(screen.queryByText("El visor de auditoría está en planes superiores")).toBeNull();
  });
});
