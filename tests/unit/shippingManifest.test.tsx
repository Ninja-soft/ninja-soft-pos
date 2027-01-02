// LOG-05 (ADR-325): manifiesto diario por logística y sucursal. Armado puro y
// snapshot en texto de lo que sale en el PDF (el mismo nodo que captura el
// motor de remitos).
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ManifestDocument } from "@/components/shipping/ManifestDocument";
import {
  MANIFEST_ROWS_PER_PAGE,
  buildManifest,
  isManifestDate,
  manifestDayRange,
  manifestFileName,
  manifestPages,
  todayAr,
  type ManifestShipment,
} from "@/lib/shipping/manifest";

const STORE = "11111111-1111-1111-1111-111111111111";
const OTHER_STORE = "22222222-2222-2222-2222-222222222222";

function ship(p: Partial<ManifestShipment> & { id: string }): ManifestShipment {
  return {
    store_id: STORE,
    provider_key: "andreani",
    status: "label_ready",
    created_at: "2027-01-05T14:00:00Z",
    deleted_at: null,
    tracking_number: `TRK-${p.id}`,
    order_ref: null,
    service_type: "door",
    pickup_point: null,
    recipient: { name: `Cliente ${p.id}` },
    destination: { street: "San Martín", number: "100", postal_code: "2000", city: "Rosario", province: "Santa Fe" },
    package_count: 1,
    total_weight_kg: 1.5,
    declared_value: 10000,
    ...p,
  };
}

const F = { provider: "andreani", storeId: STORE, date: "2027-01-05" };

const LIST: ManifestShipment[] = [
  ship({ id: "b", created_at: "2027-01-05T18:30:00Z", package_count: 2, total_weight_kg: 3.25, declared_value: 25000, order_ref: "W-77" }),
  ship({ id: "a", created_at: "2027-01-05T03:00:00Z", service_type: "branch", pickup_point: { id: "AND-12", name: "Andreani Centro" } }),
  // Fuera: otro día en hora de Argentina (02:59Z = 23:59 del 4/1).
  ship({ id: "prev", created_at: "2027-01-05T02:59:59Z" }),
  // Fuera: 03:00Z del 6/1 = 00:00 del 6/1.
  ship({ id: "next", created_at: "2027-01-06T03:00:00Z" }),
  ship({ id: "oca", provider_key: "oca" }),
  ship({ id: "nolog", provider_key: null }),
  ship({ id: "store2", store_id: OTHER_STORE }),
  ship({ id: "draft", status: "draft" }),
  ship({ id: "quoted", status: "quoted" }),
  ship({ id: "cancel", status: "cancelled" }),
  ship({ id: "err", status: "error" }),
  ship({ id: "gone", deleted_at: "2027-01-05T20:00:00Z" }),
  ship({ id: "pick", status: "picked_up", created_at: "2027-01-06T02:59:00Z", package_count: null, total_weight_kg: null, declared_value: null, tracking_number: null }),
];

describe("buildManifest", () => {
  it("lista sólo los envíos del día, la logística y la sucursal elegidos", () => {
    const m = buildManifest(LIST, F);
    expect(m.rows.map((r) => r.id)).toEqual(["a", "b", "pick"]);
    expect(m.rows.map((r) => r.n)).toEqual([1, 2, 3]);
    expect(m.totals).toEqual({ shipments: 3, packages: 4, weightKg: 4.75, declared: 35000 });
  });

  it("arma destino, servicio y valores por defecto", () => {
    const [a, b, pick] = buildManifest(LIST, F).rows;
    expect(a).toMatchObject({ destination: "Andreani Centro", service: "A sucursal", packages: 1 });
    expect(b).toMatchObject({ destination: "San Martín 100, 2000 Rosario, Santa Fe", service: "A domicilio", orderRef: "W-77", packages: 2 });
    expect(pick).toMatchObject({ tracking: "Sin número", packages: 1, weightKg: 0, declared: 0 });
  });

  it("otra logística u otra sucursal da otro manifiesto", () => {
    expect(buildManifest(LIST, { ...F, provider: "oca" }).rows.map((r) => r.id)).toEqual(["oca"]);
    expect(buildManifest(LIST, { ...F, storeId: OTHER_STORE }).rows.map((r) => r.id)).toEqual(["store2"]);
    expect(buildManifest(LIST, { ...F, date: "2027-01-04" }).rows.map((r) => r.id)).toEqual(["prev"]);
  });
});

