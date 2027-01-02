import { describe, expect, it } from "vitest";
import { contrast } from "@/lib/invoices/style";
import {
  AA_TEXT,
  AA_UI,
  THEME_SURFACES,
  businessAccentCss,
  panelAccentPalette,
} from "@/lib/theme/businessAccent";
import type { ThemeName } from "@/lib/theme/ThemeProvider";

// PLT-04 · ADR-324: paleta del panel a partir del acento del negocio.
const THEMES = Object.keys(THEME_SURFACES) as ThemeName[];
const minVs = (c: string, t: ThemeName) => Math.min(...THEME_SURFACES[t].surfaces.map((s) => contrast(c, s)));

describe("panelAccentPalette", () => {
  it("un acento amarillo queda en AA sobre el fondo oscuro (ninja-dark) y con tinta oscura", () => {
    const p = panelAccentPalette("#FFD21F", "ninja-dark")!;
    expect(minVs(p.text, "ninja-dark")).toBeGreaterThanOrEqual(AA_TEXT);
    expect(contrast(p.solid, p.on)).toBeGreaterThanOrEqual(AA_TEXT);
    // Blanco sobre amarillo no llega: la tinta es oscura.
    expect(p.on).toBe("#141414");
    // Ya pasaba: no se altera.
    expect(p.solid).toBe("#ffd21f");
  });

  it("el amarillo sobre el tema claro se oscurece hasta AA", () => {
    const p = panelAccentPalette("#FFD21F", "ninja-light")!;
    expect(contrast("#FFD21F", "#ffffff")).toBeLessThan(AA_TEXT);
    expect(p.text).not.toBe("#ffd21f");
    expect(minVs(p.text, "ninja-light")).toBeGreaterThanOrEqual(AA_TEXT);
    expect(minVs(p.solid, "ninja-light")).toBeGreaterThanOrEqual(AA_UI);
    expect(contrast(p.solid, p.on)).toBeGreaterThanOrEqual(AA_TEXT);
  });

  it("un acento muy oscuro se aclara sobre ninja-dark", () => {
    const p = panelAccentPalette("#111827", "ninja-dark")!;
    expect(minVs(p.text, "ninja-dark")).toBeGreaterThanOrEqual(AA_TEXT);
    expect(minVs(p.solid, "ninja-dark")).toBeGreaterThanOrEqual(AA_UI);
    expect(contrast(p.solid, p.on)).toBeGreaterThanOrEqual(AA_TEXT);
  });

  it.each(["#EC3F17", "#FF6A1A", "#FFB020", "#16A34A", "#2DB8A3", "#0EA5E9", "#3B82F6", "#7C4DFF", "#A855F7", "#E8456B", "#ffffff", "#000000", "#777777"])(
    "%s cumple AA en los cuatro temas (texto, relleno y hover)",
    (hex) => {
      for (const t of THEMES) {
        const p = panelAccentPalette(hex, t)!;
        expect(minVs(p.text, t)).toBeGreaterThanOrEqual(AA_TEXT);
        expect(minVs(p.solid, t)).toBeGreaterThanOrEqual(AA_UI);
        expect(contrast(p.solid, p.on)).toBeGreaterThanOrEqual(AA_TEXT);
        expect(contrast(p.solidHover, p.on)).toBeGreaterThanOrEqual(AA_TEXT);
      }
    },
  );

  it("un acento inválido devuelve null (tema base)", () => {
    expect(panelAccentPalette(null, "ninja-dark")).toBeNull();
    expect(panelAccentPalette("red", "ninja-dark")).toBeNull();
    expect(panelAccentPalette("#12345", "ninja-light")).toBeNull();
  });
});

describe("businessAccentCss", () => {
  it("define sólo variables existentes por tema y nunca los colores de estado", () => {
    const css = businessAccentCss("#3B82F6")!;
    for (const t of THEMES) expect(css).toContain(`html[data-theme="${t}"]`);
    expect(css).toContain("html:not([data-theme])");
    for (const v of ["--accent:", "--accent-foreground:", "--primary:", "--pos-solid:", "--pos-on:", "--ring:", "--ninja-flame-soft:"]) {
      expect(css).toContain(v);
    }
    expect(css).not.toMatch(/--destructive|--status-/);
    expect(css).toMatch(/--ninja-flame-soft:\d+ \d+ \d+/);
  });

  it("sin acento válido no genera hoja", () => {
    expect(businessAccentCss(undefined)).toBeNull();
    expect(businessAccentCss("")).toBeNull();
  });
});
