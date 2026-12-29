// scripts/release.mjs: un merge de sincronización (main → tanda) no tiene que
// sumar al registro los PRs que ya salieron en un deploy anterior.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { collectRelease } from "@/scripts/release.mjs";

const dir = mkdtempSync(path.join(tmpdir(), "release-sync-"));
const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
let n = 0;
const commit = (subject: string) => {
  writeFileSync(path.join(dir, `f${n++}.txt`), subject);
  git("add", "-A");
  git("commit", "-q", "-m", subject);
};

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("collectRelease con un sync de main en la tanda", () => {
  it("lista sólo los PRs de la tanda, no los ya publicados", async () => {
    git("init", "-q", "-b", "main");
    commit("chore: base");
    git("tag", "v0.0.1");
    // La tanda B sale de main antes del deploy de A.
    git("checkout", "-q", "-b", "tanda/b");
    commit("feat: cosa de B (#20)");
    // Deploy de A: entra a main y se taguea.
    git("checkout", "-q", "main");
    git("checkout", "-q", "-b", "tanda/a");
    commit("feat: cosa de A (#10)");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "Merge pull request #11 from Org/tanda/a", "tanda/a");
    git("tag", "-a", "v0.0.2", "-m", "v0.0.2");
    // Sync de main en la tanda B (merge commit en su first-parent).
    git("checkout", "-q", "tanda/b");
    git("merge", "-q", "--no-ff", "-m", "Merge pull request #21 from Org/chore/sync-b", "main");
    commit("feat: otra cosa de B (#22)");

    const rel = await collectRelease(dir, { from: "v0.0.2", to: "HEAD", prod: "main", tanda: "tanda/b" });
    const prs = rel.blocks.flatMap((b: { prs: { pr: number | null }[] }) => b.prs.map((p) => p.pr));
    expect(prs.sort()).toEqual([20, 22]);
  });
});
