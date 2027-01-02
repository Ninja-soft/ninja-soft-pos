import type { Page, Request, Response } from "@playwright/test";
import { test, expect, requireSession } from "./support/fixtures";
import {
  ACCESS_TOKEN,
  AUTH_STATE_PATH,
  BASE_URL,
  RUN_PREFIX,
} from "./support/env";
import {
  addToCart,
  clearCart,
  closeTicket,
  createSimpleProduct,
  dialog,
  ensureShiftOpen,
  gotoClean,
  openCheckout,
  voidSale,
} from "./support/app";

// PRD-23 (motor ADR-074): las tres promos más comunes del mostrador, de punta a
// punta en el POS contra el create_sale real (sin mocks):
//   · combo café + medialuna a precio fijo ($1.000 + $500 → $1.200);
//   · 2x1 en un producto ($800 c/u → 2 por $800);
//   · -10% pagando en efectivo ($2.000 → $1.800).
// En cada caso: la línea de la promo en el carrito (o en el cobro, si depende
// del medio), el `ticket_label` en el ticket, que create_sale acepte el monto
// del POS (nunca `promo_mismatch`) y lo que quedó en sale_promotions.
//
// Determinismo: las promos no tienen vigencia, días ni franja horaria (todo
// null), así que no dependen del reloj del navegador ni del servidor; cada una
// tiene su propio producto (alcance por producto o combo) para que no se pisen
// entre sí ni con otros specs. Cada venta se anula y todo se da de baja al
// final. Escribe datos: sólo contra un stack local (CI e2e-full o
// `pnpm e2e:local`), nunca contra producción.
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const LOCAL_API = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(
  SUPABASE_URL,
);
const ENABLED = LOCAL && LOCAL_API && Boolean(ANON_KEY);

const P = {
  cafe: { name: `${RUN_PREFIX} Promo cafe`, price: 1000 },
  medialuna: { name: `${RUN_PREFIX} Promo medialuna`, price: 500 },
  alfajor: { name: `${RUN_PREFIX} Promo alfajor`, price: 800 },
  gaseosa: { name: `${RUN_PREFIX} Promo gaseosa`, price: 2000 },
} as const;

// Textos del ticket (≤ 40 caracteres, CHECK de promotions).
const LABEL = {
  combo: "Combo cafe + medialuna",
  nxm: "2x1 alfajores",
  cash: "10% off en efectivo",
} as const;

const VOID_REASON = `${RUN_PREFIX} limpieza promos`;
const SALE_RPC = /\/rest\/v1\/rpc\/(create_sale|pos_sale_create_\w+)$/;

/** PostgREST del stack local con la sesión del owner QA (RLS del tenant QA). */
async function rest<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: init.method ?? "GET",
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  // El cuerpo del error de PostgREST (código y mensaje) no trae secretos.
  if (!res.ok)
    throw new Error(
      `REST ${init.method ?? "GET"} ${path}: ${res.status} ${text.slice(0, 300)}`,
    );
  return (text ? JSON.parse(text) : null) as T;
}

/** Promo sin condiciones de fecha, día ni horario (no depende del reloj). */
function promoRow(p: Record<string, unknown>) {
  return {
    is_active: true,
    priority: 0,
    valid_from: null,
    valid_to: null,
    days_of_week: null,
    time_from: null,
    time_to: null,
    min_amount: 0,
    stackable: false,
    ...p,
  };
}

/**
 * Registra el descuento de promo que manda el POS en cada llamada de venta.
 * Un segundo envío delataría un reintento tras un promo_mismatch.
 */
function watchSales(page: Page) {
  const sent: { promo: number | null }[] = [];
  page.on("request", (req: Request) => {
    if (req.method() !== "POST" || !SALE_RPC.test(new URL(req.url()).pathname))
      return;
    const body = (req.postDataJSON() ?? {}) as {
      p_promo_discount?: number;
      p_sale?: { p_promo_discount?: number };
    };
    const promo =
      body.p_promo_discount ?? body.p_sale?.p_promo_discount ?? null;
    sent.push({ promo: promo == null ? null : Number(promo) });
  });
  return sent;
}