describe("fechas y hojas", () => {
  it("día en hora de Argentina", () => {
    expect(manifestDayRange("2027-01-31")).toEqual({ from: "2027-01-31T00:00:00-03:00", to: "2027-02-01T00:00:00-03:00" });
    expect(() => manifestDayRange("2027-02-30")).toThrow("invalid_date");
    expect(isManifestDate("2027-13-01")).toBe(false);
    expect(todayAr(new Date("2027-01-06T02:00:00Z"))).toBe("2027-01-05");
  });

  it("parte en hojas y nombra el archivo", () => {
    expect(manifestPages(0)).toEqual([[0, 0]]);
    expect(manifestPages(MANIFEST_ROWS_PER_PAGE + 1)).toEqual([
      [0, MANIFEST_ROWS_PER_PAGE],
      [MANIFEST_ROWS_PER_PAGE, MANIFEST_ROWS_PER_PAGE + 1],
    ]);
    expect(manifestFileName("Correo Argentino", "Sucursal Centro", "2027-01-05")).toBe("manifiesto-correo-argentino-sucursal-centro-2027-01-05.pdf");
  });
});

function pdfText(html: string): string[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return Array.from(doc.querySelectorAll<HTMLElement>("[data-invoice-page]")).map((page) => {
    // Cada bloque (celda, renglón, caja) es una línea, como se lee en el PDF.
    page.querySelectorAll("div, td, th, p, tr, section, header, footer, span").forEach((el) => el.before("\n"));
    return (page.textContent ?? "")
      .split("\n")
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n");
  });
}

describe("ManifestDocument (texto del PDF)", () => {
  const render = (list: ManifestShipment[]) =>
    pdfText(
      renderToStaticMarkup(
        <ManifestDocument
          manifest={buildManifest(list, F)}
          business="Kiosco Ninja"
          providerName="Andreani"
          storeName="Centro"
          generatedAt="05/01/2027 18:00"
        />,
      ),
    );

  it("snapshot: envíos del día, bultos, totales y firma", () => {
    const pages = render(LIST);
    expect(pages).toHaveLength(1);
    const text = pages[0]!;
    expect(text).not.toMatch(/TRK-(prev|next|oca|store2|draft|cancel|err|gone)/);
    expect(text).toMatchInlineSnapshot(`
      "Manifiesto de retiro
      Kiosco Ninja
      Logística: Andreani
      Sucursal: Centro
      Fecha: 05/01/2027
      #
      Seguimiento
      Destinatario
      Destino
      Bultos
      Peso
      Valor decl.
      1
      TRK-a
      Cliente a
      Andreani Centro
      A sucursal
      1
      1,5 kg
      $ 10.000,00
      2
      TRK-b
      Pedido W-77
      Cliente b
      San Martín 100, 2000 Rosario, Santa Fe
      A domicilio
      2
      3,25 kg
      $ 25.000,00
      3
      Sin número
      Cliente pick
      San Martín 100, 2000 Rosario, Santa Fe
      A domicilio
      1
      0 kg
      $ 0,00
      Envíos: 3
      Bultos: 4
      Peso total: 4,75 kg
      Valor declarado: $ 35.000,00
      Firma de quien retira
      Aclaración y DNI
      Hora de retiro
      Emitido 05/01/2027 18:00"
    `);
  });

  it("muchos envíos: varias hojas y la firma sólo en la última", () => {
    const many = Array.from({ length: MANIFEST_ROWS_PER_PAGE + 3 }, (_, i) => ship({ id: `m${String(i).padStart(2, "0")}` }));
    const pages = render(many);
    expect(pages).toHaveLength(2);
    expect(pages[0]).not.toContain("Firma de quien retira");
    expect(pages[1]).toContain("Firma de quien retira");
    expect(pages[1]).toContain("Hoja 2 de 2");
  });

  it("sin envíos muestra el aviso", () => {
    expect(render([])[0]).toContain("No hay envíos para retirar en este día.");
  });
});
