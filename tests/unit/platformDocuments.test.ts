// @vitest-environment node
// FIS-048 (ADR-250): documentos fiscales de la plataforma. Espejo puro de la
// migración 20270207160000_fis048_platform_documents y chequeos estáticos de
// la migración (RLS sin is_internal, grants, guardas en el servidor).
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  creditNoteFits,
  creditNoteRoom,
  invoiceKey,
  issuerChecklist,
  nextStatusAfter,
  pickClaimable,
  platformCbteTipo,
  redactArcaXml,
  splitIncludedIva,
  type ClaimCandidate,
  type IssuerChecklistInput,
} from "@/lib/billing/platformDocuments";

const SQL = fs.readFileSync(
  path.resolve(__dirname, "..", "..", "supabase", "migrations", "20270207160000_fis048_platform_documents.sql"),
  "utf8",
);
const NOW = new Date("2027-02-07T15:00:00Z");

describe("claves, tipos e IVA", () => {
  it("la factura de un cargo tiene una sola clave", () => {
    expect(invoiceKey("c1")).toBe("inv:c1");
    expect(SQL).toContain("v_key := 'inv:' || c.id::text;");
  });

  it("tipo de comprobante por letra y clase (arca_cbte_tipo)", () => {
    expect(platformCbteTipo("A", "invoice")).toBe(1);
    expect(platformCbteTipo("A", "debit_note")).toBe(2);
    expect(platformCbteTipo("A", "credit_note")).toBe(3);
    expect(platformCbteTipo("B", "invoice")).toBe(6);
    expect(platformCbteTipo("C", "credit_note")).toBe(13);
    expect(platformCbteTipo(null, "invoice")).toBeNull();
  });

  it("IVA incluido: A y B discriminan y cierran exacto; C lleva el total", () => {
    expect(splitIncludedIva(1_210_000, "A")).toEqual({ netCents: 1_000_000, ivaCents: 210_000 });
    const b = splitIncludedIva(899_999, "B");
    expect(b.netCents + b.ivaCents).toBe(899_999);
    expect(b.netCents).toBe(Math.round((899_999 * 100) / 121));
    expect(splitIncludedIva(500_000, "C")).toEqual({ netCents: 500_000, ivaCents: 0 });
    expect(splitIncludedIva(500_000, null)).toEqual({ netCents: 500_000, ivaCents: 0 });
  });
});

describe("tope de NC (§16.3)", () => {
  const ND = { id: "nd1", kind: "debit_note" as const, status: "approved" as const, totalCents: 20_000 };
  it("Σ NC ≤ total + Σ ND; lo cancelado o rechazado no cuenta", () => {
    const kids = [
      ND,
      { id: "nc1", kind: "credit_note" as const, status: "approved" as const, totalCents: 60_000 },
      { id: "nc2", kind: "credit_note" as const, status: "rejected" as const, totalCents: 99_000 },
      { id: "nc3", kind: "credit_note" as const, status: "cancelled" as const, totalCents: 99_000 },
    ];
    expect(creditNoteRoom(100_000, kids)).toBe(60_000);
    expect(creditNoteFits(100_000, kids, 60_000)).toBe(true);
    expect(creditNoteFits(100_000, kids, 60_001)).toBe(false);
    expect(creditNoteFits(100_000, kids, 0)).toBe(false);
    // Al revalidar una NC existente no se cuenta a sí misma.
    expect(creditNoteRoom(100_000, kids, "nc1")).toBe(120_000);
  });

  it("la base lo bloquea en un trigger, también para service_role", () => {
    expect(SQL).toContain("if v_nc + new.total_cents > v_assoc.total_cents + v_nd then");
    expect(SQL).toContain("raise exception 'credit_note_exceeds_assoc'");
    expect(SQL).toMatch(/create trigger platform_documents_guard before insert or update on public\.platform_documents/);
    expect(SQL).toContain("raise exception 'letter_mismatch'");
    expect(SQL).toContain("raise exception 'assoc_other_tenant'");
  });
});

