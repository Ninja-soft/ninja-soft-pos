// PAY-05 (y PAY-06 / PAY-07): carga de los fixtures de contrato por proveedor de pago.
//
// Cada archivo vive en tests/fixtures/payments/<proveedor>/<caso>.json y trae
// `_source` (URL de doc, "grabado de sandbox, sin datos personales" o
// "inferido: …"). El helper lee el JSON, lo congela en profundidad (un test no
// puede mutar el fixture de otro) y conserva el texto crudo para el chequeo
// anti-PAN.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const PAYMENT_FIXTURES_DIR = fileURLToPath(
  new URL(".", import.meta.url),
);

/** Estado esperado del intent. `ignore` = el código no toca el intent. */
export type ContractStatus =
  | "approved"
  | "pending"
  | "rejected"
  | "cancelled"
  | "expired"
  | "ignore";

export interface PaymentFixture {
  _source: string;
  description: string;
  kind: string;
  intent?: {
    id: string;
    amount: number;
    siteTransactionId?: string;
    /** Nave: payment_request que creamos para el intent. */
    paymentRequestId?: string;
    /** Directo: merchantOrderId que devolvió create_order. */
    merchantOrderId?: string;
    /** PAY-07 · Ualá Bis / Viumi: uuid de la orden guardada en el intent. */
    orderUuid?: string;
    /** PAY-07 · Talo / dLocal Go: id del pago guardado en el intent. */
    paymentId?: string;
  };
  /** PAY-06: qué caso de contrato cubre (además de aprobado / rechazado). */
  case?: "amount_mismatch" | "foreign_reference";
  /** Nave: ambiente y canal con que se resuelve la URL / la payment_request. */
  env?: "sandbox" | "prod";
  channel?: "qr" | "point";
  webhookType?: string;
  httpStatus?: number;
  query?: string;
  /** PAY-07 · Ualá Bis: status del webhook de devolución (REFUNDED | NOT_REFUNDED). */
  refundHint?: string;
  /**
   * PAY-07 · dLocal Go: cómo arma el test el header Authorization con la
   * clave de prueba (la firma nunca vive en el fixture).
   */
  signature?: "valid" | "wrong_key" | "tampered_body" | "malformed";
  /**
   * PAY-09 · Mercado Pago: cómo arma el test `x-signature` / `x-request-id`
   * con la clave de prueba (la firma nunca vive en el fixture). `ts` en
   * segundos; con `tsUnit: "ms"` el header lo manda en milisegundos.
   */
  mpSignature?: {
    case:
      | "valid"
      | "wrong_key"
      | "other_request_id"
      | "other_data_id"
      | "missing"
      | "no_ts";
    ts: string;
    tsUnit?: "s" | "ms";
    requestId: string;
  };
  payload: unknown;
  expect: {
    status?: ContractStatus;
    amountCents?: number | null;
    reason?: string;
    type?: string;
    ref?: string | null;
    /** Nave: URL que se consulta para un aviso (null = no se consulta nada). */
    url?: string | null;
    /** Pistas extra del aviso (referencia, comercio, código). */
    hint?: Record<string, string | null>;
    /** PAY-07 · Talo: recibido, faltante (UNDERPAID) y excedente (OVERPAID), en pesos. */
    paid?: number | null;
    missing?: number;
    overpaid?: number;
    /** PAY-07: estado local de la devolución (null = no cambia) y su código / id. */
    refund?: "initiated" | "refunded" | "not_refunded" | "failed" | null;
    code?: string | null;
    /** PAY-07 · dLocal Go: ¿la firma V2-HMAC-SHA256 es válida? */
    signatureValid?: boolean;
    /** PAY-09 · MP: manifest exacto que se firma (doc "Validar origen"). */
    manifest?: string;
    /** PAY-09 · MP: motivo de decideMpSignature con secreto (null = firma válida). */
    signatureReason?: string | null;
  };
}

export interface LoadedFixture {
  provider: string;
  name: string;
  file: string;
  raw: string;
  data: Readonly<PaymentFixture>;
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>))
      deepFreeze(v);
  }
  return value;
}

/** Lee un fixture puntual: loadPaymentFixture("mp", "order-qr-approved"). */
export function loadPaymentFixture(
  provider: string,
  name: string,
): LoadedFixture {
  const file = join(PAYMENT_FIXTURES_DIR, provider, `${name}.json`);
  const raw = readFileSync(file, "utf8");
  const data = deepFreeze(JSON.parse(raw) as PaymentFixture);
  return { provider, name, file, raw, data };
}

/** Todos los fixtures, ordenados por proveedor y caso. */
export function loadAllPaymentFixtures(): LoadedFixture[] {
  const out: LoadedFixture[] = [];
  const providers = readdirSync(PAYMENT_FIXTURES_DIR)
    .filter((d) => statSync(join(PAYMENT_FIXTURES_DIR, d)).isDirectory())
    .sort();
  for (const provider of providers) {
    const names = readdirSync(join(PAYMENT_FIXTURES_DIR, provider))
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -".json".length))
      .sort();
    for (const name of names) out.push(loadPaymentFixture(provider, name));
  }
  return out;
}

// PAN: 13 a 19 dígitos seguidos (sin otro dígito pegado). CVV: la clave
// `security_code` (o `cvv`) con cualquier valor.
const PAN_RE = /(?<!\d)\d{13,19}(?!\d)/g;
const CVV_KEY_RE = /"(security_code|cvv|cvc)"\s*:/gi;

/** Devuelve los hallazgos de datos de tarjeta en el texto (vacío = limpio). */
export function findCardData(text: string): string[] {
  const hits: string[] = [];
  for (const m of text.matchAll(PAN_RE)) hits.push(`pan:${m[0].slice(0, 6)}…`);
  for (const m of text.matchAll(CVV_KEY_RE)) hits.push(`cvv:${m[1]}`);
  return hits;
}
