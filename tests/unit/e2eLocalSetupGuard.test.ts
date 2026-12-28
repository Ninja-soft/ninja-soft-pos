import { describe, expect, it } from "vitest";
import {
  formatEnv,
  jwtClaims,
  parseStatusEnv,
  resolveLocalStack,
} from "@/scripts/e2e-local-setup.mjs";

const LOCAL = {
  API_URL: "http://127.0.0.1:54321",
  DB_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
  ANON_KEY: "anon",
  SERVICE_ROLE_KEY: "service",
};

describe("e2e-local-setup · guardarraíl de stack local (OPS-17)", () => {
  it("acepta el stack local de `supabase start`", () => {
    expect(resolveLocalStack(LOCAL)).toEqual({
      apiUrl: "http://127.0.0.1:54321",
      dbUrl: LOCAL.DB_URL,
      anonKey: "anon",
      serviceKey: "service",
    });
  });

  it("aborta si la API no es local", () => {
    for (const API_URL of [
      "https://abcdefgh.supabase.co",
      "http://127.0.0.1.evil.com:54321",
      "http://127.0.0.1:54321?host=db.prod.supabase.co",
      "no es una url",
    ]) {
      expect(() => resolveLocalStack({ ...LOCAL, API_URL }), API_URL).toThrow(/no es local/);
    }
  });

  it("aborta si la base no es local", () => {
    expect(() =>
      resolveLocalStack({
        ...LOCAL,
        DB_URL: "postgresql://postgres:x@db.abcdefgh.supabase.co:5432/postgres",
      }),
    ).toThrow(/base no es local/);
  });

  it("aborta sin API_URL o sin claves", () => {
    expect(() => resolveLocalStack({ ...LOCAL, API_URL: "" })).toThrow(/falta API_URL/);
    expect(() => resolveLocalStack({ ...LOCAL, SERVICE_ROLE_KEY: "" })).toThrow(/faltan/);
  });

  it("el mensaje de error no filtra credenciales de la URL", () => {
    try {
      resolveLocalStack({ ...LOCAL, DB_URL: "postgresql://postgres:s3cr3t@db.x.supabase.co:5432/postgres" });
      throw new Error("no abortó");
    } catch (e) {
      expect(String(e)).not.toContain("s3cr3t");
    }
  });
});

describe("e2e-local-setup · formato", () => {
  it("parsea `supabase status -o env`", () => {
    const vars = parseStatusEnv(
      'API_URL="http://127.0.0.1:54321"\nANON_KEY="eyJ.a.b"\r\nDB_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres"\nbasura\n',
    );
    expect(vars.API_URL).toBe("http://127.0.0.1:54321");
    expect(vars.ANON_KEY).toBe("eyJ.a.b");
    expect(vars.DB_URL).toContain("127.0.0.1:54322");
    expect(Object.keys(vars)).toHaveLength(3);
  });

  it("formatea para $GITHUB_ENV, bash y PowerShell", () => {
    const v = { E2E_QA_TENANT_ID: "t", E2E_SUPABASE_REF: "127" };
    expect(formatEnv(v, "github")).toBe("E2E_QA_TENANT_ID=t\nE2E_SUPABASE_REF=127\n");
    expect(formatEnv(v, "sh")).toBe("export E2E_QA_TENANT_ID='t'\nexport E2E_SUPABASE_REF='127'\n");
    expect(formatEnv(v, "ps1")).toBe("$env:E2E_QA_TENANT_ID = 't'\r\n$env:E2E_SUPABASE_REF = '127'\r\n");
  });

  it("rechaza valores que romperían el archivo de env", () => {
    expect(() => formatEnv({ X: "a\nB=c" }, "github")).toThrow(/inválido/);
    expect(() => formatEnv({ X: "a'b" }, "sh")).toThrow(/inválido/);
  });

  it("lee los claims del JWT", () => {
    const payload = Buffer.from(JSON.stringify({ app_metadata: { current_tenant_id: "t1" } })).toString("base64url");
    expect(jwtClaims(`h.${payload}.s`).app_metadata.current_tenant_id).toBe("t1");
    expect(() => jwtClaims("nojwt")).toThrow(/JWT/);
  });
});
