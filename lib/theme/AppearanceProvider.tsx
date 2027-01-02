"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import { persistPrefs } from "./preferences";
import { businessAccentCss } from "./businessAccent";

export type DisplayFont = "sora" | "bricolage" | "syne" | "outfit";
export type PriceFont = "inter" | "spacemono" | "plexmono" | "jetbrains";
export type BgStyle = "dots" | "grid" | "crosses" | "diagonal" | "mesh";
export type PriceAccent = "marca" | "flama" | "violeta" | "oro" | "neutro";

// Degradado de resalte para los números/precios. "neutro" = color del tema.
export const PRICE_ACCENTS: Record<
  PriceAccent,
  { label: string; gradient: string }
> = {
  marca: {
    label: "Marca",
    gradient: "linear-gradient(135deg, #FF4B22 0%, #FF8A1F 48%, #FFD21F 100%)",
  },
  flama: { label: "Flama", gradient: "linear-gradient(135deg, #FF6A1A, #E63E18)" },
  violeta: { label: "Violeta", gradient: "linear-gradient(135deg, #FF4B22, #7C4DFF)" },
  oro: { label: "Oro", gradient: "linear-gradient(135deg, #FFD21F, #FF8A1F)" },
  neutro: { label: "Neutro", gradient: "" },
};

export const DISPLAY_FONTS: Record<DisplayFont, { var: string; label: string }> = {
  sora: { var: "--font-sora", label: "Sora" },
  bricolage: { var: "--font-bricolage", label: "Bricolage Grotesque" },
  syne: { var: "--font-syne", label: "Syne" },
  outfit: { var: "--font-outfit", label: "Outfit" },
};
export const PRICE_FONTS: Record<PriceFont, { var: string; label: string }> = {
  inter: { var: "--font-inter", label: "Inter tabular" },
  spacemono: { var: "--font-spacemono", label: "Space Mono" },
  plexmono: { var: "--font-plexmono", label: "IBM Plex Mono" },
  jetbrains: { var: "--font-jetbrains", label: "JetBrains Mono" },
};
export const BG_STYLES: Record<BgStyle, string> = {
  dots: "Dot grid",
  grid: "Grid de líneas",
  crosses: "Cruces tech",
  diagonal: "Diagonales",
  mesh: "Mesh / glow",
};

const KEYS = {
  display: "ninja-display",
  price: "ninja-price",
  bg: "ninja-bg",
  priceAccent: "ninja-price-accent",
  // PLT-04: "on" | "off" (default on) — usar el acento del negocio en el panel.
  businessAccent: "ninja-business-accent",
};
const DEFAULTS = {
  display: "sora",
  price: "inter",
  bg: "dots",
  priceAccent: "violeta",
} as const;

// `persist: false`: aplica sin reescribir en el servidor (carga de las prefs remotas).
type SetOpts = { persist?: boolean };

interface AppearanceValue {
  display: DisplayFont;
  price: PriceFont;
  bg: BgStyle;
  priceAccent: PriceAccent;
  setDisplay: (v: DisplayFont, opts?: SetOpts) => void;
  setPrice: (v: PriceFont, opts?: SetOpts) => void;
  setBg: (v: BgStyle, opts?: SetOpts) => void;
  setPriceAccent: (v: PriceAccent, opts?: SetOpts) => void;
  /** PLT-04: preferencia del usuario "Usar el color de mi negocio en el panel". */
  businessAccent: boolean;
  setBusinessAccent: (v: boolean, opts?: SetOpts) => void;
  /**
   * PLT-04: acento del negocio habilitado (hex) o null (tema base). Lo llama
   * BusinessAccentSync sólo con la feature `personalizacion_marca` activa.
   */
  setTenantAccent: (hex: string | null) => void;
}

const Ctx = createContext<AppearanceValue | null>(null);

function applyDisplay(v: DisplayFont) {
  document.documentElement.style.setProperty(
    "--font-display",
    `var(${DISPLAY_FONTS[v].var})`,
  );
}
function applyPrice(v: PriceFont) {
  document.documentElement.style.setProperty(
    "--font-price",
    `var(${PRICE_FONTS[v].var})`,
  );
}
function applyBg(v: BgStyle) {
  document.documentElement.setAttribute("data-bg", v);
}
function applyPriceAccent(v: PriceAccent) {
  const r = document.documentElement;
  r.setAttribute("data-price-accent", v);
  r.style.setProperty("--price-gradient", PRICE_ACCENTS[v].gradient);
}

const BUSINESS_ACCENT_STYLE_ID = "ns-business-accent";

// PLT-04: inyecta (o quita) la hoja con las variables del acento por tema.
function applyBusinessAccent(css: string | null) {
  let el = document.getElementById(BUSINESS_ACCENT_STYLE_ID) as HTMLStyleElement | null;
  if (!css) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("style");
    el.id = BUSINESS_ACCENT_STYLE_ID;
    document.head.appendChild(el);
  }
  if (el.textContent !== css) el.textContent = css;
}

