// Importación de proveedores en XLSX (PLT-52 · H174) para el motor único
// (lib/import, ADR-078). Valida la CUIT (11 dígitos y dígito verificador) en
// el navegador y manda las filas a import_suppliers: el servidor cruza por CUIT
// y, si la fila no trae una CUIT ya cargada, por razón social entre los
// proveedores sin CUIT (migración 20270207250000). El padrón de ARCA no se
// consulta durante el import: se completa desde la ficha del proveedor.
import { z } from "zod";
import type { ImportDefinition, ImportField } from "@/lib/import/types";
import { normalizeHeader } from "@/lib/utils/xlsxImport";
import {
  SUPPLIER_IVA_LABEL,
  formatCuit,
  isValidCuit,
  normalizeCuit,
  type SupplierIvaCondition,
} from "@/lib/purchases/suppliers";

export interface SupplierImportRow {
  name: string | null;
  cuit: string | null;
  iva_condition: SupplierIvaCondition | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  payment_terms_days: number | null;
}

const IVA_CODES = Object.keys(SUPPLIER_IVA_LABEL) as SupplierIvaCondition[];

const IVA_BY_LABEL = new Map<string, SupplierIvaCondition>();
for (const code of IVA_CODES) {
  IVA_BY_LABEL.set(normalizeHeader(code), code);
  IVA_BY_LABEL.set(normalizeHeader(SUPPLIER_IVA_LABEL[code]), code);
}
for (const [alias, code] of [
  ["ri", "responsable_inscripto"],
  ["mono", "monotributo"],
  ["monotributo", "monotributo"],
  ["cf", "consumidor_final"],
  ["exterior", "exterior"],
] as const) {
  IVA_BY_LABEL.set(alias, code);
}

/** Texto del archivo → condición de IVA del proveedor (o null si no se reconoce). */
export function parseSupplierIva(v: string | null | undefined): SupplierIvaCondition | null {
  if (!v) return null;
  return IVA_BY_LABEL.get(normalizeHeader(v)) ?? null;
}

const fields = (): ImportField[] => [
  { header: "Razón social", key: "name", type: "text", aliases: ["name", "nombre", "proveedor", "razon social"], help: "Nombre o razón social. Obligatoria para crear un proveedor nuevo.", width: 30 },
  {
    header: "CUIT",
    key: "cuit",
    type: "text",
    aliases: ["cuit", "cuit proveedor", "documento"],
    help: "11 dígitos, con o sin guiones. Si ya hay un proveedor con esa CUIT, se actualiza.",
    width: 16,
    transform: (v: string | null) => {
      const t = (v ?? "").trim();
      if (t === "") return { value: null };
      return isValidCuit(t) ? { value: normalizeCuit(t) } : { error: `CUIT inválida ("${t}"): tiene que tener 11 dígitos y el dígito verificador correcto.` };
    },
  },
  {
    header: "Condición IVA",
    key: "iva_condition",
    type: "text",
    aliases: ["iva_condition", "condicion iva", "iva", "condicion frente al iva"],
    options: IVA_CODES.map((c) => SUPPLIER_IVA_LABEL[c]),
    help: "Responsable inscripto, Monotributista, Exento... Vacío al crear = Responsable inscripto.",
    width: 24,
    transform: (v: string | null) => {
      if (v == null || v === "") return { value: null };
      const code = parseSupplierIva(v);
      return code ? { value: code } : { error: `Condición de IVA no reconocida ("${v}").` };
    },
  },
  { header: "Email", key: "email", type: "text", aliases: ["email", "correo", "e-mail", "mail"], help: "Para mandarle órdenes de compra.", width: 26 },
  { header: "Teléfono", key: "phone", type: "text", aliases: ["phone", "tel", "telefono", "celular"], help: "Con código de área.", width: 16 },
  { header: "Dirección", key: "address", type: "text", aliases: ["address", "domicilio"], help: "Domicilio comercial.", width: 30 },
  {
    header: "Plazo de pago (días)",
    key: "payment_terms_days",
    type: "number",
    aliases: ["payment_terms_days", "plazo de pago", "plazo", "dias de pago"],
    cellType: "number",
    help: "Días para pagar sus facturas (0 = contado, máx. 365). Vacío al crear = 0.",
    transform: (v: number | null) =>
      v == null || (Number.isInteger(v) && v >= 0 && v <= 365)
        ? { value: v }
        : { error: "El plazo de pago tiene que ser un número entero de días entre 0 y 365." },
  },
];

export const supplierImportDefinition: ImportDefinition<SupplierImportRow> = {
  entity: "suppliers",
  rpc: "import_suppliers",
  title: "Proveedores",
  singular: "proveedor",
  plural: "proveedores",
  sheetName: "Proveedores",
  fileSlug: "proveedores",
  intro: "Cargá o actualizá tus proveedores con su CUIT, condición de IVA, contacto y plazo de pago. Los datos del padrón de ARCA se completan después desde la ficha de cada proveedor.",
  matchRule: "Si ya hay un proveedor con esa CUIT, se actualiza. Sin CUIT, se busca por razón social. Con una CUIT nueva, se busca por razón social entre los proveedores que todavía no tienen CUIT. Si no hay ninguno, se crea.",
  feature: "compras",
  fields,
  example: () => [
    { name: "Distribuidora Ejemplo SRL", cuit: "30-71234567-1", iva_condition: "Responsable inscripto", email: "ventas@ejemplo.com", phone: "3414000000", address: "Av. Pellegrini 1234, Rosario", payment_terms_days: 30 },
  ],
  schema: () =>
    z
      .object({
        name: z.string().max(200, "La razón social es demasiado larga (máx. 200).").nullable(),
        cuit: z.string().nullable(),
        email: z
          .string()
          .max(200, "El email es demasiado largo (máx. 200).")
          .nullable()
          .refine((v) => v == null || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()), (v) => ({ message: `Email inválido ("${v}").` })),
        phone: z.string().max(60, "El teléfono es demasiado largo (máx. 60).").nullable(),
        address: z.string().max(300, "La dirección es demasiado larga (máx. 300).").nullable(),
      })
      .passthrough()
      .superRefine((row, ctx) => {
        if (!row.name && !row.cuit) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["name"], message: "Poné la razón social o la CUIT." });
        }
      }),
  dedupeKey: "cuit",
  preview: [
    { header: "Razón social", cell: (r) => r.name ?? "" },
    { header: "CUIT", cell: (r) => (r.cuit ? formatCuit(r.cuit) : "") },
    { header: "IVA", cell: (r) => (r.iva_condition ? SUPPLIER_IVA_LABEL[r.iva_condition] : "") },
    { header: "Email", cell: (r) => r.email ?? "" },
    { header: "Plazo", cell: (r) => (r.payment_terms_days == null ? "" : `${r.payment_terms_days} días`), align: "right" },
  ],
  invalidate: [["suppliers"]],
};
