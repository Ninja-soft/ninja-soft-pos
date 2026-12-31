import { describe, expect, it } from "vitest";
import {
  CASES,
  claimsFor,
  executionMs,
  isoDay,
  explainSql,
  likePattern,
  lit,
  OWNER,
  seqScans,
} from "@/scripts/explain-hot.mjs";

describe("explain-hot (OPS-44): helpers", () => {
  it("lit escapa comillas simples", () => {
    expect(lit("o'brien")).toBe("'o''brien'");
  });

  it("likePattern escapa comodines como search_like_patterns", () => {
    expect(likePattern("Co")).toBe("%co%");
    expect(likePattern("50%_x")).toBe("%50\\%\\_x%");
  });

  it("claims de un miembro con su negocio en app_metadata", () => {
    const c = JSON.parse(claimsFor("u1", "t1"));
    expect(c).toMatchObject({ sub: "u1", role: "authenticated", app_metadata: { current_tenant_id: "t1" } });
  });

  it("cada caso corre como authenticated (salvo la consulta interna de una RPC definer), con explain analyze y rollback", () => {
    for (const c of CASES) {
      const sql = explainSql(c);
      if (c.as === "definer") expect(sql).not.toContain("set local role");
      else expect(sql).toMatch(/^begin;\nset local role authenticated;/);
      expect(sql).toContain("explain (analyze, buffers");
      expect(sql.trimEnd().endsWith("rollback;")).toBe(true);
    }
    const owner = CASES.find((c) => c.as === "owner");
    expect(owner && explainSql(owner)).toContain(OWNER);
  });

  it("ids únicos y los casos de la tarjeta presentes", () => {
    const ids = CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["catalog_search_vacio", "catalog_search_co", "catalog_search_coca", "payments_list_cashier", "sales_today_cashier", "z_sales"]) {
      expect(ids).toContain(id);
    }
  });

  it("lee el tiempo y los seq scans de un plan", () => {
    const plan = "Limit\n  ->  Seq Scan on catalog_items i\n  ->  Index Scan using x on sales\nExecution Time: 12.345 ms";
    expect(executionMs(plan)).toBe(12.345);
    expect(seqScans(plan)).toEqual(["catalog_items"]);
    expect(executionMs("nada")).toBeNull();
  });

  it("isoDay da la fecha UTC desplazada", () => {
    const now = new Date("2026-12-31T23:30:00Z");
    expect(isoDay(0, now)).toBe("2026-12-31");
    expect(isoDay(1, now)).toBe("2027-01-01");
    expect(isoDay(-30, now)).toBe("2026-12-01");
  });

  it("los rangos de fecha van como literales timestamptz, no current_date", () => {
    for (const c of CASES) expect(c.sql).not.toMatch(/current_date/);
  });
});
