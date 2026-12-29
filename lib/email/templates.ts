// Catálogo de emails del sistema + render de variables. El envío real lo hace la
// Edge Function send_email (Resend + failover SMTP, ver supabase/functions). Estos
// son los DEFAULTS: staff los edita en /internal/emails (overrides en
// system_email_templates). La migración 20261011160000_emails_diseno_ninja_soft.sql
// guarda estos mismos defaults en la tabla; se genera con
// scripts/gen-email-templates-sql.ts (no copiar el HTML a mano).
//
// El diseño (header oscuro con la llama, ícono, eyebrow, título, botón pastilla,
// footer con logos) vive en lib/email/layout.ts.

import { APP_URL, emailLayout } from "./layout";

export interface EmailTemplateDef {
  key: string;
  label: string;
  description: string;
  variables: string[];
  defaultSubject: string;
  defaultHtml: string;
  /**
   * Migración que siembra esta plantilla, si no es la general
   * (20261011160000_emails_diseno_ninja_soft.sql, que ya está aplicada y no se
   * regenera para plantillas nuevas).
   */
  migration?: string;
}

const BASE_VARS = ["negocio", "logo_url"];
const LOGIN = `${APP_URL}/login`;

export const EMAIL_TEMPLATES: EmailTemplateDef[] = [
  // === Transaccionales: ciclo de cuenta =====================================
  {
    key: "account_registered",
    label: "Cuenta creada",
    description: "Se envía apenas alguien crea su cuenta en NinjaPos.",
    variables: [...BASE_VARS, "nombre"],
    defaultSubject: "Tu cuenta de NinjaPos está creada",
    defaultHtml: emailLayout({
      preheader: "Tu cuenta está lista. Entrá y configurá {{negocio}} en minutos.",
      icon: "🎉",
      eyebrow: "Cuenta creada",
      title: "¡Hola, {{nombre}}!",
      intro:
        "Tu cuenta de <b>NinjaPos</b> ya está lista. Entrá y empezá a configurar <b>{{negocio}}</b>: cargá tus productos, abrí la caja y hacé tu primera venta.",
      cta: { href: LOGIN, label: "Ingresar a NinjaPos" },
      note: "Tu usuario es este email. Guardalo para ingresar desde cualquier dispositivo.",
    }),
  },
  {
    key: "email_confirmation",
    label: "Confirmar email",
    description: "Enlace para confirmar la dirección de email de la cuenta.",
    variables: [...BASE_VARS, "nombre", "link"],
    defaultSubject: "Confirmá tu email para activar tu cuenta",
    defaultHtml: emailLayout({
      preheader: "Un clic y tu cuenta de NinjaPos queda activa.",
      icon: "✉️",
      eyebrow: "Confirmá tu email",
      title: "Un paso más, {{nombre}}",
      intro:
        "Confirmá tu dirección de email para terminar de activar tu cuenta de <b>NinjaPos</b>.",
      cta: { href: "{{link}}", label: "Confirmar mi email" },
      note: "Si no creaste esta cuenta, podés ignorar este email.",
    }),
  },
  {
    key: "welcome",
    label: "Bienvenida",
    description: "Mensaje de bienvenida al sumarse a un negocio.",
    variables: [...BASE_VARS, "nombre"],
    defaultSubject: "¡Bienvenido a {{negocio}}!",
    defaultHtml: emailLayout({
      preheader: "Ya formás parte de {{negocio}} en NinjaPos.",
      icon: "👋",
      eyebrow: "Bienvenida",
      title: "¡Bienvenido a {{negocio}}!",
      intro:
        "Hola {{nombre}}, ya formás parte del equipo de <b>{{negocio}}</b> en NinjaPos. Entrá y empezá a vender en minutos.",
      cta: { href: LOGIN, label: "Empezar ahora" },
    }),
  },
  {
    key: "password_recovery",
    label: "Recuperar contraseña",
    description: "Enlace para que el usuario restablezca su contraseña.",
    variables: [...BASE_VARS, "nombre", "link"],
    defaultSubject: "Restablecé tu contraseña de NinjaPos",
    defaultHtml: emailLayout({
      preheader: "Elegí una contraseña nueva para tu cuenta de NinjaPos.",
      icon: "🔑",
      eyebrow: "Seguridad de tu cuenta",
      title: "Restablecé tu contraseña",
      intro:
        "Hola {{nombre}}, recibimos un pedido para cambiar la contraseña de tu cuenta. Tocá el botón para elegir una nueva.",
      cta: { href: "{{link}}", label: "Cambiar mi contraseña" },
      note: "Si no fuiste vos, ignorá este email: tu contraseña no cambia.",
    }),
  },

  // === Transaccionales: trial y suscripción =================================
  {
    key: "trial_started",
    label: "Prueba iniciada",
    description: "Confirma el inicio del período de prueba gratuito.",
    variables: [...BASE_VARS, "dias", "vence"],
    defaultSubject: "Arrancó tu prueba gratis de NinjaPos",
    defaultHtml: emailLayout({
      preheader: "Tenés {{dias}} días con todo desbloqueado para {{negocio}}.",
      icon: "🚀",
      eyebrow: "Prueba gratis activa",
      title: "Arrancó tu prueba de NinjaPos",
      intro:
        "Tenés todo desbloqueado para <b>{{negocio}}</b>. Probá el punto de venta, cargá tus productos y sumá a tu equipo.",
      rows: [
        ["Duración", "{{dias}} días"],
        ["Disponible hasta", "{{vence}}"],
      ],
      cta: { href: LOGIN, label: "Explorar NinjaPos" },
    }),
  },
  {
    key: "trial_ending",
    label: "Prueba por vencer",
    description: "Aviso antes de que termine el período de prueba.",
    variables: [...BASE_VARS, "dias", "vence"],
    defaultSubject: "Tu prueba de NinjaPos vence pronto",
    defaultHtml: emailLayout({
      preheader: "Activá tu plan para seguir usando {{negocio}} sin cortes.",
      icon: "⏳",
      eyebrow: "Tu prueba termina pronto",
      title: "Te quedan {{dias}} días de prueba",
      intro:
        "Activá tu plan para seguir usando <b>{{negocio}}</b> sin cortes y sin perder tu información.",
      rows: [
        ["Negocio", "{{negocio}}"],
        ["La prueba vence", "{{vence}}"],
      ],
      cta: { href: LOGIN, label: "Activar mi plan" },
    }),
  },
  {
    key: "subscription_activated",
    label: "Suscripción activada",
    description: "Confirma que la suscripción quedó activa.",
    variables: [...BASE_VARS, "plan", "vence"],
    defaultSubject: "Tu suscripción de NinjaPos está activa",
    defaultHtml: emailLayout({
      preheader: "Tu plan {{plan}} ya está activo para {{negocio}}.",
      icon: "✅",
      tone: "success",
      eyebrow: "Suscripción activa",
      title: "¡Gracias por sumarte!",
      intro: "Tu plan <b>{{plan}}</b> ya está activo para <b>{{negocio}}</b>.",
      rows: [
        ["Plan", "{{plan}}"],
        ["Próxima renovación", "{{vence}}"],
        ["Cobro", "Automático por Mercado Pago"],
      ],
      cta: { href: LOGIN, label: "Ir a mi panel" },
    }),
  },
  {
    key: "subscription_cancelled",
    label: "Suscripción cancelada",
    description: "Confirma la cancelación de la suscripción.",
    variables: [...BASE_VARS, "vence"],
    defaultSubject: "Cancelamos tu suscripción de NinjaPos",
    defaultHtml: emailLayout({
      preheader: "Tenés acceso hasta el {{vence}}. Tu información queda guardada.",
      icon: "📦",
      eyebrow: "Suscripción cancelada",
      title: "Cancelamos tu suscripción",
      intro:
        "La suscripción de <b>{{negocio}}</b> quedó cancelada. Después de esa fecha tu cuenta se pausa, pero tu información queda guardada por si querés volver.",
      rows: [["Acceso hasta", "{{vence}}"]],
      cta: { href: LOGIN, label: "Reactivar cuando quieras" },
    }),
  },

  // === Transaccionales: cobros ==============================================
  {
    key: "payment_ok",
    label: "Pago confirmado",
    description: "Confirma un cobro exitoso de la suscripción.",
    variables: [...BASE_VARS, "monto", "vence"],
    defaultSubject: "Recibimos tu pago. ¡Gracias!",
    defaultHtml: emailLayout({
      preheader: "Acreditamos {{monto}} por la suscripción de {{negocio}}.",
      icon: "💳",
      tone: "success",
      eyebrow: "Pago recibido",
      title: "¡Gracias por tu pago!",
      intro:
        "Acreditamos el pago de la suscripción de <b>{{negocio}}</b>. Tu acceso sigue activo.",
      rows: [
        ["Monto", "{{monto}}"],
        ["Próxima renovación", "{{vence}}"],
      ],
      cta: { href: LOGIN, label: "Ir a mi panel" },
    }),
  },
  {
    key: "payment_failed",
    label: "Problema con el cobro",
    description: "El cobro no se confirmó: la suscripción pasa a vencida.",
    variables: [...BASE_VARS],
    defaultSubject: "Hubo un problema con tu cobro",
    defaultHtml: emailLayout({
      preheader: "Revisá tu medio de pago para no perder acceso a {{negocio}}.",
      icon: "⚠️",
      tone: "danger",
      eyebrow: "Problema con el cobro",
      title: "No pudimos cobrar tu suscripción",
      intro:
        "No pudimos confirmar el pago de <b>{{negocio}}</b>. Revisá tu medio de pago en Mercado Pago para no perder acceso: vamos a reintentar el cobro automáticamente.",
      cta: { href: LOGIN, label: "Revisar mi pago" },
      note: "Si ya pagaste, podés ignorar este aviso.",
    }),
  },
  {
    key: "payment_reminder",
    label: "Recordatorio de renovación",
    description: "Aviso de renovación próxima de la suscripción.",
    variables: [...BASE_VARS, "vence"],
    defaultSubject: "Tu suscripción se renueva pronto",
    defaultHtml: emailLayout({
      preheader: "Tu suscripción de {{negocio}} se renueva el {{vence}}.",
      icon: "🔔",
      eyebrow: "Renovación próxima",
      title: "Tu suscripción se renueva pronto",
      intro:
        "El cobro es automático por Mercado Pago. Verificá que tu medio de pago esté activo para que <b>{{negocio}}</b> siga sin cortes.",
      rows: [["Fecha de renovación", "{{vence}}"]],
      cta: { href: LOGIN, label: "Ver mi suscripción" },
    }),
  },

  // === Cobranza: cuenta corriente con NinjaSoft (F20-8 · ADR-120) ===========
  {
    key: "platform_payment_notice",
    label: "Aviso de cobro (cuenta corriente)",
    description:
      "Lo manda el cron a los negocios en cuenta corriente antes del vencimiento, con los datos bancarios y a dónde mandar el comprobante.",
    variables: [...BASE_VARS, "monto", "vence", "periodo", "referencia", "datos_bancarios", "comprobante", "link"],
    defaultSubject: "Aviso de cobro: tu cuota vence el {{vence}}",
    defaultHtml: emailLayout({
      preheader: "La cuota de {{negocio}} por {{monto}} vence el {{vence}}.",
      icon: "🧾",
      eyebrow: "Aviso de cobro",
      title: "Tu cuota vence el {{vence}}",
      intro:
        "Este es el aviso de cobro de <b>{{negocio}}</b> por <b>{{periodo}}</b>. Podés pagarlo por transferencia a cualquiera de estas cuentas.",
      rows: [
        ["Importe", "{{monto}}"],
        ["Vence", "{{vence}}"],
        ["Referencia", "{{referencia}}"],
      ],
      extra: "{{datos_bancarios}}{{comprobante}}",
      cta: { href: "{{link}}", label: "Ver mi estado de cuenta" },
      note: "Si ya transferiste, no hace falta que hagas nada más: lo acreditamos cuando verifiquemos el comprobante.",
      reason: "Recibiste este email porque tu negocio paga NinjaPos por cuenta corriente.",
    }),
  },
  {
    key: "platform_transfer_reported",
    label: "Transferencia informada (para NinjaSoft)",
    description: "Le avisa al email que recibe los comprobantes que un negocio informó una transferencia.",
    variables: [...BASE_VARS, "monto", "fecha", "referencia", "link"],
    defaultSubject: "{{negocio}} informó una transferencia de {{monto}}",
    defaultHtml: emailLayout({
      preheader: "Hay un comprobante para verificar en el panel interno.",
      icon: "📥",
      eyebrow: "Pago a verificar",
      title: "{{negocio}} informó una transferencia",
      intro: "Subió el comprobante desde su panel. Verificalo en Cobranzas para imputar el pago.",
      rows: [
        ["Importe", "{{monto}}"],
        ["Fecha de la transferencia", "{{fecha}}"],
        ["Referencia", "{{referencia}}"],
      ],
      cta: { href: "{{link}}", label: "Verificar el pago" },
      reason: "Recibiste este email porque es la dirección que recibe los comprobantes de NinjaSoft.",
    }),
  },
  {
    key: "platform_transfer_approved",
    label: "Transferencia acreditada",
    description: "Confirma al negocio que el staff verificó su transferencia y la imputó.",
    variables: [...BASE_VARS, "monto", "link"],
    defaultSubject: "Acreditamos tu pago de {{monto}}",
    defaultHtml: emailLayout({
      preheader: "Tu transferencia ya está imputada en tu cuenta.",
      icon: "✅",
      eyebrow: "Pago acreditado",
      title: "Recibimos tu pago",
      intro: "Verificamos tu transferencia de <b>{{monto}}</b> y la imputamos en la cuenta de <b>{{negocio}}</b>. ¡Gracias!",
      cta: { href: "{{link}}", label: "Ver mi estado de cuenta" },
      tone: "success",
    }),
  },
  {
    key: "platform_transfer_rejected",
    label: "Transferencia rechazada",
    description: "Avisa al negocio que el comprobante informado no se pudo verificar y por qué.",
    variables: [...BASE_VARS, "monto", "motivo", "link"],
    defaultSubject: "No pudimos verificar tu transferencia de {{monto}}",
    defaultHtml: emailLayout({
      preheader: "Revisá el comprobante que subiste.",
      icon: "⚠️",
      eyebrow: "Comprobante rechazado",
      title: "No pudimos verificar tu transferencia",
      intro: "Revisamos el comprobante de <b>{{monto}}</b> que informó <b>{{negocio}}</b> y no lo pudimos acreditar.",
      rows: [["Motivo", "{{motivo}}"]],
      cta: { href: "{{link}}", label: "Volver a informar el pago" },
      note: "Si creés que es un error, respondé este email o escribinos por WhatsApp.",
      tone: "danger",
    }),
  },

  // === Transaccionales: addon IA ============================================
  {
    key: "addon_ai_activated",
    label: "Asistente IA activado",
    description: "Confirma la activación del addon de asistente IA.",
    variables: [...BASE_VARS],
    defaultSubject: "Activaste el Asistente IA en NinjaPos",
    defaultHtml: emailLayout({
      preheader: "Pedile reportes y resúmenes de {{negocio}} en lenguaje natural.",
      icon: "✨",
      eyebrow: "Asistente IA",
      title: "Tu Asistente IA está listo",
      intro:
        "Activaste el <b>Asistente IA</b> en <b>{{negocio}}</b>. Pedile reportes, resúmenes y ayuda en lenguaje natural desde tu panel.",
      cta: { href: LOGIN, label: "Probar el Asistente IA" },
    }),
  },
  {
    key: "addon_ai_cancelled",
    label: "Asistente IA cancelado",
    description: "Confirma la baja del addon de asistente IA.",
    variables: [...BASE_VARS, "vence"],
    defaultSubject: "Diste de baja el Asistente IA",
    defaultHtml: emailLayout({
      preheader: "Podés seguir usándolo hasta {{vence}}.",
      icon: "🤖",
      eyebrow: "Asistente IA",
      title: "Diste de baja el Asistente IA",
      intro:
        "Lo vas a poder seguir usando en <b>{{negocio}}</b> hasta la fecha de abajo. Después, el resto de tu plan sigue igual.",
      rows: [["Disponible hasta", "{{vence}}"]],
      cta: { href: LOGIN, label: "Ir a mi panel" },
    }),
  },

  // === Transaccionales: Tiendita (compra de catálogo) ======================
  {
    key: "catalog_purchased",
    label: "Catálogo comprado",
    description: "Confirma la compra de un catálogo de Tiendita (pago único).",
    variables: [...BASE_VARS, "catalogo"],
    defaultSubject: "Ya tenés acceso a tu catálogo en NinjaPos",
    defaultHtml: emailLayout({
      preheader: "El catálogo {{catalogo}} ya está disponible en Tiendita.",
      icon: "🛍️",
      tone: "success",
      eyebrow: "Compra confirmada",
      title: "Tu catálogo ya está disponible",
      intro:
        "Se acreditó la compra para <b>{{negocio}}</b>. Entrá a Tiendita, buscá productos del catálogo y agregalos a tu tienda con un clic.",
      rows: [
        ["Catálogo", "{{catalogo}}"],
        ["Pago", "Único, sin renovación"],
      ],
      cta: { href: LOGIN, label: "Ir a Tiendita" },
    }),
  },

  // === Ciclo de cobro e invitaciones ========================================
  // Estas claves ya existían (dunning, invitaciones): se conservan las claves y
  // las variables para no romper a quien las encola.
  {
    key: "user_invite",
    label: "Invitación de usuario",
    description: "Invitación para que un usuario se una con su cuenta.",
    variables: [...BASE_VARS, "nombre", "link"],
    defaultSubject: "Te invitaron a {{negocio}}",
    defaultHtml: emailLayout({
      preheader: "Activá tu cuenta y empezá a usar NinjaPos en {{negocio}}.",
      icon: "🤝",
      eyebrow: "Invitación",
      title: "Te sumaron a {{negocio}}",
      intro:
        "Hola {{nombre}}, te invitaron a usar <b>NinjaPos</b> en <b>{{negocio}}</b>. Activá tu cuenta para empezar.",
      cta: { href: "{{link}}", label: "Activar mi cuenta" },
      note: "Si no esperabas esta invitación, podés ignorar este email.",
      reason: "Recibiste este email porque te invitaron a un negocio en NinjaPos.",
    }),
  },
  {
    key: "trial_expired",
    label: "Prueba vencida",
    description: "La prueba terminó sin conversión: la cuenta queda pausada.",
    variables: [...BASE_VARS],
    defaultSubject: "Tu prueba de {{negocio}} terminó",
    defaultHtml: emailLayout({
      preheader: "Tu información queda guardada. Activá un plan cuando quieras.",
      icon: "⌛",
      eyebrow: "Prueba finalizada",
      title: "Terminó tu prueba gratis",
      intro:
        "Pausamos la cuenta de <b>{{negocio}}</b>. Tu información queda guardada: activá un plan cuando quieras y retomá donde lo dejaste.",
      cta: { href: LOGIN, label: "Activar un plan" },
    }),
  },
  {
    key: "suspended_dunning",
    label: "Suspensión por mora",
    description: "Suspensión automática tras superar los días de gracia.",
    variables: [...BASE_VARS],
    defaultSubject: "Tu cuenta de {{negocio}} fue suspendida",
    defaultHtml: emailLayout({
      preheader: "Regularizá el pago para reactivar {{negocio}}.",
      icon: "⛔",
      tone: "danger",
      eyebrow: "Cuenta suspendida",
      title: "Suspendimos tu cuenta",
      intro:
        "No registramos el pago de la suscripción de <b>{{negocio}}</b>, así que pausamos el acceso. Regularizá el pago y tu cuenta vuelve con toda tu información.",
      cta: { href: LOGIN, label: "Regularizar ahora" },
      note: "Si ya pagaste, tu cuenta se reactiva sola cuando se acredita el pago.",
    }),
  },
  {
    key: "price_increase",
    label: "Actualización de tarifa",
    description: "Aviso de aumento de precio a los suscriptos del plan.",
    variables: [...BASE_VARS, "precio_anterior", "precio_nuevo"],
    defaultSubject: "Actualización de tarifa de tu plan",
    defaultHtml: emailLayout({
      preheader: "Tu tarifa pasa a {{precio_nuevo}} por mes desde tu próximo ciclo.",
      icon: "📈",
      eyebrow: "Actualización de tarifa",
      title: "Actualizamos la tarifa de tu plan",
      intro:
        "A partir de tu próximo ciclo de facturación cambia la tarifa mensual de <b>{{negocio}}</b>. No tenés que hacer nada: el cobro sigue siendo automático.",
      rows: [
        ["Tarifa actual", "{{precio_anterior}} / mes"],
        ["Nueva tarifa", "{{precio_nuevo}} / mes"],
      ],
      cta: { href: LOGIN, label: "Ver mi suscripción" },
    }),
  },
  // === Staff: participación (F21 · ADR-121) =================================
  {
    key: "staff_payout_credited",
    label: "Pago al staff acreditado",
    description: "Avisa a una persona del staff que NinjaSoft le pagó (total o parcial) su liquidación.",
    variables: [...BASE_VARS, "nombre", "monto", "periodo", "medio", "fecha", "referencia", "cuenta"],
    defaultSubject: "NinjaSoft te acreditó {{monto}}",
    defaultHtml: emailLayout({
      preheader: "Pago de tu liquidación de {{periodo}}.",
      icon: "💸",
      tone: "success",
      eyebrow: "Pago acreditado",
      title: "Te pagamos {{monto}}",
      intro: "Hola {{nombre}}, NinjaSoft registró un pago de tu participación de <b>{{periodo}}</b>.",
      rows: [
        ["Monto", "{{monto}}"],
        ["Medio", "{{medio}}"],
        ["Fecha", "{{fecha}}"],
        ["Cuenta", "{{cuenta}}"],
        ["Referencia", "{{referencia}}"],
      ],
      cta: { href: `${APP_URL}/internal/mi-participacion`, label: "Ver mi participación" },
      note: "Si algo no coincide con lo que te llegó, respondé este email.",
      reason: "Recibiste este email porque participás de la facturación de NinjaSoft.",
    }),
    migration: "supabase/migrations/20261116300000_staff_participacion.sql",
  },
  // FIS-055 (ADR-237): botón de arrepentimiento. Código de identificación
  // dentro de las 24 h (Res. 424/2020 SCI); los encola la base al recibir y al
  // resolver el pedido. Texto legal a validar (FIS-056).
  {
    key: "withdrawal_received",
    label: "Arrepentimiento recibido",
    description: "Le manda a quien usó el botón de arrepentimiento el código de identificación de su pedido.",
    variables: ["codigo", "fecha", "plazo", "link"],
    defaultSubject: "Recibimos tu pedido de arrepentimiento ({{codigo}})",
    defaultHtml: emailLayout({
      preheader: "Guardá el código de identificación de tu pedido.",
      icon: "📝",
      eyebrow: "Botón de arrepentimiento",
      title: "Recibimos tu pedido",
      intro: "Registramos tu pedido de revocación de la contratación de <b>NinjaPOS</b>. Este es tu código de identificación.",
      rows: [
        ["Código", "<b>{{codigo}}</b>"],
        ["Fecha del pedido", "{{fecha}}"],
        ["Plazo legal", "{{plazo}}"],
      ],
      cta: { href: "{{link}}", label: "Ver el botón de arrepentimiento" },
      note: "Lo revisamos y te avisamos por este medio cuando quede resuelto. Si corresponde, te devolvemos todo lo pagado.",
      reason: "Recibiste este email porque se pidió la revocación de una contratación de NinjaPOS con esta dirección.",
    }),
    migration: "supabase/migrations/20270204160000_fis055_boton_arrepentimiento.sql",
  },
  {
    key: "withdrawal_resolved",
    label: "Arrepentimiento resuelto",
    description: "Avisa cómo quedó resuelto el pedido de arrepentimiento (aprobado, reintegrado o rechazado).",
    variables: ["codigo", "estado", "motivo", "link"],
    defaultSubject: "Tu pedido de arrepentimiento {{codigo}}: {{estado}}",
    defaultHtml: emailLayout({
      preheader: "Hay novedades sobre tu pedido de arrepentimiento.",
      icon: "📬",
      eyebrow: "Botón de arrepentimiento",
      title: "Tu pedido: {{estado}}",
      intro: "Actualizamos el estado de tu pedido de revocación de la contratación de <b>NinjaPOS</b>.",
      rows: [
        ["Código", "<b>{{codigo}}</b>"],
        ["Estado", "{{estado}}"],
        ["Detalle", "{{motivo}}"],
      ],
      cta: { href: "{{link}}", label: "Ver el botón de arrepentimiento" },
      reason: "Recibiste este email porque pediste la revocación de una contratación de NinjaPOS con esta dirección.",
    }),
    migration: "supabase/migrations/20270204160000_fis055_boton_arrepentimiento.sql",
  },
  // FIS-053 (ADR-245): facturación automática de la plataforma. Lo encola
  // platform_auto_invoice_complete con el PDF adjunto (system_emails.attachments).
  {
    key: "platform_document_issued",
    label: "Comprobante de NinjaPos (PDF adjunto)",
    description:
      "Le manda al negocio el comprobante de su pago o de su cargo con el PDF adjunto, cuando la facturación automática está prendida.",
    variables: [...BASE_VARS, "documento", "numero", "monto", "fecha", "detalle", "link"],
    defaultSubject: "{{documento}} {{numero}} de NinjaPos",
    defaultHtml: emailLayout({
      preheader: "Tu comprobante va adjunto en PDF.",
      icon: "🧾",
      eyebrow: "{{documento}}",
      title: "Tu comprobante de {{monto}}",
      intro: "Te mandamos el comprobante de <b>{{negocio}}</b>. Va adjunto en PDF a este email.",
      rows: [
        ["Comprobante", "{{numero}}"],
        ["Importe", "{{monto}}"],
        ["Fecha", "{{fecha}}"],
        ["Detalle", "{{detalle}}"],
      ],
      cta: { href: "{{link}}", label: "Ver mi estado de cuenta" },
      note: "Guardalo para tu contabilidad. Si algo no coincide, respondé este email.",
      reason: "Recibiste este email porque es la dirección de facturación de tu negocio en NinjaPos.",
    }),
    migration: "supabase/migrations/20270205150000_fis053_platform_auto_invoice.sql",
  },
  // === Staff: incidentes de operación (OPS-36 · ADR-230) ====================
  // Sólo al staff interno (nunca a negocios). Las variables llegan ya escapadas
  // desde ops_alerts_run(); `lista` es HTML armado ahí.
  {
    key: "ops_incident_alert",
    label: "Incidente crítico (staff)",
    description:
      "Avisa al staff de NinjaSoft que hay un incidente de operación crítico nuevo o reabierto sin reconocer.",
    variables: ["fuente", "clave", "clave_texto", "severidad", "conteo", "primer_visto", "ultimo_visto", "muestra"],
    defaultSubject: "Incidente crítico: {{fuente}} {{clave_texto}}",
    defaultHtml: emailLayout({
      preheader: "{{fuente}} {{clave}}: {{conteo}} ocurrencias desde {{primer_visto}}.",
      icon: "🚨",
      tone: "danger",
      eyebrow: "Incidente crítico",
      title: "{{fuente}}: {{clave}}",
      intro:
        "El recolector de operación detectó un incidente crítico sin reconocer. Revisalo y reconocelo en el panel interno.",
      rows: [
        ["Fuente", "{{fuente}}"],
        ["Clave", "{{clave}}"],
        ["Severidad", "{{severidad}}"],
        ["Ocurrencias", "{{conteo}}"],
        ["Primera vez", "{{primer_visto}}"],
        ["Última vez", "{{ultimo_visto}}"],
      ],
      extra:
        '<p style="margin:0;font-size:13px;line-height:1.6;color:#6b7280;word-break:break-word"><b>Muestra:</b> {{muestra}}</p>',
      cta: { href: `${APP_URL}/internal/ops`, label: "Ver incidentes" },
      note: "Mientras siga abierto y sin reconocer no se repite: como mucho un aviso por clave cada hora.",
      reason: "Recibiste este email porque sos staff de NinjaSoft y estás en los destinatarios de alertas de operación.",
    }),
    migration: "supabase/migrations/20270203210000_ops36_incident_alerts.sql",
  },
  {
    key: "ops_incident_digest",
    label: "Resumen de incidentes (staff)",
    description:
      "Resumen para el staff: varios incidentes críticos a la vez, o el resumen diario de las 9:00 con los de severidad alta.",
    variables: ["titulo", "resumen", "lista"],
    defaultSubject: "{{titulo}}",
    defaultHtml: emailLayout({
      preheader: "{{resumen}}",
      icon: "📋",
      tone: "danger",
      eyebrow: "Incidentes de operación",
      title: "{{titulo}}",
      intro: "{{resumen}}",
      extra: "{{lista}}",
      cta: { href: `${APP_URL}/internal/ops`, label: "Ver incidentes" },
      reason: "Recibiste este email porque sos staff de NinjaSoft y estás en los destinatarios de alertas de operación.",
    }),
    migration: "supabase/migrations/20270203210000_ops36_incident_alerts.sql",
  },
];

