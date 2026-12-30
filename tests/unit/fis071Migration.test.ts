// @vitest-environment node
// FIS-071 (ADR-257): la migración 20270208120000 recrea arca_cae_email_enqueue
// (FIS-003) y arca_any_due (FIS-009). Las copias tienen que ser las
// definiciones vivas + sólo lo marcado "-- FIS-071", con los mismos grants.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CAE_EMAIL_MAX_ATTEMPTS, caeEmailBackoffMinutes } from "@/supabase/functions/_shared/arca/caeEmail";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270208120000_fis071_reenvio_cae_barrido.sql";
const read = (f: string) => readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");
const sql = read(MIG);

/** Desde `create or replace function <fn>(` hasta el cierre de su cuerpo. */
const body = (s: string, fn: RegExp, close: string) => {
  const i = s.search(fn);
  expect(i, String(fn)).toBeGreaterThanOrEqual(0);
  const end = s.indexOf(close, i);
  expect(end, close).toBeGreaterThan(i);
  return s.slice(i, end + close.length);
};
// Quita lo marcado: las líneas "era:" vuelven a su texto original y el resto de
// las líneas con la marca se van.
const strip = (s: string) =>
  s
    .split("\n")
    .map((l) => {
      const m = /-- FIS-071 era: (.*)$/.exec(l);
      return m ? m[1]! : l;
    })
    .filter((l) => !l.includes("FIS-071"))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const grants = (s: string, sig: string) =>
  s
    .split("\n")
    .filter((l) => /^(revoke|grant) /.test(l) && l.includes(`function public.${sig}`))
    .join("\n");

describe("migración FIS-071", () => {
  it("arca_cae_email_enqueue = la de FIS-003 + CAEA y emission_type (marcados)", () => {
    const fn = /create or replace function public\.arca_cae_email_enqueue\(/;
    const base = norm(body(read("20270205140000_fis003_cae_email_resend.sql"), fn, "$function$;"));
    const mine = body(sql, fn, "$function$;");
    expect(base.length).toBeGreaterThan(2000);
    expect(strip(mine)).toBe(base);
    expect(mine).toContain("not in ('CAE', 'CAEA')");
    expect(mine).toContain("'emission_type', v_doc.emission_type");
    expect(grants(sql, "arca_cae_email_enqueue(uuid)")).toBe(
      grants(read("20270205140000_fis003_cae_email_resend.sql"), "arca_cae_email_enqueue(uuid)"),
    );
  });

  it("arca_any_due = la de FIS-009 + el barrido del reenvío (marcado)", () => {
    const fn = /create or replace function public\.arca_any_due\(/;
    const base = norm(body(read("20270205130000_fis009_arca_series_checks.sql"), fn, "\n$$;"));
    const mine = body(sql, fn, "\n$$;");
    expect(strip(mine)).toBe(base);
    expect(mine).toContain("or public._arca_cae_email_due(); -- FIS-071");
    expect(grants(sql, "arca_any_due()")).toBe(grants(read("20270205130000_fis009_arca_series_checks.sql"), "arca_any_due()"));
  });

  it("son las últimas definiciones (ninguna migración posterior las pisa)", () => {
    const later = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f > MIG);
    for (const f of later) {
      expect(read(f)).not.toMatch(/function (public\.)?(arca_cae_email_enqueue|arca_any_due|arca_cae_email_claim|arca_cae_email_finish)\(/);
    }
    // Y la base de cada copia era la última antes de ésta.
    const before = readdirSync(DIR).filter((f) => f.endsWith(".sql") && f < MIG);
    const lastDef = (re: RegExp) => before.filter((f) => re.test(read(f))).pop();
    expect(lastDef(/create or replace function (public\.)?arca_cae_email_enqueue\(/)).toBe("20270205140000_fis003_cae_email_resend.sql");
    expect(lastDef(/create or replace function (public\.)?arca_any_due\(/)).toBe("20270205130000_fis009_arca_series_checks.sql");
  });

  it("funciones nuevas: SECURITY DEFINER, search_path fijo y sólo service_role", () => {
    for (const sig of [
      "_arca_cae_email_missing(integer)",
      "_arca_cae_email_due()",
      "arca_cae_email_claim(integer, integer)",
      "arca_cae_email_finish(uuid, integer, boolean, text, text)",
    ]) {
      expect(sql).toContain(`revoke all on function public.${sig} from public, anon, authenticated;`);
      expect(sql).toContain(`grant execute on function public.${sig} to service_role;`);
    }
    for (const name of ["_arca_cae_email_missing", "_arca_cae_email_due", "arca_cae_email_claim", "arca_cae_email_finish"]) {
      const b = body(sql, new RegExp(`create or replace function public\\.${name}\\(`), "$function$;");
      expect(b).toContain("security definer");
      expect(b).toContain("set search_path to 'public', 'pg_temp'");
    }
    expect(sql).not.toMatch(/cron\.schedule/);
  });

  it("tope y backoff de la base = espejo TS", () => {
    const claim = body(sql, /create or replace function public\.arca_cae_email_claim\(/, "$function$;");
    const finish = body(sql, /create or replace function public\.arca_cae_email_finish\(/, "$function$;");
    for (const b of [claim, finish]) expect(Number(/c_max\s+constant integer := (\d+);/.exec(b)?.[1])).toBe(CAE_EMAIL_MAX_ATTEMPTS);
    expect(sql).toMatch(/e\.attempts < 5;\s*$/);
    const steps = /array\[([\d, ]+)\]/.exec(finish)![1]!.split(",").map((x) => Number(x.trim()));
    expect(steps).toEqual([1, 2, 3, 4].map(caeEmailBackoffMinutes));
  });
});
