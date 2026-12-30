import { describe, expect, it } from "vitest";
import {
  assertLocalDocker,
  classifyRestoreErrors,
  diffMaps,
  firstDifference,
  isLocalDockerEndpoint,
  normalizeDef,
  parseRows,
  rlsViolations,
  tableDigestSql,
} from "@/scripts/restore-drill.mjs";

describe("restore-drill (OPS-29)", () => {
  it("separa los errores de pg_cron de los inesperados", () => {
    const stderr = [
      "pg_restore: error: could not execute query: ERROR:  can only create extension in database postgres",
      "DETAIL:  Jobs must be scheduled from the database configured in cron.database_name, since the pg_cron background worker reads job descriptions from this database.",
      "Command was: CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;",
      "pg_restore: error: could not execute query: ERROR:  relation \"public.sales\" does not exist",
      "Command was: ALTER TABLE public.sales ENABLE ROW LEVEL SECURITY;",
      "pg_restore: warning: errors ignored on restore: 2",
    ].join("\n");
    const r = classifyRestoreErrors(stderr);
    expect(r.expected).toHaveLength(1);
    expect(r.unexpected).toHaveLength(1);
    expect(r.unexpected[0]).toMatch(/public\.sales/);
  });

  it("Postgres 17: el setval de las secuencias de pg_cron es esperado (OPS-52)", () => {
    const stderr = [
      "pg_restore: error: could not execute query: ERROR:  relation \"cron.jobid_seq\" does not exist",
      "LINE 1: SELECT pg_catalog.setval('cron.jobid_seq', 61, true);",
      "Command was: SELECT pg_catalog.setval('cron.jobid_seq', 61, true);",
      "pg_restore: error: could not execute query: ERROR:  relation \"public.sales_id_seq\" does not exist",
      "Command was: SELECT pg_catalog.setval('public.sales_id_seq', 1, false);",
    ].join("\n");
    const r = classifyRestoreErrors(stderr);
    expect(r.expected).toHaveLength(1);
    expect(r.unexpected).toHaveLength(1);
    expect(r.unexpected[0]).toMatch(/public\.sales_id_seq/);
  });

  it("diffMaps marca distintos y faltantes en los dos sentidos", () => {
    const a = parseRows("public.sales|20|abc\npublic.only_src|1|x\n");
    const b = parseRows("public.sales|19|abd\npublic.only_dst|1|y\n");
    expect(diffMaps(a, b).map((d) => d.key).sort()).toEqual(["public.only_dst", "public.only_src", "public.sales"]);
    expect(diffMaps(a, a)).toEqual([]);
  });

  it("tableDigestSql cita identificadores y escapa comillas", () => {
    const sql = tableDigestSql(["public.sales", "auth.weird\"name"]);
    expect(sql).toContain('from "public"."sales" x');
    expect(sql).toContain('from "auth"."weird""name" x');
    expect(sql.trim().endsWith(";")).toBe(true);
  });

  it("rlsViolations exige que la dueña vea y el ajeno/anon no", () => {
    const tables = ["tenants", "sales", "payments", "products", "customers", "cash_shifts", "stock_movements", "audit_logs"];
    const ok = new Map<string, string>();
    for (const t of tables) {
      ok.set(`owner.${t}`, t === "tenants" ? "1" : "5");
      ok.set(`stranger.${t}`, "0");
      ok.set(`anon.${t}`, t === "tenants" ? "denied" : "0");
    }
    expect(rlsViolations(ok)).toEqual([]);
    const leak = new Map(ok);
    leak.set("stranger.sales", "20");
    leak.set("anon.products", "30");
    expect(rlsViolations(leak)).toHaveLength(2);
  });

  it("normalizeDef iguala la re-impresión de paréntesis sólo en expresiones", () => {
    const src = "CHECK ((((part >= 1) AND (part <= parts_total)) AND (parts_total >= 1)))";
    const dst = "CHECK (((part >= 1) AND (part <= parts_total) AND (parts_total >= 1)))";
    expect(normalizeDef("constraint", src)).toBe(normalizeDef("constraint", dst));
    expect(normalizeDef("constraint", src)).not.toBe(normalizeDef("constraint", dst.replace(">= 1)))", ">= 2)))")));
    expect(normalizeDef("function", "f(a)")).toBe("f(a)");
    expect(normalizeDef("constraint", "CHECK ((x = 'a b'))")).not.toBe(normalizeDef("constraint", "CHECK ((x = 'ab'))"));
    const v1 = "id uuid, kind text\n SELECT s.id, 'sale'::text AS kind FROM s UNION ALL SELECT p.id, 'payment'::text FROM p";
    const v2 = "id uuid, kind text\n SELECT s.id, 'sale'::text AS kind FROM s UNION ALL SELECT p.id, 'payment'::text AS text FROM p";
    expect(normalizeDef("view", v1)).toBe(normalizeDef("view", v2));
    expect(normalizeDef("view", v1)).not.toBe(normalizeDef("view", v1.replace("kind text", "tipo text")));
    expect(firstDifference("abcdef", "abcXef", 2)).toEqual({ at: 3, src: "bcde", dst: "bcXe" });
  });

  it("isLocalDockerEndpoint sólo acepta el socket local", () => {
    expect(isLocalDockerEndpoint("unix:///var/run/docker.sock")).toBe(true);
    expect(isLocalDockerEndpoint("npipe:////./pipe/docker_engine")).toBe(true);
    expect(isLocalDockerEndpoint("tcp://10.0.0.5:2376")).toBe(false);
    expect(isLocalDockerEndpoint("")).toBe(false);
  });

  it("se niega a usar un daemon Docker remoto", () => {
    expect(() => assertLocalDocker({ DOCKER_HOST: "tcp://10.0.0.5:2375" })).toThrow(/DOCKER_HOST/);
    expect(() => assertLocalDocker({ DOCKER_CONTEXT: "prod" })).toThrow(/DOCKER_CONTEXT/);
    expect(() => assertLocalDocker({})).not.toThrow();
  });
});
