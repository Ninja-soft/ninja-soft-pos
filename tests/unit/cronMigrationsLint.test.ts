// @vitest-environment node
// OPS-58: las migraciones de cron tenían la URL de PRODUCCIÓN fija en
// cron.schedule(... net.http_post(url := 'https://<ref-prod>.supabase.co/...')),
// y una el anon JWT de prod. Toda base nueva (CI, dev local) le pegaba a las
// Edge de prod. Las migraciones aplicadas son inmutables (CI las desprograma con
// scripts/db/unschedule-prod-crons.mjs); las NUEVAS no pueden repetirlo: la URL
// se lee en runtime de platform_secrets('internal_cron') ->> 'url' (ADR-208).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const DIR = path.resolve(__dirname, "..", "..", "supabase", "migrations");
/** Última migración existente al introducir la regla (las anteriores son inmutables). */
const CUTOFF = "20270201200000";
const PROD_HOST = /hrkditzrsavehnhngakb\.supabase\.co/i;
// JWT literal: header base64url ("eyJ...") + "." + payload.
const JWT_LITERAL = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;

const files = fs.readdirSync(DIR).filter((f) => /^\d{14}_.*\.sql$/.test(f));
const version = (f: string) => f.slice(0, 14);

describe("migraciones nuevas sin URL de prod ni JWT literal (OPS-58)", () => {
  it("el cutoff existe (la regla no se saltea por un typo)", () => {
    expect(files.some((f) => version(f) === CUTOFF)).toBe(true);
  });

  const nuevas = files.filter((f) => version(f) > CUTOFF);
  it.each(nuevas.length ? nuevas : ["(ninguna)"])("%s", (f) => {
    if (f === "(ninguna)") return;
    const sql = fs.readFileSync(path.join(DIR, f), "utf8");
    expect(PROD_HOST.test(sql), `${f}: URL de prod fija; leela de platform_secrets('internal_cron') ->> 'url'`).toBe(false);
    expect(JWT_LITERAL.test(sql), `${f}: JWT literal; leelo de platform_secrets('internal_cron') ->> 'apikey'`).toBe(false);
  });

  it("los patrones detectan lo que tienen que detectar", () => {
    expect(PROD_HOST.test("url := 'https://hrkditzrsavehnhngakb.supabase.co/functions/v1/x'")).toBe(true);
    expect(JWT_LITERAL.test("'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSJ9.sig'")).toBe(true);
    expect(JWT_LITERAL.test("-- eyJ no es un JWT")).toBe(false);
  });
});
