// @vitest-environment node
// SEC-40 · ADR-207: JSON canónico y digest del ancla diaria de auditoría.
// Los vectores fijos atan el texto exacto: audit_anchor_canonical (SQL) arma
// el mismo string, así que si cambia acá cambia la versión y la función SQL.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  anchorDigest,
  anchorDocument,
  anchorObjectPath,
  artDate,
  base64Utf8,
  canonicalJson,
  opsRecipients,
  pendingDestinations,
  sha256Hex,
} from "@/supabase/functions/_shared/auditAnchor";

const T0 = "00000000-0000-0000-0000-000000000000";
const T1 = "11111111-1111-1111-1111-111111111111";

describe("canonicalJson", () => {
  it("ordena claves, sin espacios, arrays en orden", () => {
    expect(canonicalJson({ b: 1, a: [3, { z: null, y: "x" }], c: true })).toBe('{"a":[3,{"y":"x","z":null}],"b":1,"c":true}');
  });
  it("ordena por unidad de código (mayúsculas antes que minúsculas)", () => {
    expect(canonicalJson({ b: 1, B: 2, _: 3 })).toBe('{"B":2,"_":3,"b":1}');
  });
  it("escapa strings como JSON", () => {
    expect(canonicalJson({ s: 'a"b\\c\nñ' })).toBe('{"s":"a\\"b\\\\c\\nñ"}');
  });
  it("rechaza lo que no es JSON", () => {
    expect(() => canonicalJson({ a: undefined })).toThrow(/undefined/);
    expect(() => canonicalJson(Number.NaN)).toThrow(/non_finite/);
    expect(() => canonicalJson(() => 1)).toThrow(/unsupported/);
  });
});

describe("sha256Hex", () => {
  it("vector de NIST", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("documento y digest del ancla", () => {
  it("vector fijo: cabezas ordenadas por negocio, sin las vacías", async () => {
    const doc = anchorDocument("2027-02-01", [
      { tenant_key: T1.toUpperCase(), last_seq: 12, last_hash: "bb" },
      { tenant_key: "22222222-2222-2222-2222-222222222222", last_seq: 0, last_hash: null },
      { tenant_key: T0, last_seq: "3", last_hash: "aa" },
    ]);
    const { canonical, digest } = await anchorDigest(doc);
    expect(canonical).toBe(
      `{"anchor_date":"2027-02-01","heads":[{"hash":"aa","seq":3,"tenant":"${T0}"},{"hash":"bb","seq":12,"tenant":"${T1}"}],"v":1}`,
    );
    expect(digest).toBe("ef0d7d7aed1f2e5d2b4ceb0913e9503236f96e00cddb03dda3880a980f9661e6");
  });

  it("vector fijo: sin cabezas", async () => {
    const { canonical, digest } = await anchorDigest(anchorDocument("2027-02-01", []));
    expect(canonical).toBe('{"anchor_date":"2027-02-01","heads":[],"v":1}');
    expect(digest).toBe("532d1be3dcbe04b612cb2ebccb728385c4ddf258d07ebab643c1e1c8d556cde1");
  });

  it("re-armado desde audit_anchors.heads da el mismo digest", async () => {
    const a = anchorDocument("2027-02-01", [{ tenant_key: T0, last_seq: 3, last_hash: "aa" }]);
    const b = anchorDocument("2027-02-01", a.heads);
    expect((await anchorDigest(b)).digest).toBe((await anchorDigest(a)).digest);
  });

  it("cambiar un hash cambia el digest", async () => {
    const a = await anchorDigest(anchorDocument("2027-02-01", [{ tenant_key: T0, last_seq: 3, last_hash: "aa" }]));
    const b = await anchorDigest(anchorDocument("2027-02-01", [{ tenant_key: T0, last_seq: 3, last_hash: "ab" }]));
    expect(a.digest).not.toBe(b.digest);
  });

  it("fecha inválida", () => {
    expect(() => anchorDocument("2027-2-1", [])).toThrow(/bad_date/);
    expect(() => anchorObjectPath("x")).toThrow(/bad_date/);
  });

  it("el SQL arma el mismo texto (misma plantilla de claves)", () => {
    const sql = fs.readFileSync(
      path.resolve(__dirname, "..", "..", "supabase", "migrations", "20270201200000_sec40_audit_anchors.sql"),
      "utf8",
    );
    expect(sql).toContain(`'{"anchor_date":"'`);
    expect(sql).toContain(`'","heads":['`);
    expect(sql).toContain(`'{"hash":'`);
    expect(sql).toContain(`',"seq":'`);
    expect(sql).toContain(`',"tenant":'`);
    expect(sql).toContain(`'],"v":1}'`);
    expect(sql).toMatch(/order by \(h ->> 'tenant'\) collate "C"/);
  });
});

describe("helpers", () => {
  it("fecha ART (UTC-3) y ruta del objeto", () => {
    expect(artDate(new Date("2027-02-01T06:00:00Z"))).toBe("2027-02-01");
    expect(artDate(new Date("2027-02-01T02:59:59Z"))).toBe("2027-01-31");
    expect(anchorObjectPath("2027-02-01")).toBe("2027/02/01.json");
  });

  it("destinos pendientes: faltan o fallaron", () => {
    expect(pendingDestinations(null)).toEqual(["email", "storage"]);
    expect(
      pendingDestinations({ email: { ok: true, status: "sent", at: "" }, storage: { ok: false, status: "failed", at: "" } }),
    ).toEqual(["storage"]);
    expect(
      pendingDestinations({ email: { ok: true, status: "sent", at: "" }, storage: { ok: true, status: "stored", at: "" } }),
    ).toEqual([]);
  });

  it("destinatarios de operaciones", () => {
    expect(opsRecipients("Ops@x.com, b@y.com;ops@x.com nope")).toEqual(["ops@x.com", "b@y.com"]);
    expect(opsRecipients(["a@b.co", 3])).toEqual(["a@b.co"]);
    expect(opsRecipients(undefined)).toEqual([]);
  });

  it("base64 UTF-8 por tramos", () => {
    expect(base64Utf8("ñ{}")).toBe(Buffer.from("ñ{}", "utf8").toString("base64"));
    const big = "x".repeat(200_000);
    expect(base64Utf8(big)).toBe(Buffer.from(big, "utf8").toString("base64"));
  });
});
