import { describe, it, expect } from "vitest";
import {
  parseSpecifier,
  extractSpecifiers,
  buildReport,
  renderMarkdown,
  collectImports,
} from "@/scripts/edge-deps-report.mjs";

describe("parseSpecifier (OPS-50)", () => {
  it("npm: con y sin scope, con subpath", () => {
    expect(parseSpecifier("npm:nodemailer@6.9.16")).toMatchObject({ registry: "npm", name: "nodemailer", version: "6.9.16" });
    expect(parseSpecifier("npm:@supabase/supabase-js@2.47.10/dist")).toMatchObject({
      registry: "npm",
      name: "@supabase/supabase-js",
      version: "2.47.10",
    });
  });

  it("esm.sh: scope, prefijo de build y query", () => {
    expect(parseSpecifier("https://esm.sh/@supabase/supabase-js@2.47.10")).toMatchObject({
      registry: "esm.sh",
      name: "@supabase/supabase-js",
      version: "2.47.10",
    });
    expect(parseSpecifier("https://esm.sh/v135/fflate@0.8.2?target=deno")).toMatchObject({ name: "fflate", version: "0.8.2" });
  });

  it("jsr: y deno.land (x/ y std)", () => {
    expect(parseSpecifier("jsr:@std/assert@1.0.0")).toMatchObject({ registry: "jsr", name: "@std/assert", version: "1.0.0" });
    expect(parseSpecifier("https://deno.land/x/imagescript@1.3.0/mod.ts")).toMatchObject({
      registry: "deno.land",
      name: "imagescript",
      version: "1.3.0",
    });
    expect(parseSpecifier("https://deno.land/std@0.224.0/http/server.ts")).toMatchObject({ name: "std", version: "0.224.0" });
  });

  it("sin versión fijada → version null; otros orígenes → null", () => {
    expect(parseSpecifier("npm:pdf-lib")).toMatchObject({ name: "pdf-lib", version: null });
    expect(parseSpecifier("https://esm.sh/@supabase/supabase-js")).toMatchObject({ name: "@supabase/supabase-js", version: null });
    expect(parseSpecifier("https://cdn.example.com/x@1.0.0")).toBeNull();
    expect(parseSpecifier("npm:@scope")).toBeNull();
  });
});

describe("extractSpecifiers", () => {
  it("toma imports estáticos, dinámicos y re-exports; ignora comentarios y strings sueltos", () => {
    const src = [
      'import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";',
      "import nodemailer from 'npm:nodemailer@6.9.16';",
      'import "npm:side-effect@1.0.0";',
      'const m = await import("npm:pdf-lib@1.17.1");',
      'export { x } from "jsr:@std/assert@1.0.0";',
      "// la Edge pasa `npm:pdf-lib@9.9.9` (comentario)",
      " * import x from \"npm:doc-only@0.0.1\"",
      'const url = "https://esm.sh/not-an-import@1.0.0";',
      'import { local } from "../_shared/x.ts";',
    ].join("\n");
    expect(extractSpecifiers(src)).toEqual([
      "https://esm.sh/@supabase/supabase-js@2.47.10",
      "npm:nodemailer@6.9.16",
      "npm:side-effect@1.0.0",
      "npm:pdf-lib@1.17.1",
      "jsr:@std/assert@1.0.0",
    ]);
  });

  it("deno.json / import_map.json: valores del mapa de imports", () => {
    const json = JSON.stringify({ imports: { "node-forge": "npm:node-forge@1.5.0", local: "./x.ts" } });
    expect(extractSpecifiers(json, { json: true })).toEqual(["npm:node-forge@1.5.0"]);
  });
});

describe("buildReport", () => {
  const imports = [
    { file: "a/index.ts", spec: "https://esm.sh/@supabase/supabase-js@2.47.10" },
    { file: "b/index.ts", spec: "https://esm.sh/@supabase/supabase-js@2.47.10" },
    { file: "c/index.ts", spec: "npm:@supabase/supabase-js@2.50.0" },
    { file: "c/index.ts", spec: "npm:pdf-lib@1.17.1" },
    { file: "d/index.ts", spec: "npm:fflate" },
  ];
  const report = buildReport(imports, { "@supabase/supabase-js": "^2.106.2", "pdf-lib": "1.17.1" });

  it("agrupa por paquete entre orígenes, cuenta y ordena por uso", () => {
    const sb = report.packages[0]!;
    expect(sb.name).toBe("@supabase/supabase-js");
    expect(sb.count).toBe(3);
    expect(sb.files).toBe(3);
    expect(sb.registries).toEqual(["esm.sh", "npm"]);
    expect(sb.versions).toEqual({ "2.47.10": 2, "2.50.0": 1 });
    expect(sb.front).toBe("^2.106.2");
  });

  it("marca más de una versión y sin fijar", () => {
    expect(report.multipleVersions).toEqual(["@supabase/supabase-js"]);
    expect(report.unpinned).toEqual(["fflate"]);
    expect(report.packages.find((p) => p.name === "pdf-lib")?.multipleVersions).toBe(false);
  });

  it("el markdown lista avisos y la versión del front", () => {
    const md = renderMarkdown(report);
    expect(md).toContain("| `@supabase/supabase-js` | esm.sh, npm | 2.47.10 (2), 2.50.0 (1) | 3 | `^2.106.2` | más de una versión |");
    expect(md).toContain("**Sin versión fijada:** `fflate`.");
  });
});

describe("repo real", () => {
  it("encuentra supabase-js en las Edge", () => {
    const report = buildReport(collectImports());
    expect(report.packages.some((p) => p.name === "@supabase/supabase-js")).toBe(true);
  });
});
