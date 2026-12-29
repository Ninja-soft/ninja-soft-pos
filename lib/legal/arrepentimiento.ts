// =============================================================================
// Botón de arrepentimiento (FIS-055 · ADR-237): TODO el texto legal en un solo
// archivo, para que FIS-056 lo pase por un abogado y se cambie acá sin tocar
// componentes.
//
// ESTADO: A VALIDAR CON UN ABOGADO (decidido por agente). Redactado sobre:
//   · Resolución 424/2020 de la Secretaría de Comercio Interior (B.O.
//     05/10/2020), arts. 1 a 3: link "BOTÓN DE ARREPENTIMIENTO" de acceso fácil
//     y directo desde la página de inicio, en lugar destacado; sin registración
//     previa ni otro trámite; código de identificación de la revocación dentro
//     de las 24 horas y por el mismo medio.
//   · Ley 24.240, art. 34: revocación de la aceptación dentro de los 10 días
//     corridos desde la celebración del contrato o la entrega, lo último que
//     ocurra, sin responsabilidad alguna; la facultad no se puede dispensar ni
//     renunciar; los gastos de devolución son a cargo del proveedor.
// Decisión por defecto de la tarjeta: aplica a todo cliente dentro de los 10
// días, sin preguntar si es consumidor final.
// =============================================================================

/** Días corridos del plazo de revocación (Ley 24.240, art. 34). */
export const WITHDRAWAL_TERM_DAYS = 10;

/** Texto del link. La resolución pide exactamente esta denominación. */
export const WITHDRAWAL_LINK_LABEL = "Botón de arrepentimiento";

export const WITHDRAWAL_PATH = "/arrepentimiento";

export const WITHDRAWAL_LEGAL_STATUS = "Texto a validar por un abogado (FIS-056).";

export const WITHDRAWAL_COPY = {
  title: "Botón de arrepentimiento",
  intro:
    "Si contrataste NinjaPOS por internet, podés revocar la contratación dentro de los 10 días corridos desde que la contrataste, sin dar motivos y sin costo. No hace falta tener usuario ni iniciar sesión.",
  rights: [
    "El plazo es de 10 días corridos desde la contratación o desde que empezaste a usar el servicio, lo que haya ocurrido último (Ley 24.240, art. 34).",
    "Este derecho no se puede dispensar ni renunciar.",
    "Si corresponde, cancelamos la suscripción de inmediato y te devolvemos todo lo que pagaste por el mismo medio de pago, sin cargos.",
    "Dentro de las 24 horas te mandamos por email el código de identificación de tu pedido (Resolución 424/2020 SCI). También lo ves en esta pantalla apenas lo enviás.",
  ],
  form: {
    email: "Email con el que contrataste",
    doc: "CUIT o DNI del titular",
    docHint: "Sólo números, sin guiones.",
    name: "Nombre y apellido (opcional)",
    reason: "Motivo (opcional)",
    reasonHint: "No es obligatorio explicar por qué.",
    submit: "Enviar pedido de arrepentimiento",
  },
  done: {
    title: "Recibimos tu pedido",
    body: "Guardá este código de identificación. También te lo mandamos por email.",
    next: "Lo revisamos y te avisamos por email cuando quede resuelto.",
  },
  errors: {
    rate_limited: "Recibimos demasiados pedidos desde tu conexión. Esperá unos minutos y volvé a intentar.",
    invalid_email: "Revisá el email.",
    invalid_doc: "Revisá el CUIT o DNI: tiene que tener entre 7 y 11 números.",
    generic: "No pudimos enviar el pedido. Probá de nuevo en unos minutos.",
  },
  legalNote:
    "Base legal: Ley 24.240 de Defensa del Consumidor, art. 34, y Resolución 424/2020 de la Secretaría de Comercio Interior.",
} as const;

/** Copy del panel del dueño (botón visible durante los 10 días). */
export const OWNER_WITHDRAWAL_COPY = {
  title: "Botón de arrepentimiento",
  body: (deadline: string) =>
    `Podés revocar la contratación hasta el ${deadline} (10 días corridos, Ley 24.240 art. 34). Cancelamos la suscripción y te devolvemos lo que pagaste.`,
  cta: "Arrepentirme de la contratación",
  confirmTitle: "¿Revocar la contratación?",
  confirmBody:
    "Vamos a frenar el próximo cobro ahora mismo. Cuando el equipo lo apruebe, la suscripción se cancela de inmediato y te devolvemos todo lo pagado. Te mandamos el código del pedido por email.",
  confirmCta: "Sí, revocar",
  reasonLabel: "Motivo (opcional)",
  received: (code: string) => `Pedido recibido. Código de identificación: ${code}.`,
  outOfTerm: (deadline: string) =>
    `El plazo de 10 días corridos venció el ${deadline}. Podés dar de baja la suscripción para que no se renueve.`,
} as const;

export const WITHDRAWAL_STATUS_LABELS: Record<string, string> = {
  received: "Recibido",
  approved: "Aprobado, reintegro en curso",
  refunded: "Reintegrado",
  rejected_out_of_term: "Rechazado: fuera de término",
  rejected_no_contract: "Rechazado: sin contratación",
};
