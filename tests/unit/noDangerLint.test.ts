// SEC-45: `react/no-danger` está activa como error en el ESLint del repo. Un uso
// nuevo de dangerouslySetInnerHTML sin `eslint-disable-next-line` justificado
// hace fallar `pnpm lint`. Corre ESLint con la config real (.eslintrc.json).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
// ESLint 8 no trae tipos.
const { ESLint } = require("eslint");
const root = path.resolve(__dirname, "../..");

async function lint(code: string) {
  const eslint = new ESLint({ cwd: root });
  const [res] = await eslint.lintText(code, { filePath: path.join(root, "components/__sec45_fixture__.tsx") });
  return res.messages.filter((m: { ruleId: string | null }) => m.ruleId === "react/no-danger");
}

describe("react/no-danger (SEC-45)", () => {
  it("la config del repo la tiene en error", () => {
    const cfg = JSON.parse(readFileSync(path.join(root, ".eslintrc.json"), "utf8"));
    expect(cfg.rules["react/no-danger"]).toBe("error");
  });

  it("un dangerouslySetInnerHTML nuevo falla", async () => {
    const msgs = await lint(
      `export function X({ html }: { html: string }) {\n  return <div dangerouslySetInnerHTML={{ __html: html }} />;\n}\n`,
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0].severity).toBe(2);
  }, 60_000);

  it("con disable justificado pasa", async () => {
    const msgs = await lint(
      `const S = "1";\nexport function X() {\n  // eslint-disable-next-line react/no-danger -- constante\n  return <script dangerouslySetInnerHTML={{ __html: S }} />;\n}\n`,
    );
    expect(msgs).toHaveLength(0);
  }, 60_000);
});
