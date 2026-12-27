// @vitest-environment node
// SEC-13: las funciones SECURITY DEFINER que anon puede ejecutar son
// exactamente las de supabase/security/anon-allowlist.json. Junto con la
// paridad estricta de grants (la base de CI = grants.expected.json), una
// función nueva expuesta a anon sin pasar por la allowlist rompe CI.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..");
const read = (f: string) => JSON.parse(fs.readFileSync(path.join(ROOT, "supabase", "security", f), "utf8"));

describe("allowlist de la superficie anónima", () => {
  it("las SECURITY DEFINER ejecutables por anon son exactamente las de la allowlist", () => {
    const allow = (read("anon-allowlist.json").functions as { sig: string; reason: string }[]).map((f) => f.sig).sort();
    const exposed = (read("grants.expected.json").functions as { sig: string; secdef: boolean; anon: boolean }[])
      .filter((f) => f.secdef && f.anon)
      .map((f) => f.sig)
      .sort();
    expect(exposed).toEqual(allow);
  });

  it("tablas públicas por diseño (SEC-49c): sólo select, con RLS y select de anon en el esperado", () => {
    const tables = read("grants.expected.json").tables as { name: string; anon: string; rls: boolean }[];
    const pub = read("anon-public-tables.json").tables as { name: string; ops: string[]; group: string; reason: string }[];
    expect(pub.length).toBeGreaterThan(0);
    expect(new Set(pub.map((t) => t.name)).size).toBe(pub.length);
    for (const t of pub) {
      expect(t.ops, t.name).toEqual(["select"]);
      expect(t.reason.length, t.name).toBeGreaterThan(10);
      expect(t.group, t.name).toBeTruthy();
      const g = tables.find((x) => x.name === t.name);
      expect(g, t.name).toBeDefined();
      expect(g!.anon, t.name).toBe("s");
      expect(g!.rls, t.name).toBe(true);
    }
  });

  it("los catálogos sin lector anon siguen cerrados y gen_voucher_code no es del Data API (SEC-49c)", () => {
    const tables = read("grants.expected.json").tables as { name: string; anon: string }[];
    for (const name of ["feature_flags", "payment_providers", "plan_addons", "shipping_providers"])
      expect(tables.find((t) => t.name === name)?.anon, name).toBe("");
    const fn = (read("grants.expected.json").functions as { sig: string; anon: boolean; authenticated: boolean }[]).find(
      (f) => f.sig === "gen_voucher_code()",
    );
    expect(fn).toMatchObject({ anon: false, authenticated: false });
  });

  it("cada entrada tiene motivo y grupo", () => {
    for (const f of read("anon-allowlist.json").functions as { sig: string; reason: string; group: string }[]) {
      expect(f.reason.length, f.sig).toBeGreaterThan(10);
      expect(f.group, f.sig).toBeTruthy();
    }
  });
});