/** Reemplaza {{variable}} por su valor; si falta, deja el placeholder. */
export function renderTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) =>
    key in vars ? vars[key]! : `{{${key}}}`,
  );
}

/** Valores de ejemplo para el preview. */
export function sampleVars(negocio: string): Record<string, string> {
  return {
    negocio,
    logo_url: "",
    nombre: "Juan Pérez",
    link: "https://pos.soft.ninja/login",
    dias: "3",
    vence: "31/05/2026",
    monto: "$ 12.500,00",
    plan: "Pyme",
    precio_anterior: "$ 9.900,00",
    precio_nuevo: "$ 12.500,00",
    catalogo: "Kiosco esencial",
    periodo: "Plan Pro del 01/11/2026 al 30/11/2026",
    referencia: "NS-MI-NEGOCIO",
    datos_bancarios:
      '<p style="margin:16px 0 8px;font-size:14px;font-weight:700;color:#09051C">Banco Galicia</p><p style="margin:0;font-size:14px;color:#6b7280">Titular Ninja Soft · Alias NINJASOFT.COBROS</p>',
    comprobante:
      '<p style="margin:20px 0 0;font-size:14px;color:#6b7280">Mandanos el comprobante a cobranzas@soft.ninja.</p>',
    fecha: "14/10/2026",
    motivo: "El importe no coincide con la transferencia.",
    medio: "Transferencia bancaria",
    cuenta: "Banco Galicia · juan.perez.ns",
    codigo: "ARR-261227-4F9C2A",
    plazo: "Hasta el 06/01/2027 (10 días corridos)",
    estado: "Reintegrado",
    documento: "Comprobante de pago",
    numero: "NS-4F9C2A1B7D",
    detalle: "Plan Pro del 01/12/2026 al 31/12/2026",
    fuente: "cron",
    clave: "dispatch-system-emails",
    clave_texto: "dispatch-system-emails",
    severidad: "critical",
    conteo: "3",
    primer_visto: "27/12/2026 10:05",
    ultimo_visto: "27/12/2026 10:15",
    muestra: "ERROR: canceling statement due to statement timeout",
    titulo: "3 incidentes críticos sin reconocer",
    resumen: "Hay varios incidentes críticos a la vez: van juntos en un solo email.",
    lista:
      '<p style="margin:0;font-size:14px;color:#6b7280">cron dispatch-system-emails · 3 ocurrencias · desde 27/12/2026 10:05</p>',
  };
}
