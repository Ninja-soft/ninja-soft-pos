// Excepciones al guard de gating server-side de features de plan (SEC-47).
//
// Regla (CLAUDE.md §6, "Convención de features de plan"): toda feature de plan
// no básica (`features.is_basic = false`) tiene que estar gateada en el
// servidor con `tenant_has_feature` / `tenant_has_feature_for` (trigger, RPC,
// policy o Edge Function). La UI nunca es la única barrera.
//
// `tests/unit/featureGatingCoverage.test.ts` recorre las migraciones, arma el
// catálogo de features no básicas y exige para cada una:
//   - una referencia server-side a la key (directa, por un helper que delega en
//     tenant_has_feature_for, por `payment_method_plan_key` para medios de pago
//     o por `shipping_provider_plan_key` para logísticas), o
//   - una entrada en esta lista, con su categoría y el motivo.
//
// Categorías:
//   - "marketing-futuro": se promete en la comparación de planes pero la
//     función no existe como sistema (p. ej. un servicio). No hay nada que
//     gatear hoy.
//   - "addon": no entra por plan, se contrata por negocio (no se gatea por
//     `plans.limits.modules`).
//   - "deuda": la función existe pero hoy sólo la frena la UI. Es un hueco: hay
//     que gatearla en el servidor con una migración y sacarla de acá. Lleva
//     `todo` obligatorio. Registrada en docs/17-decision-log.md (ADR-197).
//
// El test también falla si una entrada queda obsoleta (la key ya no existe, es
// básica o ya tiene gating real): así la lista no se convierte en un cajón.

export type FeatureGatingExceptionKind = "marketing-futuro" | "addon" | "deuda";

export interface FeatureGatingException {
  kind: FeatureGatingExceptionKind;
  /** Por qué no tiene (o todavía no tiene) gating server-side. */
  reason: string;
  /** Obligatorio en "deuda": qué falta hacer para cerrarla. */
  todo?: string;
}

export const FEATURE_GATING_EXCEPTIONS: Readonly<Record<string, FeatureGatingException>> = {
  backup: {
    kind: "marketing-futuro",
    reason:
      "Servicio (respaldos de los datos del negocio), no una función del sistema. El backup de toda la plataforma no es por negocio. Qué se promete lo decide SEC-48.",
  },
  soporte_prioritario: {
    kind: "marketing-futuro",
    reason: "Servicio (SLA de soporte reducido), no una función del sistema. Qué se promete lo decide SEC-48.",
  },
  email_comprobantes: {
    kind: "deuda",
    reason:
      "Sólo la frena la UI (Configuración y el botón de enviar). La Edge send_receipt_email manda el comprobante sin consultar la feature.",
    todo:
      "Gatear send_receipt_email con tenant_has_feature_for(tenant, 'email_comprobantes') para tickets y facturas. Hoy todos los planes globales la traen, así que el riesgo es sólo para planes a medida que la apaguen.",
  },
  export_xlsx: {
    kind: "deuda",
    reason:
      "El Excel se arma en el navegador con datos que el rol ya lee por RLS; sólo el botón (FeatureGate) la frena. No hay RPC de exportación que gatear.",
    todo:
      "Decidir si alcanza con el gating de UI (el dato ya es visible en pantalla) y reclasificar, o mover la generación del XLSX a una RPC o Edge con tenant_has_feature_for(tenant, 'export_xlsx').",
  },
};

/** Keys que se muestran como servicio y no como función del sistema. */
export const MARKETING_FUTURE_KEYS: readonly string[] = Object.entries(FEATURE_GATING_EXCEPTIONS)
  .filter(([, e]) => e.kind === "marketing-futuro")
  .map(([key]) => key);

/** Keys con gating sólo de UI (deuda abierta). */
export const FEATURE_GATING_DEBT_KEYS: readonly string[] = Object.entries(FEATURE_GATING_EXCEPTIONS)
  .filter(([, e]) => e.kind === "deuda")
  .map(([key]) => key);
