// Respuestas de la API MiCorreo tomadas TEXTUALES de los ejemplos del manual
// público "Correo Argentino: API MiCorreo" (8/8/2022, LOG-01 · ADR-310):
// https://www.correoargentino.com.ar/MiCorreo/public/img/pag/apiMiCorreo.pdf
// NO son respuestas capturadas de la API real (no hay credenciales): se
// validan en LOG-H01. Los tests nunca llaman a Correo Argentino.

/** POST /token → 200 (JWT del manual; exp 1651018580). */
export const TOKEN_OK = {
  token:
    "eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJtYm9mIiwiYXVkIjoiQ29ycmVvIEFyZ2VudGlubyIsIm1lbWJlciBvZiI6Ik1pZGRsZXdhcmUiLCJpc3MiOiJDT1JBU0EiLCJleHAiOjE2NTEwMTg1ODAsImlhdCI6MTY1MTAwOTU4MCwianRpIjoiMDAxIn0.XTekibPPBVKU-iX1kAKKUZB6NwyGGFsXzVrCB-Cmy8Q",
  expires: "2022-04-26 21:16:20",
};

export const TOKEN_EXP_SECONDS = 1651018580;

/** POST /token → 401. */
export const UNAUTHORIZED = { code: "401", message: "Unauthorized" };

/** POST /users/validate → 200. */
export const USER_VALID = { customerId: "0090000025", createdAt: "2021-03-10" };

/** POST /users/validate → 404. */
export const USER_INVALID = { code: "404", message: "Usuario no valido o inexistente" };

/** POST /rates sin deliveredType → 200 (las dos cotizaciones). */
export const RATES_BOTH = {
  customerId: "0000550997",
  validTo: "2022-06-07T10:31:27.881-03:00",
  rates: [
    { deliveredType: "D", productType: "CP", productName: "Paq.ar Clásico", price: 498.06 },
    { deliveredType: "S", productType: "CP", productName: "Paq.ar Clásico", price: 398.06 },
  ],
};

/** POST /rates → 402 (cliente no identificado). */
export const RATES_BAD_CUSTOMER = { code: "402", message: "Cliente FAP no identificado 0000000000" };

/** POST /shipping/import → 200. */
export const IMPORT_OK = { createdAt: "2022-06-07T16:15:04.996-03:00" };

/** POST /shipping/import → 402, mensajes de la lista "Error messages" del manual. */
export const IMPORT_DUPLICATE = { code: "402", message: "La orden ya fue importada con anterioridad." };
export const IMPORT_BAD_BRANCH = { code: "402", message: "Verifique la sucursal de destino" };

/** GET /agencies → 200 (sucursal del manual + una inactiva y una sin retiro). */
export const AGENCIES = [
  {
    code: "B0107",
    name: "Monte Grande",
    manager: "Denardo, Matías Gabriel",
    email: "sopoficina@correoargentino.com.ar",
    phone: "(03401) 448396",
    services: { packageReception: true, pickupAvailability: true },
    location: {
      address: {
        streetName: "Vicente Lopez",
        streetNumber: "448",
        floor: null,
        apartment: null,
        locality: "Monte Grande",
        city: "Esteban Echeverria",
        province: "Buenos Aires",
        provinceCode: "B",
        postalCode: "B1842ZAB",
      },
      latitude: "-34.81939997",
      longitude: "-58.46747615",
    },
    hours: {
      sunday: null,
      monday: { start: "0930", end: "1800" },
      tuesday: { start: "1000", end: "1800" },
      wednesday: { start: "1000", end: "1800" },
      thursday: { start: "1000", end: "1800" },
      friday: { start: "1000", end: "1800" },
      saturday: null,
      holidays: null,
    },
    status: "ACTIVE",
  },
  {
    code: "B0999",
    name: "Cerrada",
    services: { packageReception: true, pickupAvailability: true },
    location: { address: { streetName: "X", streetNumber: "1", postalCode: "1842" } },
    status: "INACTIVE",
  },
  {
    code: "B0500",
    name: "Sólo recepción",
    services: { packageReception: true, pickupAvailability: false },
    location: { address: { streetName: "Y", streetNumber: "2", postalCode: "1842" } },
    status: "ACTIVE",
  },
  {
    code: "B0200",
    name: "Lomas de Zamora",
    services: { packageReception: true, pickupAvailability: true },
    location: { address: { streetName: "Laprida", streetNumber: "100", locality: "Lomas de Zamora", postalCode: "B1832AAA" } },
    status: "ACTIVE",
  },
];
