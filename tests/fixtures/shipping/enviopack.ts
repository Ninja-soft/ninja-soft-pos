// Respuestas de la API de Envíopack tomadas de los ejemplos de su
// documentación pública "API Docs" (LOG-03 · ADR-320):
// https://developers.enviopack.com.ar/ (consultada el 2027-01-01).
// Los ejemplos de la doc tienen algunos errores de sintaxis JSON (comas
// faltantes); acá van los mismos campos y valores como objetos válidos.
// NO son respuestas capturadas de la API real (no hay credenciales): se
// validan en LOG-H01. Los tests nunca llaman a Envíopack.

/** POST /auth → 200 ("access_token" y "refresh_token"; JWT con exp 1798768800 = 2027-01-01T02:00:00Z). */
export const AUTH_OK = {
  access_token:
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJleHAiOjE3OTg3Njg4MDAsInN1YiI6InRlc3QifQ.c2lnbmF0dXJhLWRlLXBydWViYQ",
  refresh_token: "rt-de-prueba",
};

export const AUTH_EXP_SECONDS = 1798768800;

/** GET /correos?filtrar_activos=1 → 200 (correos que aparecen en los ejemplos). */
export const CORREOS = [
  { id: "oca", nombre: "OCA" },
  { id: "urbano", nombre: "Urbano" },
  { id: "fastmail", nombre: "Fast Mail" },
  { id: "andreani", nombre: "Andreani" },
];

/** GET /cotizar/costo → 200 (ejemplo de "Obtener el costo que abona el vendedor"). */
export const COSTOS = [
  {
    correo: { id: "oca", nombre: "OCA" },
    despacho: "D",
    modalidad: "S",
    servicio: "N",
    peso_desde: "1.00",
    peso_hasta: "2.00",
    valor: "44.85",
    horas_entrega: 72,
    cumplimiento: 94,
    anomalos: 5,
  },
  {
    correo: { id: "oca", nombre: "OCA" },
    despacho: "S",
    modalidad: "S",
    servicio: "N",
    peso_desde: "1.00",
    peso_hasta: "2.00",
    valor: "44.85",
    horas_entrega: 72,
    cumplimiento: 94,
    anomalos: 5,
  },
  {
    correo: { id: "urbano", nombre: "Urbano" },
    despacho: "D",
    modalidad: "D",
    servicio: "N",
    peso_desde: "1.00",
    peso_hasta: "3.00",
    valor: "47.39",
    horas_entrega: 72,
    cumplimiento: 85,
    anomalos: 2,
  },
  {
    correo: { id: "fastmail", nombre: "Fast Mail" },
    despacho: "D",
    modalidad: "D",
    servicio: "N",
    peso_desde: "0.00",
    peso_hasta: "2.00",
    valor: "55.66",
    horas_entrega: 72,
    cumplimiento: 97,
    anomalos: 20,
  },
];

/** Sucursales de Andreani (objeto `sucursal` del ejemplo de /cotizar/precio/a-sucursal). */
export const SUCURSALES = [
  {
    calle: "Talcahuano",
    codigo: "TRI",
    codigo_postal: "1013",
    correo: { id: "andreani", nombre: "Andreani" },
    horario: "De Lunes a Viernes de 08:30 a 17:30",
    id: 139,
    latitud: "-34.603083",
    longitud: "-58.385185",
    nombre: "Tribunales",
    numero: "470",
    telefono: "0810-122-1111",
    localidad: { id: 137, nombre: "Centro" },
  },
  {
    calle: "Av. Corrientes",
    codigo: "MIC",
    codigo_postal: "1043",
    correo: { id: "andreani", nombre: "Andreani" },
    horario: "Lunes a Viernes de 9:00 a 18:00 hs. | Sbado de 9:00 a 13:00 hs",
    id: 598,
    latitud: "-34.602921",
    longitud: "-58.373278",
    nombre: "Microcentro",
    numero: "455",
    telefono: "0810-122-1111",
    localidad: { id: 137, nombre: "Centro" },
  },
];

/** POST /pedidos → 200 (ejemplo de "Crear un pedido"). */
export const PEDIDO_OK = {
  id_provincia: "C",
  id: 352,
  plataforma: { id: "web", nombre: "Web" },
  id_externo: "00001",
  nombre: "Juan",
  apellido: "Perez",
  email: "juanperez@gmail.com",
  telefono: "011 4965-1453",
  celular: "011 15 5848 1533",
  localidad: "CABA",
  monto: 1234.5,
  fecha_alta: "2016-04-26 13:52:00",
  pagado: true,
  ultimo_envio: null,
};

/** POST /pedidos/obtener-ids → 200 (ejemplo de la sección Pedidos). */
export const OBTENER_IDS = {
  id_pedido: 123456,
  id_ultimo_envio: 78910,
  envios_asociados: [
    { id: 987565, fecha_aceptacion: "2024-01-16 11:54:15", estado: "P", bultos: 2 },
    { id: 78910, fecha_aceptacion: null, estado: "C", bultos: 2 },
  ],
};

/** POST /envios → 200 (ejemplo de "Crear un envío", con confirmado=true y estado E). */
export const ENVIO_OK = {
  id: 358,
  pedido: 352,
  direccion_envio: 1,
  destinatario: "Juan Perez",
  modalidad: "D",
  calle: "Ambrosetti",
  numero: "435",
  piso: "5",
  depto: "C",
  codigo_postal: "1405",
  referencia_domicilio: null,
  provincia: "C",
  localidad: "Caballito",
  paquetes: [
    { alto: 52, ancho: 42, largo: 3, peso: 2 },
    { alto: 52, ancho: 42, largo: 4, peso: 2.5 },
  ],
  observaciones: "Timbre 5 - 3 - Campana",
  correo: "urbano",
  servicio: "N",
  confirmado: true,
  fecha_solicitud: "2016-04-23T21:28:37-0300",
  fecha_aceptacion: null,
  tracking_number: null,
  peso_aforado: 4.5,
  estado: "E",
  costo_envio: null,
  costo_seguro: null,
  costo: null,
  condicion: "R",
};

/** GET /envios/:id → envío procesado (estado P) o en proceso (E). */
export const ENVIO_PROCESADO = { ...ENVIO_OK, estado: "P", tracking_number: "3867500000001" };
export const ENVIO_EN_PROCESO = { ...ENVIO_OK, estado: "E" };

/** GET /envios/:id/tracking → 200 (ejemplo de Tracking, formato por defecto). */
export const TRACKING_DEFAULT = [
  { fecha: "06/04 00:00", mensaje: "Pre-ingreso" },
  { fecha: "11/04 00:00", mensaje: "Guia emitida" },
  { fecha: "12/04 00:00", mensaje: "Despacho sucursal" },
  { fecha: "13/04 00:00", mensaje: "Arribo sucursal" },
  { fecha: "13/04 00:00", mensaje: "Manifiesto" },
];

/** El mismo tracking con formato=iso ("YYYY-MM-DD HH:MM:SS", hora de Argentina). */
export const TRACKING_ISO = [
  { fecha: "2016-04-06 00:00:00", mensaje: "Pre-ingreso" },
  { fecha: "2016-04-11 00:00:00", mensaje: "Guia emitida" },
  { fecha: "2016-04-12 00:00:00", mensaje: "Despacho sucursal" },
  { fecha: "2016-04-13 00:00:00", mensaje: "Arribo sucursal" },
  { fecha: "2016-04-13 00:00:00", mensaje: "Manifiesto" },
];

/** Cabecera mínima de un PDF (lo que devuelve GET /envios/:id/etiqueta?formato=pdf). */
export const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n%fake\n");