/**
 * Cobra todo en efectivo (exacto). Falla si create_sale rechaza (en especial
 * con promo_mismatch) y devuelve el id de la venta que creó el servidor.
 */
async function payCash(
  page: Page,
  sheet: ReturnType<typeof dialog>,
): Promise<string> {
  const saleRes = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      SALE_RPC.test(new URL(r.url()).pathname),
    { timeout: 30_000 },
  );
  // "Confirmar venta $…" (dos columnas, efectivo exacto) o "Cobrar $…".
  await sheet
    .getByRole("button", { name: /^(Confirmar venta|Cobrar) \$/ })
    .first()
    .click();
  const res: Response = await saleRes;
  const text = await res.text();
  expect(text, "create_sale no rechazó por promo_mismatch").not.toContain(
    "promo_mismatch",
  );
  expect(
    res.ok(),
    `create_sale respondió ${res.status()}: ${text.slice(0, 300)}`,
  ).toBe(true);
  const data = JSON.parse(text) as { sale_id?: string };
  expect(data.sale_id, "create_sale devolvió la venta").toBeTruthy();
  return data.sale_id!;
}

/** Lo que quedó en la base: total de la venta y sus filas de sale_promotions. */
async function saleFacts(saleId: string) {
  const [sale] = await rest<{ total: number | string }[]>(
    `sales?select=total&id=eq.${saleId}`,
  );
  const promos = await rest<
    { label: string; kind: string; discount: number | string }[]
  >(`sale_promotions?select=label,kind,discount&sale_id=eq.${saleId}`);
  return {
    total: Number(sale?.total),
    promos: promos.map((r) => ({
      label: r.label,
      kind: r.kind,
      discount: Number(r.discount),
    })),
  };
}

/** El POS mandó el descuento una sola vez (sin reintento) y con el monto esperado. */
function expectSentOnce(
  sent: { promo: number | null }[],
  expectedPromo: number,
) {
  expect(sent).toEqual([{ promo: expectedPromo }]);
}

const money = (n: string) =>
  new RegExp(`\\$\\s?${n.replace(".", "\\.")}(?![\\d.])`);