describe("claim: un comprobante en vuelo por serie", () => {
  const base = (over: Partial<ClaimCandidate>): ClaimCandidate => ({
    id: "x",
    status: "pending",
    environment: "homologacion",
    ptoVta: 7,
    cbteTipo: 6,
    letter: "B",
    nextAttemptAt: "2027-02-07T14:00:00Z",
    claimedAt: null,
    createdAt: "2027-02-07T10:00:00Z",
    assocStatus: null,
    hasAssoc: false,
    ...over,
  });

  it("dos pendientes de la misma serie: sale el más viejo; otra serie sale en paralelo", () => {
    const out = pickClaimable(
      [
        base({ id: "b2", createdAt: "2027-02-07T11:00:00Z" }),
        base({ id: "b1" }),
        base({ id: "a1", cbteTipo: 1, letter: "A" }),
      ],
      "homologacion",
      NOW,
    );
    expect(out).toEqual([
      { id: "a1", recovering: false },
      { id: "b1", recovering: false },
    ]);
  });

  it("con uno enviando en la serie no sale otro; con el lease vencido vuelve como recuperación", () => {
    const fresh = base({ id: "s", status: "sending", claimedAt: "2027-02-07T14:59:00Z" });
    expect(pickClaimable([fresh, base({ id: "p" })], "homologacion", NOW)).toEqual([]);
    const stale = base({ id: "s", status: "sending", claimedAt: "2027-02-07T14:50:00Z" });
    expect(pickClaimable([stale, base({ id: "p" })], "homologacion", NOW)).toEqual([{ id: "s", recovering: true }]);
  });

  it("otro ambiente, sin serie, futuro o con el asociado sin aprobar: no sale", () => {
    const out = pickClaimable(
      [
        base({ id: "prod", environment: "produccion" }),
        base({ id: "nopv", ptoVta: null }),
        base({ id: "future", nextAttemptAt: "2027-02-07T16:00:00Z" }),
        base({ id: "nc", cbteTipo: 8, hasAssoc: true, assocStatus: "pending" }),
        base({ id: "nc-ok", cbteTipo: 7, hasAssoc: true, assocStatus: "approved" }),
      ],
      "homologacion",
      NOW,
    );
    expect(out).toEqual([{ id: "nc-ok", recovering: false }]);
  });

  it("la base lo garantiza con un índice único parcial", () => {
    expect(SQL).toContain(
      "on public.platform_documents (environment, pto_vta, cbte_tipo) where status = 'sending';",
    );
    expect(SQL).toContain("on public.platform_documents (environment, pto_vta, cbte_tipo, cbte_nro) where cbte_nro is not null;");
  });
});

describe("resultado de un intento", () => {
  it("retry vuelve a pendiente hasta el intento 10; después dead-letter", () => {
    expect(nextStatusAfter("retry", 3)).toEqual({ status: "pending", deadLetter: false });
    expect(nextStatusAfter("retry", 10)).toEqual({ status: "requires_action", deadLetter: true });
    expect(nextStatusAfter("approved", 1)).toEqual({ status: "approved", deadLetter: false });
    expect(SQL).toContain("if v.attempts >= 10 then");
  });

  it("Token y Sign nunca se guardan", () => {
    const xml = "<a><ns1:Token>SECRETO</ns1:Token><Sign>FIRMA</Sign><Cuit>1</Cuit></a>";
    expect(redactArcaXml(xml)).toBe("<a><Token>***</Token><Sign>***</Sign><Cuit>1</Cuit></a>");
    expect(redactArcaXml(null)).toBeNull();
  });
});

