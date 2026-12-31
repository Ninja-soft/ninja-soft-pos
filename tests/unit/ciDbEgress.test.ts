// @vitest-environment node
// SEC-70 (ADR-279): las bases efímeras de CI (`supabase start`) aplican
// migraciones viejas que programan crons con la URL de prod fija; pg_cron los
// dispara durante el arranque, antes de cualquier paso nuestro. Todo job que
// levanta Supabase tiene que cortar el egress de los contenedores ANTES
// (scripts/db/block-container-egress.sh) y verificarlo DESPUÉS
// (unschedule-prod-crons.mjs --assert-egress-blocked).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  CANARY_SQL,
  CANARY_URL,
  PROD_HOST,
  RESPONSES_SQL,
  canaryResultSql,
} from "@/scripts/db/unschedule-prod-crons.mjs";

const ROOT = path.resolve(__dirname, "..", "..");
const WF_DIR = path.join(ROOT, ".github", "workflows");
const workflows = fs.readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f));

// Una línea que EJECUTA el CLI (no un echo ni un comentario).
const STARTS_DB =
  /^\s*(?:-\s+)?(?:run:\s*)?(?:npx\s+)?supabase\s+(?:start|db\s+start|db\s+reset)\b/;
const BLOCK =
  /^\s*(?:-\s+)?run:\s*bash scripts\/db\/block-container-egress\.sh\s*$/;
const ASSERT = /unschedule-prod-crons\.mjs\s+--assert-egress-blocked/;

type Job = { workflow: string; name: string; lines: string[] };

function jobsOf(workflow: string): Job[] {
  const lines = fs
    .readFileSync(path.join(WF_DIR, workflow), "utf8")
    .split(/\r?\n/);
  const jobsAt = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsAt < 0) return [];
  const jobs: Job[] = [];
  for (const line of lines.slice(jobsAt + 1)) {
    const m = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (m?.[1]) jobs.push({ workflow, name: m[1], lines: [] });
    else if (/^\S/.test(line)) break;
    else jobs.at(-1)?.lines.push(line);
  }
  return jobs;
}

const dbJobs = workflows
  .flatMap(jobsOf)
  .filter((j) => j.lines.some((l) => STARTS_DB.test(l)));

describe("CI sin egress a prod durante supabase start (SEC-70)", () => {
  it("encuentra los jobs que levantan Supabase (la regla no queda vacía)", () => {
    const names = dbJobs.map((j) => `${j.workflow}:${j.name}`);
    expect(names).toEqual(
      expect.arrayContaining([
        "ci.yml:rls",
        "ci.yml:e2e-full",
        "ci-cli-canary.yml:rls-latest",
        "restore-drill.yml:restore-drill",
        "perf.yml:explain-hot",
        "perf.yml:carga-3-sucursales",
      ]),
    );
  });

  it.each(dbJobs.map((j) => [`${j.workflow}:${j.name}`, j] as const))(
    "%s corta el egress antes y lo verifica después",
    (_n, job) => {
      const start = job.lines.findIndex((l) => STARTS_DB.test(l));
      const block = job.lines.findIndex((l) => BLOCK.test(l));
      const assert = job.lines.findIndex((l) => ASSERT.test(l));
      expect(
        block,
        "falta `bash scripts/db/block-container-egress.sh` antes de supabase start",
      ).toBeGreaterThanOrEqual(0);
      expect(block).toBeLessThan(start);
      expect(
        assert,
        "falta `node scripts/db/unschedule-prod-crons.mjs --assert-egress-blocked` después",
      ).toBeGreaterThan(start);
    },
  );

  it("la regla rechaza conexiones nuevas de los bridges de Docker hacia afuera", () => {
    const sh = fs.readFileSync(
      path.join(ROOT, "scripts", "db", "block-container-egress.sh"),
      "utf8",
    );
    expect(sh).toMatch(/set -euo pipefail/);
    expect(sh).toMatch(
      /-i br-\+ ! -o br-\+ -m conntrack --ctstate NEW .*-j REJECT/,
    );
    expect(sh).toMatch(/DOCKER-USER/);
  });

  it("el canario nunca apunta a prod y la verificación mira las respuestas HTTP", () => {
    expect(CANARY_URL).not.toContain(PROD_HOST);
    expect(CANARY_URL).toMatch(/^https:\/\//);
    expect(CANARY_SQL).toContain("net.http_get");
    expect(RESPONSES_SQL).toMatch(
      /net\._http_response where status_code is not null/,
    );
    expect(canaryResultSql("12; drop table x")).toContain("where id = NaN");
    expect(canaryResultSql("42")).toContain("where id = 42");
  });
});
