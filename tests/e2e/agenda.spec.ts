import type { Locator, Page } from "@playwright/test";
import { test, expect, requireSession, settle } from "./support/fixtures";
import { ACCESS_TOKEN, AUTH_STATE_PATH, BASE_URL, RUN_PREFIX } from "./support/env";
import {
  closeDialogs,
  closeTicket,
  createSimpleProduct,
  dialog,
  ensureShiftOpen,
  gotoClean,
  openCheckout,
  voidSale,
} from "./support/app";

// PRD-24 (ADR-082 / ADR-088): la agenda de punta a punta contra las RPC reales
// (sin mocks):
//   1. "Cargar datos de ejemplo" (agenda_demo_seed): profesionales, clientes,
//      turnos de hoy, el recurso "Sillón 1 (ejemplo)" y una entrada de espera.
//   2. Un turno en el recurso y la doble reserva: la agenda la avisa y la
//      frena, y el servidor la rechaza con resource_busy (trigger del recurso).
//   3. La entrada de la lista de espera pasa a turno (agenda_waitlist_schedule):
//      en el horario ocupado el servidor responde resource_busy; en uno libre
//      queda agendada y enlazada.
//   4. La seña del turno (appointment_deposit_register) entra a la caja y el
//      POS la descuenta sola al cobrar el turno (create_sale con pago 'sena').
//   5. Limpieza: la venta se anula (la seña vuelve a `held`), la seña se
//      devuelve, los turnos propios se cancelan y agenda_demo_clear quita los
//      datos de ejemplo.
//
// Determinismo: los turnos propios van a un día fijo a dos días de hoy (reloj
// del navegador, que en CI es el mismo que el del Postgres local, en la zona
// de Buenos Aires de playwright.config), lejos de los turnos de ejemplo de hoy,
// en un recurso recién creado por el seed: nada de otra corrida lo ocupa. El
// servidor no compara los turnos con now(), así que no hay que mover relojes.
// Escribe datos: sólo contra un stack local (CI e2e-full o `pnpm e2e:local`).
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(BASE_URL);
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const LOCAL_API = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(SUPABASE_URL);
const ENABLED = LOCAL && LOCAL_API && Boolean(ANON_KEY);

const SERVICE = `${RUN_PREFIX} Corte agenda`;
const PRICE = 10000;
const DEPOSIT = 3000;
const DEMO_PROF = "Sofía (ejemplo)";
const DEMO_PROF_2 = "Martín (ejemplo)";
const DEMO_RESOURCE = "Sillón 1 (ejemplo)";
const DEMO_WAIT = "Paula Díaz (ejemplo)";
const VOID_REASON = `${RUN_PREFIX} limpieza agenda`;
const SALE_RPC = /\/rest\/v1\/rpc\/(create_sale|pos_sale_create_\w+)$/;
const DAY_OFFSET = 2;

/** PostgREST del stack local con la sesión del owner QA (RLS del tenant QA). */
async function restRaw(path: string, init: { method?: string; body?: unknown } = {}) {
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
  return { ok: res.ok, status: res.status, text: await res.text() };
}

async function rest<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const r = await restRaw(path, init);
  // El cuerpo del error de PostgREST (código y mensaje) no trae secretos.
  if (!r.ok) throw new Error(`REST ${init.method ?? "GET"} ${path}: ${r.status} ${r.text.slice(0, 300)}`);
  return (r.text ? JSON.parse(r.text) : null) as T;
}

type ApptRow = {
  id: string;
  status: string;
  starts_at: string;
  duration_min: number;
  resource_id: string | null;
  sale_id: string | null;
  service_price: number | string;
};
const APPT_COLS = "id,status,starts_at,duration_min,resource_id,sale_id,service_price";

/** "YYYY-MM-DD" a `offset` días de hoy, con el reloj y la zona del navegador. */
async function dayFromToday(page: Page, offset: number): Promise<string> {
  return page.evaluate((o) => {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() + o);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }, offset);
}

/** Instante ISO de una hora local del navegador (Buenos Aires) en `day`. */
async function instant(page: Page, day: string, time: string): Promise<string> {
  return page.evaluate(([d, t]) => new Date(`${d}T${t}`).toISOString(), [day, time] as const);
}