describe("checklist del emisor (§16.1)", () => {
  const full: IssuerChecklistInput = {
    environment: "produccion",
    isActive: true,
    cuit: "30000000007",
    razonSocial: "NinjaSoft",
    ivaCondition: "responsable_inscripto",
    domicilio: "Urquiza 3164",
    ptoVta: 7,
    ptoVtaCheckedAt: "2027-02-01T00:00:00Z",
    certificateReady: true,
    certificateNotAfter: "2028-01-01T00:00:00Z",
    servicesCheckedAt: "2027-02-01T00:00:00Z",
    prodProbeAt: "2027-02-05T00:00:00Z",
    homologationApproved: { invoice: 3, credit_note: 1, debit_note: 1 },
  };

  it("completo da ok", () => {
    expect(issuerChecklist(full, NOW).ok).toBe(true);
  });

  it("hoy (sin CUIT) no da ok", () => {
    const today = { ...full, cuit: null, razonSocial: null, ivaCondition: null, domicilio: null, ptoVta: null, certificateReady: false };
    const r = issuerChecklist(today, NOW);
    expect(r.ok).toBe(false);
    expect(r.items.filter((i) => !i.ok).map((i) => i.key)).toEqual(
      expect.arrayContaining(["issuer_cuit", "issuer_data", "pto_vta", "certificate"]),
    );
  });

  it("falta homologación o la prueba de producción tiene más de 7 días", () => {
    expect(issuerChecklist({ ...full, homologationApproved: { invoice: 3, credit_note: 0, debit_note: 1 } }, NOW).ok).toBe(false);
    expect(issuerChecklist({ ...full, prodProbeAt: "2027-01-30T00:00:00Z" }, NOW).ok).toBe(false);
    expect(issuerChecklist({ ...full, certificateNotAfter: "2027-02-01T00:00:00Z" }, NOW).ok).toBe(false);
  });

  it("homologación no pide pruebas de homologación ni de producción", () => {
    const h = issuerChecklist({ ...full, environment: "homologacion", prodProbeAt: null, homologationApproved: { invoice: 0, credit_note: 0, debit_note: 0 } }, NOW);
    expect(h.ok).toBe(true);
    expect(h.items.map((i) => i.key)).not.toContain("homologation");
  });

  it("producción sólo emite con el checklist completo", () => {
    expect(SQL).toContain("return coalesce((_platform_issuer_checklist('produccion') ->> 'ok')::boolean, false);");
    expect(SQL).toContain("return jsonb_build_object('skipped', 'issuer_not_ready'");
  });
});

describe("migración: RLS y grants", () => {
  it("sin is_internal(); staff por platform_staff_billing_role (internal_scope adentro)", () => {
    expect(SQL).not.toMatch(/is_internal\(\)/);
    expect(SQL.match(/using \(\(select platform_staff_billing_role\(\)\) in \('cobranzas', 'admin', 'super_admin'\)\)/g)).toHaveLength(3);
  });

  it("el negocio sólo ve los aprobados propios", () => {
    expect(SQL).toContain(
      "using (tenant_id = (select current_tenant_id()) and (select is_tenant_manager()) and status = 'approved');",
    );
  });

  it("authenticated sólo lee; las RPC del worker son de service_role", () => {
    for (const t of ["platform_documents", "platform_document_lines", "platform_document_events"]) {
      expect(SQL).toContain(`revoke all on table public.${t} from public, anon, authenticated;`);
      expect(SQL).toContain(`grant select on table public.${t} to authenticated;`);
    }
    for (const fn of [
      "platform_doc_claim(integer)",
      "platform_doc_mark_sending(uuid, jsonb)",
      "platform_doc_apply_result(uuid, jsonb)",
      "platform_doc_enqueue_for_charge(uuid, timestamptz)",
      "platform_doc_consume_fiscal_pending(integer)",
      "platform_issuer_record_check(text, text, integer)",
    ]) {
      expect(SQL).toContain(`revoke all on function public.${fn} from public, anon, authenticated;`);
      expect(SQL).toContain(`grant execute on function public.${fn} to service_role;`);
    }
  });

  it("nada se borra y los eventos son append-only", () => {
    expect(SQL).toContain("create trigger platform_documents_no_delete before delete on public.platform_documents");
    expect(SQL).toContain("create trigger platform_document_events_append_only before update or delete on public.platform_document_events");
  });
});
