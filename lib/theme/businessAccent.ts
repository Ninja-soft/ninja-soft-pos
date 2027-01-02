// PLT-04 · ADR-324: el color de acento del negocio (tenant_branding.accent,
// feature `personalizacion_marca`) aplicado al tema del panel. PURO.
//
// Por cada tema calcula las variables CSS que YA existen en app/globals.css
// (no se toca tailwind.config.ts) con contraste WCAG AA garantizado:
//   · --accent / --primary / --pos-solid: relleno sólido (botón principal,
//     switches, checks). Texto encima (--*-foreground / --pos-on) ≥ 4.5:1 y el
//     relleno se distingue del fondo y de las tarjetas ≥ 3:1 (1.4.11).
//   · --ninja-flame-soft / --ring: el acento como texto, íconos y foco sobre el
//     fondo del tema ≥ 4.5:1.
// Si el acento crudo no llega, se oscurece (temas claros) o se aclara (temas
// oscuros) con `mix()` hasta que pase. Nunca pisa los colores de estado
// (--destructive, --status-*): un acento rojo no se confunde con un error.

import { accentPalette, contrast, mix } from "@/lib/invoices/style";
import type { ThemeName } from "./ThemeProvider";

const HEX = /^#[0-9a-fA-F]{6}$/;
export const AA_TEXT = 4.5;
export const AA_UI = 3;

const WHITE = "#ffffff";
const BLACK = "#000000";
/** Tinta oscura para texto sobre acentos claros (amarillo, lima…). */
const DARK_INK = "#141414";

/** Superficies opacas de cada tema contra las que se mide el contraste. */
export const THEME_SURFACES: Record<ThemeName, { dark: boolean; surfaces: string[] }> = {
  "ninja-dark": { dark: true, surfaces: ["#0a0518", "#15103a"] },
  "ninja-noir": { dark: true, surfaces: ["#0b0c0f", "#15171c"] },
  "ninja-light": { dark: false, surfaces: ["#f6f5fc", "#ffffff"] },
  "ninja-sand": { dark: false, surfaces: ["#fbf7f1", "#ffffff"] },
};

export interface PanelAccent {
  /** Relleno sólido (botón principal). */
  solid: string;
  solidHover: string;
  /** Texto sobre el relleno sólido. */
  on: string;
  /** El acento como texto/ícono sobre el fondo del tema. */
  text: string;
}

export function isAccentHex(v: unknown): v is string {
  return typeof v === "string" && HEX.test(v);
}

const minContrast = (c: string, surfaces: string[]) =>
  Math.min(...surfaces.map((s) => contrast(c, s)));

/** Aleja `c` del fondo (aclara en oscuro, oscurece en claro) hasta `ok`. */
function pushAway(c: string, dark: boolean, ok: (c: string) => boolean): string {
  const toward = dark ? WHITE : BLACK;
  let out = c;
  for (let i = 0; i < 40 && !ok(out); i++) out = mix(out, toward, 0.9);
  return ok(out) ? out : toward;
}

/** Tinta con contraste AA sobre `solid`, o null si ninguna llega. */
function inkFor(solid: string): string | null {
  const w = contrast(solid, WHITE);
  const d = contrast(solid, DARK_INK);
  if (w >= AA_TEXT && w >= d) return WHITE;
  if (d >= AA_TEXT) return DARK_INK;
  if (w >= AA_TEXT) return WHITE;
  return null;
}

/**
 * Paleta del panel para un acento y un tema. Devuelve null si el acento no es
 * un hex válido (se usa el tema base).
 */
export function panelAccentPalette(accent: unknown, theme: ThemeName): PanelAccent | null {
  if (!isAccentHex(accent)) return null;
  const base = accentPalette(accent).accent.toLowerCase();
  const { dark, surfaces } = THEME_SURFACES[theme];

  // Relleno: primero que se distinga del fondo; después que alguna tinta llegue
  // a AA. Alejarse del fondo sólo mejora la tinta del lado opuesto, así que el
  // bucle converge (en el extremo, blanco/negro).
  const solid = pushAway(base, dark, (c) => minContrast(c, surfaces) >= AA_UI && inkFor(c) !== null);
  const on = inkFor(solid) ?? (dark ? DARK_INK : WHITE);
  // Hover: un paso alejándose de la tinta (el contraste con el texto sube).
  const solidHover = mix(solid, on === WHITE ? BLACK : WHITE, 0.9);

  const text = pushAway(base, dark, (c) => minContrast(c, surfaces) >= AA_TEXT);
  return { solid, solidHover, on, text };
}

function triplet(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
}

/**
 * Hoja de estilos con el acento para todos los temas. Especificidad
 * `html[data-theme=…]` (0,1,1): gana a `:root` y a `[data-theme=…]` de
 * globals.css; el POS sigue pisando --pos-* con su propio acento en su
 * contenedor (pos_layout.accent).
 */
export function businessAccentCss(accent: unknown): string | null {
  if (!isAccentHex(accent)) return null;
  const rules: string[] = [];
  for (const theme of Object.keys(THEME_SURFACES) as ThemeName[]) {
    const p = panelAccentPalette(accent, theme);
    if (!p) return null;
    const decl = [
      `--accent:${p.solid}`,
      `--accent-foreground:${p.on}`,
      `--primary:${p.solid}`,
      `--primary-foreground:${p.on}`,
      `--pos-solid:${p.solid}`,
      `--pos-solid-hover:${p.solidHover}`,
      `--pos-on:${p.on}`,
      `--ring:${p.text}`,
      `--ninja-flame-soft:${triplet(p.text)}`,
    ].join(";");
    // Sin atributo, globals.css usa Void (:root): mismo acento que ninja-dark.
    const sel = theme === "ninja-dark" ? `html[data-theme="${theme}"],html:not([data-theme])` : `html[data-theme="${theme}"]`;
    rules.push(`${sel}{${decl}}`);
  }
  return rules.join("\n");
}