/** Abre /agenda y avanza con "Siguiente" hasta `day` (vista Día). */
async function gotoAgendaDay(page: Page, day: string) {
  await gotoClean(page, "/agenda");
  const diff = await page.evaluate((d) => {
    const t = new Date(`${d}T12:00`);
    const n = new Date();
    n.setHours(12, 0, 0, 0);
    return Math.round((t.getTime() - n.getTime()) / 86_400_000);
  }, day);
  for (let i = 0; i < diff; i++) await page.getByRole("button", { name: "Siguiente", exact: true }).click();
}

/** El <select> que sigue a su <label> (los selects de la agenda no usan htmlFor). */
function selectAfter(scope: Locator, label: string): Locator {
  return scope
    .locator("label")
    .filter({ hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::select[1]");
}

function toast(page: Page, text: string | RegExp): Locator {
  return page.getByText(text).first();
}

const sameInstant = (a: string, b: string) => new Date(a).getTime() === new Date(b).getTime();

test.describe("Agenda: recursos, lista de espera y seña del turno (PRD-24)", () => {
  test.skip(!ENABLED, "Agenda: sólo contra un stack local (escribe turnos, señas y ventas)");
  requireSession();
  test.describe.configure({ mode: "serial" });

  let productId = "";
  let resourceId = "";
  let day = "";
  let apptId = "";
  let waitApptId = "";
  let depositId = "";
  const extraAppts: string[] = [];

  test.beforeAll(async ({ browser }, testInfo) => {
    testInfo.setTimeout(180_000);
    // Datos de ejemplo de una corrida anterior que se cortó: se quitan para
    // que el seed corra de cero (agenda_demo_seed no siembra dos veces).
    await rest("rpc/agenda_demo_clear", { method: "POST", body: {} });
    const page = await browser.newPage({ storageState: AUTH_STATE_PATH });
    await createSimpleProduct(page, SERVICE, PRICE);
    await page.close();
    const rows = await rest<{ id: string }[]>(
      `products?select=id&name=eq.${encodeURIComponent(SERVICE)}&deleted_at=is.null`,
    );
    expect(rows, `producto ${SERVICE}`).toHaveLength(1);
    productId = rows[0]!.id;
  });

  test.afterAll(async () => {
    // Todo tolerante: la limpieza no tapa el fallo real de un test.
    if (depositId) {
      await rest("rpc/appointment_deposit_refund", {
        method: "POST",
        body: { p_deposit_id: depositId, p_reason: VOID_REASON },
      }).catch(() => undefined);
    }
    const mine = [apptId, waitApptId, ...extraAppts].filter(Boolean);
    if (mine.length) {
      await rest(`appointments?id=in.(${mine.join(",")})&status=neq.cancelado`, {
        method: "PATCH",
        body: { status: "cancelado", cancel_reason: VOID_REASON },
      }).catch(() => undefined);
    }
    await rest("rpc/agenda_demo_clear", { method: "POST", body: {} }).catch(() => undefined);
    if (productId) {
      await rest(`products?id=eq.${productId}`, {
        method: "PATCH",
        body: { deleted_at: new Date().toISOString() },
      }).catch(() => undefined);
    }
  });

  test("carga los datos de ejemplo de la agenda", async ({ page }) => {
    await gotoClean(page, "/agenda");
    // Sin profesionales, el aviso ofrece los datos de ejemplo (dueño).
    const seedBtn = page.getByRole("button", { name: "Cargar datos de ejemplo" });
    await expect(seedBtn).toBeVisible({ timeout: 20_000 });
    const rpc = page.waitForResponse(
      (r) => r.request().method() === "POST" && /\/rest\/v1\/rpc\/agenda_demo_seed$/.test(new URL(r.url()).pathname),
    );
    await seedBtn.click();
    const res = await rpc;
    expect(res.ok(), "agenda_demo_seed respondió ok").toBe(true);
    const body = (await res.json()) as { seeded: boolean; resource: boolean; waitlist: boolean; appointments: number };
    expect(body).toMatchObject({ seeded: true, resource: true, waitlist: true, appointments: 4 });
    await expect(toast(page, "Datos de ejemplo cargados")).toBeVisible();

    // La agenda de hoy ya muestra a los profesionales y el aviso de ejemplo.
    await expect(page.getByText(DEMO_PROF).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Quitar datos de ejemplo" })).toBeVisible();

    // Lo que quedó registrado para quitarlo después.
    const demo = await rest<{ entity: string }[]>("agenda_demo_rows?select=entity");
    const count = (e: string) => demo.filter((d) => d.entity === e).length;
    expect({
      professionals: count("professionals"),
      customers: count("customers"),
      appointments: count("appointments"),
      agenda_resources: count("agenda_resources"),
      agenda_waitlist: count("agenda_waitlist"),
    }).toEqual({ professionals: 2, customers: 2, appointments: 4, agenda_resources: 1, agenda_waitlist: 1 });

    const res2 = await rest<{ id: string }[]>(
      `agenda_resources?select=id&name=eq.${encodeURIComponent(DEMO_RESOURCE)}&deleted_at=is.null`,
    );
    expect(res2).toHaveLength(1);
    resourceId = res2[0]!.id;
  });

  test("agenda un turno en el recurso y rechaza la doble reserva", async ({ page }) => {
    test.skip(!resourceId, "Depende de los datos de ejemplo");
    await gotoClean(page, "/agenda");
    day = await dayFromToday(page, DAY_OFFSET);
    const at11 = await instant(page, day, "11:00");

    // Alta por el form: Sofía, Sillón 1, el servicio del catálogo, 11:00.
    await page.getByRole("button", { name: "Nuevo turno" }).click();
    const modal = dialog(page, "Nuevo turno");
    await expect(modal).toBeVisible();
    await selectAfter(modal, "Profesional").selectOption({ label: DEMO_PROF });
    await selectAfter(modal, "Recurso").selectOption({ label: DEMO_RESOURCE });
    await selectAfter(modal, "Servicio").selectOption(productId);
    await expect(modal.getByLabel("Precio")).toHaveValue(String(PRICE));
    await modal.getByLabel("Fecha y hora").fill(`${day}T11:00`);
    await modal.getByRole("button", { name: "Agendar" }).click();
    await expect(toast(page, "Turno agendado")).toBeVisible();
    await expect(modal).toHaveCount(0);

    const rows = await rest<ApptRow[]>(
      `appointments?select=${APPT_COLS}&service_name=eq.${encodeURIComponent(SERVICE)}&resource_id=eq.${resourceId}`,
    );
    expect(rows).toHaveLength(1);
    apptId = rows[0]!.id;
    expect(rows[0]!.resource_id).toBe(resourceId);
    expect(sameInstant(rows[0]!.starts_at, at11)).toBe(true);
    expect(rows[0]!.status).toBe("reservado");
    expect(Number(rows[0]!.service_price)).toBe(PRICE);

    // Doble reserva por el form: otro profesional, mismo recurso, 11:15. La
    // agenda avisa el choque y no deja guardar.
    await page.getByRole("button", { name: "Nuevo turno" }).click();
    await expect(modal).toBeVisible();
    await selectAfter(modal, "Profesional").selectOption({ label: DEMO_PROF_2 });
    await selectAfter(modal, "Recurso").selectOption({ label: DEMO_RESOURCE });
    await modal.getByLabel("Detalle del servicio").fill(`${RUN_PREFIX} Doble reserva`);
    await modal.getByLabel("Fecha y hora").fill(`${day}T11:15`);
    await expect(modal.getByText("El recurso ya tiene un turno a las 11:00")).toBeVisible();
    await modal.getByRole("button", { name: "Agendar" }).click();
    await expect(toast(page, /Ese recurso ya está ocupado en ese horario/)).toBeVisible();
    await expect(modal).toBeVisible();
    await modal.getByRole("button", { name: "Cancelar", exact: true }).click();

    // El servidor es la barrera real: el alta directa por PostgREST (sin el
    // aviso de la UI) la frena el trigger del recurso con resource_busy.
    const direct = await restRaw("appointments", {
      method: "POST",
      body: {
        service_name: `${RUN_PREFIX} Doble reserva`,
        service_price: 0,
        starts_at: await instant(page, day, "11:15"),
        duration_min: 30,
        status: "reservado",
        resource_id: resourceId,
      },
    });
    if (direct.ok) {
      const created = JSON.parse(direct.text) as { id: string }[];
      extraAppts.push(...created.map((c) => c.id));
    }
    expect(direct.ok, "la doble reserva no se grabó").toBe(false);
    expect(direct.text).toContain("resource_busy");
    const dup = await rest<unknown[]>(
      `appointments?select=id&service_name=eq.${encodeURIComponent(`${RUN_PREFIX} Doble reserva`)}`,
    );
    expect(dup).toHaveLength(0);
  });

  test("pasa la entrada de la lista de espera a un turno", async ({ page, allowConsole }) => {
    test.skip(!apptId, "Depende del turno en el recurso");
    // El rechazo provocado (resource_busy) es un 400 de la RPC en la consola.
    allowConsole(/status of 400.*\/rpc\/agenda_waitlist_schedule/);
    await gotoClean(page, "/agenda");
    await page.getByRole("button", { name: /^Espera/ }).click();
    const entry = page.getByRole("listitem").filter({ hasText: DEMO_WAIT });
    await expect(entry).toBeVisible();
    await entry.getByRole("button", { name: "Agendar" }).click();

    const modal = dialog(page, "Pasar a turno");
    await expect(modal).toBeVisible();
    await selectAfter(modal, "Recurso").selectOption({ label: DEMO_RESOURCE });

    // En el horario del turno del recurso: lo rechaza la RPC (resource_busy).
    await modal.getByLabel("Fecha y hora").fill(`${day}T11:15`);
    const busy = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" && /\/rest\/v1\/rpc\/agenda_waitlist_schedule$/.test(new URL(r.url()).pathname),
    );
    await modal.getByRole("button", { name: "Agendar" }).click();
    const busyRes = await busy;
    expect(busyRes.ok()).toBe(false);
    expect(await busyRes.text()).toContain("resource_busy");
    await expect(toast(page, "Ese recurso ya está ocupado en ese horario.")).toBeVisible();
    await expect(modal).toBeVisible();

    // En un horario libre del mismo recurso: queda agendada.
    await modal.getByLabel("Fecha y hora").fill(`${day}T12:00`);
    await modal.getByRole("button", { name: "Agendar" }).click();
    await expect(toast(page, "Turno agendado desde la lista de espera")).toBeVisible();
    await expect(modal).toHaveCount(0);
    await expect(page.getByRole("listitem").filter({ hasText: DEMO_WAIT })).toHaveCount(0);

    const [w] = await rest<{ status: string; appointment_id: string | null }[]>(
      `agenda_waitlist?select=status,appointment_id&customer_name=eq.${encodeURIComponent(DEMO_WAIT)}`,
    );
    expect(w?.status).toBe("agendado");
    expect(w?.appointment_id).toBeTruthy();
    waitApptId = w!.appointment_id!;
    const [a] = await rest<ApptRow[]>(`appointments?select=${APPT_COLS}&id=eq.${waitApptId}`);
    expect(a?.resource_id).toBe(resourceId);
    expect(a?.status).toBe("reservado");
    expect(sameInstant(a!.starts_at, await instant(page, day, "12:00"))).toBe(true);
  });

  test("cobra la seña y el turno con la seña descontada", async ({ page }) => {
    test.skip(!apptId, "Depende del turno en el recurso");
    // La seña entra a la caja de quien la cobra: caja abierta.
    await gotoClean(page, "/pos");
    await ensureShiftOpen(page);

    await gotoAgendaDay(page, day);
    const block = page.locator(`button[title*="${SERVICE}"]`);
    await expect(block).toBeVisible();
    await block.click();
    const detail = page.getByRole("dialog", { name: "Turno", exact: true });
    await expect(detail).toBeVisible();
    await expect(detail).toContainText("Reservado");

    // Seña de $3.000 en efectivo.
    await detail.getByRole("button", { name: "Cobrar seña" }).click();
    await detail.getByLabel("Monto").fill(String(DEPOSIT));
    const reg = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        /\/rest\/v1\/rpc\/appointment_deposit_register$/.test(new URL(r.url()).pathname),
    );
    await detail.getByRole("button", { name: "Cobrar seña" }).click();
    expect((await reg).ok(), "la seña se grabó").toBe(true);
    await expect(toast(page, /Seña de \$\s?3\.000(,00)? cobrada/)).toBeVisible();
    await expect(detail.getByText(/Disponible \$\s?3\.000/)).toBeVisible();

    const deps = await rest<{ id: string; status: string; amount: number | string }[]>(
      `appointment_deposits?select=id,status,amount&appointment_id=eq.${apptId}`,
    );
    expect(deps.map((d) => ({ status: d.status, amount: Number(d.amount) }))).toEqual([
      { status: "held", amount: DEPOSIT },
    ]);
    depositId = deps[0]!.id;

    // Llega la clienta: se inicia el turno y, en el mismo detalle, se cobra.
    await detail.getByRole("button", { name: "Iniciar" }).click();
    await expect(toast(page, "Turno: En curso")).toBeVisible();
    await expect(detail).toContainText("En curso");
    await detail.getByRole("button", { name: "Cobrar este turno" }).click();

    await page.waitForURL(/\/pos\?appointment=/);
    await ensureShiftOpen(page);
    await expect(page.getByText(`Cobrando turno: ${SERVICE}`)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Seña cobrada: \$\s?3\.000/)).toBeVisible();

    const sheet = await openCheckout(page);
    await expect(sheet.getByText("Seña del turno").first()).toBeVisible();
    await sheet.getByRole("button", { name: /^Efectivo/ }).first().click();
    const saleRes = page.waitForResponse(
      (r) => r.request().method() === "POST" && SALE_RPC.test(new URL(r.url()).pathname),
      { timeout: 30_000 },
    );
    // Queda por cobrar el saldo: $7.000 en efectivo.
    const pay = sheet.getByRole("button", { name: /^(Confirmar venta|Cobrar) \$/ }).first();
    await expect(pay).toHaveText(/\$\s?7\.000/);
    await pay.click();
    const res = await saleRes;
    const text = await res.text();
    expect(res.ok(), `create_sale respondió ${res.status()}: ${text.slice(0, 300)}`).toBe(true);
    const saleId = (JSON.parse(text) as { sale_id?: string }).sale_id!;
    expect(saleId).toBeTruthy();
    const n = await closeTicket(page);
    await settle(page);

    // La venta: total del servicio, pagada con la seña + el saldo en efectivo.
    const [sale] = await rest<{ total: number | string; status: string }[]>(
      `sales?select=total,status&id=eq.${saleId}`,
    );
    expect(Number(sale?.total)).toBe(PRICE);
    const pays = await rest<{ method: string; amount: number | string }[]>(
      `payments?select=method,amount&sale_id=eq.${saleId}`,
    );
    const paid = pays.map((p) => ({ method: p.method, amount: Number(p.amount) }));
    expect(paid).toEqual(
      expect.arrayContaining([
        { method: "sena", amount: DEPOSIT },
        { method: "cash", amount: PRICE - DEPOSIT },
      ]),
    );
    expect(paid).toHaveLength(2);

    // La seña quedó aplicada a esa venta y el turno, cobrado y realizado.
    const [dep] = await rest<{ status: string; applied_amount: number | string; sale_id: string | null }[]>(
      `appointment_deposits?select=status,applied_amount,sale_id&id=eq.${depositId}`,
    );
    expect({ ...dep, applied_amount: Number(dep?.applied_amount) }).toEqual({
      status: "applied",
      applied_amount: DEPOSIT,
      sale_id: saleId,
    });
    await expect
      .poll(async () => (await rest<ApptRow[]>(`appointments?select=${APPT_COLS}&id=eq.${apptId}`))[0], {
        timeout: 15_000,
      })
      .toMatchObject({ sale_id: saleId, status: "realizado" });

    // Limpieza: la anulación devuelve la seña a `held` y desenlaza el turno
    // (trigger sales_void_deposits); el afterAll la devuelve.
    await closeDialogs(page);
    await voidSale(page, n, VOID_REASON);
    await expect
      .poll(
        async () =>
          (await rest<{ status: string; sale_id: string | null }[]>(
            `appointment_deposits?select=status,sale_id&id=eq.${depositId}`,
          ))[0],
        { timeout: 15_000 },
      )
      .toEqual({ status: "held", sale_id: null });
  });
});
