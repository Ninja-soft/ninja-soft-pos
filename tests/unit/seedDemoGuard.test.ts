import { describe, expect, it } from "vitest";
import { isLocalUrl, resolveTarget } from "@/scripts/seed-demo.mjs";

describe("seed-demo · guardarraíl de base local (OPS-16)", () => {
  it("acepta 127.0.0.1, localhost y ::1", () => {
    expect(
      isLocalUrl("postgresql://postgres:postgres@127.0.0.1:54322/postgres"),
    ).toBe(true);
    expect(
      isLocalUrl("postgresql://postgres:postgres@localhost:54322/postgres"),
    ).toBe(true);
    expect(isLocalUrl("postgresql://postgres@[::1]:54322/postgres")).toBe(true);
    expect(isLocalUrl("http://127.0.0.1:54321")).toBe(true);
  });

  it("rechaza hosts remotos, vacíos o inválidos", () => {
    expect(
      isLocalUrl(
        "postgresql://postgres:x@db.abcdefgh.supabase.co:5432/postgres",
      ),
    ).toBe(false);
    expect(
      isLocalUrl("postgresql://postgres:x@127.0.0.1.evil.com:5432/postgres"),
    ).toBe(false);
    expect(isLocalUrl("https://abcdefgh.supabase.co")).toBe(false);
    expect(isLocalUrl("")).toBe(false);
    expect(isLocalUrl(undefined)).toBe(false);
    expect(isLocalUrl("no es una url")).toBe(false);
  });

  it("aborta si DATABASE_URL / DB_URL no es local", () => {
    expect(() =>
      resolveTarget({
        DATABASE_URL: "postgresql://u:p@db.prod.supabase.co:5432/postgres",
      }),
    ).toThrow(/no es local/);
    expect(() =>
      resolveTarget({
        DB_URL: "postgresql://u:p@aws-0.pooler.supabase.com:6543/postgres",
      }),
    ).toThrow(/no es local/);
  });

  it("aborta si SUPABASE_TEST_URL no es local aunque la base lo sea", () => {
    expect(() =>
      resolveTarget({
        DB_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
        SUPABASE_TEST_URL: "https://abcdefgh.supabase.co",
      }),
    ).toThrow(/SUPABASE_TEST_URL/);
  });

  it("no imprime la password de la URL rechazada", () => {
    expect(() =>
      resolveTarget({
        DATABASE_URL: "postgresql://u:secreto@remoto.example.com/db",
      }),
    ).toThrow(/^(?!.*secreto).*$/s);
  });

  it("con URL local usa psql; sin URL, el contenedor docker local", () => {
    expect(
      resolveTarget({
        DB_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
      }),
    ).toEqual({
      kind: "url",
      url: "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
    });
    expect(resolveTarget({})).toEqual({ kind: "docker" });
  });
});
