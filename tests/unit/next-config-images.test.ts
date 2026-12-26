import { describe, expect, it } from "vitest";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import nextConfig from "../../next.config.mjs";

// OPS-56 / ADR-196: el optimizador de imágenes de Next 14 tiene RCE por AVIF y SVG.
// Hasta migrar a Next 15 no se afloja la superficie de `/_next/image`.
describe("next.config images (OPS-56)", () => {
  const images = nextConfig.images ?? {};

  it("no habilita SVG, AVIF ni orígenes remotos", () => {
    expect(images.dangerouslyAllowSVG).toBe(false);
    expect(images.formats).toEqual(["image/webp"]);
    expect(images.remotePatterns).toEqual([]);
    expect(images.domains ?? []).toEqual([]);
  });

  it("sólo optimiza los estáticos propios de public/brand y public/images", () => {
    expect(images.localPatterns).toEqual([
      { pathname: "/brand/**", search: "" },
      { pathname: "/images/**", search: "" },
    ]);
  });

  it("no hay AVIF en las carpetas que entran al optimizador", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const p = join(dir, name);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    const files = ["public/brand", "public/images"].flatMap(walk);
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => /\.(avif|heic|heif)$/i.test(f))).toEqual([]);
  });
});