export function AppearanceProvider({ children }: { children: React.ReactNode }) {
  const [display, setDisplayS] = useState<DisplayFont>(DEFAULTS.display);
  const [price, setPriceS] = useState<PriceFont>(DEFAULTS.price);
  const [bg, setBgS] = useState<BgStyle>(DEFAULTS.bg);
  const [priceAccent, setPriceAccentS] = useState<PriceAccent>(
    DEFAULTS.priceAccent,
  );
  const [businessAccent, setBusinessAccentS] = useState(true);
  const [tenantAccent, setTenantAccentS] = useState<string | null>(null);

  useEffect(() => {
    const d = localStorage.getItem(KEYS.display) as DisplayFont | null;
    const p = localStorage.getItem(KEYS.price) as PriceFont | null;
    const b = localStorage.getItem(KEYS.bg) as BgStyle | null;
    const a = localStorage.getItem(KEYS.priceAccent) as PriceAccent | null;
    if (d && d in DISPLAY_FONTS) setDisplayS(d);
    if (p && p in PRICE_FONTS) setPriceS(p);
    if (b && b in BG_STYLES) setBgS(b);
    if (a && a in PRICE_ACCENTS) setPriceAccentS(a);
    if (localStorage.getItem(KEYS.businessAccent) === "off") setBusinessAccentS(false);
  }, []);

  // El acento sólo se aplica con la preferencia encendida y un acento válido;
  // si no, queda el tema base.
  useEffect(() => {
    applyBusinessAccent(businessAccent ? businessAccentCss(tenantAccent) : null);
  }, [businessAccent, tenantAccent]);

  const setDisplay = useCallback((v: DisplayFont, opts?: SetOpts) => {
    setDisplayS(v);
    applyDisplay(v);
    try { localStorage.setItem(KEYS.display, v); } catch {}
    if (opts?.persist !== false) void persistPrefs();
  }, []);
  const setPrice = useCallback((v: PriceFont, opts?: SetOpts) => {
    setPriceS(v);
    applyPrice(v);
    try { localStorage.setItem(KEYS.price, v); } catch {}
    if (opts?.persist !== false) void persistPrefs();
  }, []);
  const setBg = useCallback((v: BgStyle, opts?: SetOpts) => {
    setBgS(v);
    applyBg(v);
    try { localStorage.setItem(KEYS.bg, v); } catch {}
    if (opts?.persist !== false) void persistPrefs();
  }, []);
  const setPriceAccent = useCallback((v: PriceAccent, opts?: SetOpts) => {
    setPriceAccentS(v);
    applyPriceAccent(v);
    try { localStorage.setItem(KEYS.priceAccent, v); } catch {}
    if (opts?.persist !== false) void persistPrefs();
  }, []);

  const setBusinessAccent = useCallback((v: boolean, opts?: SetOpts) => {
    setBusinessAccentS(v);
    try { localStorage.setItem(KEYS.businessAccent, v ? "on" : "off"); } catch {}
    if (opts?.persist !== false) void persistPrefs();
  }, []);
  const setTenantAccent = useCallback((hex: string | null) => {
    setTenantAccentS(hex);
  }, []);

  return (
    <Ctx.Provider
      value={{
        display,
        price,
        bg,
        priceAccent,
        setDisplay,
        setPrice,
        setBg,
        setPriceAccent,
        businessAccent,
        setBusinessAccent,
        setTenantAccent,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useAppearance(): AppearanceValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAppearance dentro de <AppearanceProvider>");
  return v;
}

// Anti-FOUC: aplica fuentes/fondo antes de la hidratación.
export const appearanceInitScript = `
(function(){
  try{
    var DF={sora:'--font-sora',bricolage:'--font-bricolage',syne:'--font-syne',outfit:'--font-outfit'};
    var PF={inter:'--font-inter',spacemono:'--font-spacemono',plexmono:'--font-plexmono',jetbrains:'--font-jetbrains'};
    var d=localStorage.getItem('${KEYS.display}'); d=DF[d]?d:'${DEFAULTS.display}';
    var p=localStorage.getItem('${KEYS.price}'); p=PF[p]?p:'${DEFAULTS.price}';
    var bgs=['dots','grid','crosses','diagonal','mesh'];
    var b=localStorage.getItem('${KEYS.bg}'); b=bgs.indexOf(b)!==-1?b:'${DEFAULTS.bg}';
    var PA={marca:'linear-gradient(135deg, #FF4B22 0%, #FF8A1F 48%, #FFD21F 100%)',flama:'linear-gradient(135deg, #FF6A1A, #E63E18)',violeta:'linear-gradient(135deg, #FF4B22, #7C4DFF)',oro:'linear-gradient(135deg, #FFD21F, #FF8A1F)',neutro:''};
    var a=localStorage.getItem('${KEYS.priceAccent}'); a=PA[a]!==undefined?a:'${DEFAULTS.priceAccent}';
    var r=document.documentElement;
    r.style.setProperty('--font-display','var('+DF[d]+')');
    r.style.setProperty('--font-price','var('+PF[p]+')');
    r.setAttribute('data-bg',b);
    r.setAttribute('data-price-accent',a);
    r.style.setProperty('--price-gradient',PA[a]);
  }catch(e){
    document.documentElement.setAttribute('data-bg','grid');
  }
})();
`;