test.describe("Promociones en el POS: combo, NxM y medio de pago (PRD-23)", () => {
  test.skip(
    !ENABLED,
    "Promos: sólo contra un stack local (escribe datos; nunca contra producción)",
  );
  requireSession();
  test.describe.configure({ mode: "serial" });

  const ids: Record<keyof typeof P, string> = {
    cafe: "",
    medialuna: "",
    alfajor: "",
    gaseosa: "",
  };

  test.beforeAll(async ({ browser }, testInfo) => {
    // Cuatro altas por el form de productos (en dev la primera compila la ruta).
    testInfo.setTimeout(240_000);
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH });
    for (const p of Object.values(P))
      await createSimpleProduct(page, p.name, p.price);
    await page.close();

    const like = encodeURIComponent(`${RUN_PREFIX} Promo *`);
    const rows = await rest<{ id: string; name: string }[]>(
      `products?select=id,name&name=like.${like}&deleted_at=is.null`,
    );
    for (const k of Object.keys(P) as (keyof typeof P)[]) {
      const row = rows.find((r) => r.name === P[k].name);
      expect(row, `producto ${P[k].name}`).toBeTruthy();
      ids[k] = row!.id;
    }

    await rest("promotions", {
      method: "POST",
      body: promoRow({
        name: `${RUN_PREFIX} Combo desayuno`,
        ticket_label: LABEL.combo,
        scope: "cart",
        action_type: "bundle",
        action_value: 1200,
        bundle_items: [
          { product_id: ids.cafe, qty: 1 },
          { product_id: ids.medialuna, qty: 1 },
        ],
      }),
    });
    await rest("promotions", {
      method: "POST",
      body: promoRow({
        name: `${RUN_PREFIX} 2x1 alfajor`,
        ticket_label: LABEL.nxm,
        scope: "product",
        scope_product_id: ids.alfajor,
        scope_ids: [ids.alfajor],
        action_type: "nxm",
        action_value: 0,
        buy_qty: 2,
        pay_qty: 1,
      }),
    });
    await rest("promotions", {
      method: "POST",
      body: promoRow({
        name: `${RUN_PREFIX} Efectivo 10`,
        ticket_label: LABEL.cash,
        scope: "product",
        scope_product_id: ids.gaseosa,
        scope_ids: [ids.gaseosa],
        action_type: "percent",
        action_value: 10,
        payment_method: "cash",
      }),
    });
  });

  test.afterAll(async () => {
    const now = new Date().toISOString();
    const like = encodeURIComponent(`${RUN_PREFIX}*`);
    await rest(`promotions?name=like.${like}`, {
      method: "PATCH",
      body: { deleted_at: now, is_active: false },
    }).catch(() => undefined);
    const mine = Object.values(ids).filter(Boolean);
    if (mine.length) {
      await rest(`products?id=in.(${mine.join(",")})`, {
        method: "PATCH",
        body: { deleted_at: now },
      }).catch(() => undefined);
    }
  });

  async function startCart(page: Page) {
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);
    await clearCart(page);
  }

  async function finish(page: Page, label: string) {
    const ticket = dialog(page, /^(Ticket|Venta\b)/);
    await expect(ticket).toBeVisible({ timeout: 30_000 });
    // El ticket lee sale_promotions: la línea con el ticket_label.
    await expect(ticket).toContainText(label, { timeout: 15_000 });
    const n = await closeTicket(page);
    await voidSale(page, n, VOID_REASON);
  }

  test("combo café + medialuna a precio fijo", async ({ page }) => {
    const w = watchSales(page);
    await startCart(page);
    await addToCart(page, P.cafe.name);
    // Con un solo componente el combo no corre.
    await expect(page.getByText(LABEL.combo)).toHaveCount(0);
    await addToCart(page, P.medialuna.name);
    await expect(page.getByText(LABEL.combo).first()).toBeVisible();

    const sheet = await openCheckout(page);
    await sheet
      .getByRole("button", { name: /^Efectivo/ })
      .first()
      .click();
    await expect(sheet).toContainText(money("1.200"));
    const saleId = await payCash(page, sheet);

    expectSentOnce(w, 300);
    const facts = await saleFacts(saleId);
    expect(facts.total).toBe(1200);
    expect(facts.promos).toEqual([
      { label: LABEL.combo, kind: "discount", discount: 300 },
    ]);
    await finish(page, LABEL.combo);
  });

  test("2x1: la segunda unidad sale gratis", async ({ page }) => {
    const w = watchSales(page);
    await startCart(page);
    await addToCart(page, P.alfajor.name);
    await expect(page.getByText(LABEL.nxm)).toHaveCount(0);
    await page
      .getByRole("button", { name: `Sumar ${P.alfajor.name}` })
      .first()
      .click();
    await expect(page.getByText(LABEL.nxm).first()).toBeVisible();

    const sheet = await openCheckout(page);
    await sheet
      .getByRole("button", { name: /^Efectivo/ })
      .first()
      .click();
    await expect(sheet).toContainText(money("800"));
    const saleId = await payCash(page, sheet);

    expectSentOnce(w, 800);
    const facts = await saleFacts(saleId);
    expect(facts.total).toBe(800);
    expect(facts.promos).toEqual([
      { label: LABEL.nxm, kind: "discount", discount: 800 },
    ]);
    await finish(page, LABEL.nxm);
  });

  test("-10% pagando en efectivo", async ({ page }) => {
    const w = watchSales(page);
    await startCart(page);
    await addToCart(page, P.gaseosa.name);
    // Depende del medio: el carrito (sin medio elegido) no la aplica.
    await expect(page.getByText(LABEL.cash)).toHaveCount(0);

    const sheet = await openCheckout(page);
    await sheet
      .getByRole("button", { name: /^Efectivo/ })
      .first()
      .click();
    // Con efectivo el total baja a $1.800.
    await expect(sheet).toContainText(money("1.800"));
    const saleId = await payCash(page, sheet);

    expectSentOnce(w, 200);
    const facts = await saleFacts(saleId);
    expect(facts.total).toBe(1800);
    expect(facts.promos).toEqual([
      { label: LABEL.cash, kind: "discount", discount: 200 },
    ]);
    await finish(page, LABEL.cash);
  });
});
