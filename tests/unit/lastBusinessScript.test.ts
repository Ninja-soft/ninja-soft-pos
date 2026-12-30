// SEC-45: el script inline del layout de auth (LAST_BUSINESS_SCRIPT) es una
// constante y lo que lee de localStorage nunca llega al DOM: sólo prende o
// apaga `data-last-business` (valor vacío) si `logoUrl` es `https?:` o
// `data:image/`. Se ejecuta el script con un document/localStorage falsos.
import { describe, expect, it } from "vitest";
import { LAST_BUSINESS_KEY, LAST_BUSINESS_SCRIPT } from "@/lib/auth/rememberedBusiness";

type Call = [string, ...string[]];

function run(stored: unknown, pathname = "/login") {
  const calls: Call[] = [];
  const documentElement = {
    setAttribute: (...a: string[]) => calls.push(["set", ...a]),
    removeAttribute: (...a: string[]) => calls.push(["remove", ...a]),
  };
  // Cualquier otra vía de escritura al DOM rompe el test.
  const document = new Proxy(
    { documentElement },
    {
      get(target, prop) {
        if (prop === "documentElement") return target.documentElement;
        throw new Error(`acceso inesperado a document.${String(prop)}`);
      },
    },
  );
  const localStorage = {
    getItem: (k: string) => {
      expect(k).toBe(LAST_BUSINESS_KEY);
      return stored === null ? null : typeof stored === "string" ? stored : JSON.stringify(stored);
    },
  };
  new Function("localStorage", "document", "location", LAST_BUSINESS_SCRIPT)(
    localStorage,
    document,
    { pathname },
  );
  return calls;
}

const SHOWN: Call[] = [["set", "data-last-business", ""]];
const HIDDEN: Call[] = [["remove", "data-last-business"]];

describe("LAST_BUSINESS_SCRIPT (SEC-45)", () => {
  it("es una constante sin datos del usuario: sólo interpola la clave", () => {
    expect(LAST_BUSINESS_SCRIPT).toContain(JSON.stringify(LAST_BUSINESS_KEY));
    expect(LAST_BUSINESS_SCRIPT).not.toMatch(/innerHTML|outerHTML|document\.write|insertAdjacent|eval\(|src=/);
    expect(LAST_BUSINESS_SCRIPT).not.toContain("</script");
  });

  it.each([
    "https://cdn.example.com/logo.png",
    "http://cdn.example.com/logo.png",
    "HTTPS://CDN.EXAMPLE.COM/LOGO.PNG",
    "data:image/png;base64,AAAA",
  ])("acepta logoUrl %s", (logoUrl) => {
    expect(run({ name: "Kiosco", logoUrl })).toEqual(SHOWN);
  });

  it.each([
    "javascript:alert(1)",
    " JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "\"><script>alert(1)</script>",
    "'><img src=x onerror=alert(1)>",
    "</script><script>alert(1)</script>",
    "//evil.example.com/logo.png",
    "vbscript:msgbox(1)",
    "",
  ])("rechaza logoUrl %j", (logoUrl) => {
    expect(run({ name: "Kiosco", logoUrl })).toEqual(HIDDEN);
  });

  it("un logoUrl válido con HTML adentro no llega al DOM: el atributo queda vacío", () => {
    const calls = run({ name: "\"><script>alert(1)</script>", logoUrl: "https://x.test/\"><script>alert(1)</script>" });
    expect(calls).toEqual(SHOWN);
    expect(JSON.stringify(calls)).not.toContain("script");
  });

  it("sin negocio, nombre vacío, tipos raros, JSON roto u otra ruta: no marca", () => {
    expect(run(null)).toEqual(HIDDEN);
    expect(run({ name: "  ", logoUrl: "https://x.test/l.png" })).toEqual(HIDDEN);
    expect(run({ name: "K", logoUrl: ["https://x.test/l.png"] })).toEqual(HIDDEN);
    expect(run({ name: { toString: 1 }, logoUrl: "https://x.test/l.png" })).toEqual(HIDDEN);
    expect(run("{no es json</script>")).toEqual([]); // catch silencioso, sin tocar el DOM
    expect(run({ name: "K", logoUrl: "https://x.test/l.png" }, "/signup")).toEqual(HIDDEN);
  });
});
