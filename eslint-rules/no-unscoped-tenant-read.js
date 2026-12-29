/**
 * Regla local `no-unscoped-tenant-read` (H118, PLT-37).
 *
 * Avisa cuando el panel del negocio lee una tabla que tiene `tenant_id` sin
 * filtrar por el negocio activo:
 *
 *   supabase.from("pos_settings").select("*")              // warning
 *   supabase.from("pos_settings").select("*").eq("tenant_id", tenantId) // ok
 *   tenantScoped(supabase.from("pos_settings").select("*"), tenantId) // ok
 *
 * La RLS es la barrera real (ADR-052, `internal_scope()`); esto es defensa en
 * profundidad: el staff interno no mezcla negocios, un `.maybeSingle()` no se
 * rompe con varias filas y la caché por negocio (ADR-152) queda bien armada.
 *
 * Cuenta como filtro, en la misma cadena o sobre la variable que guarda la
 * consulta: `.eq("tenant_id", …)`, `.match({ tenant_id: … })` y
 * `.filter("tenant_id", "eq", …)`.
 *
 * La lista de tablas sale de `types/database.ts` (Row con `tenant_id` no nulo). Para
 * los tests se puede pasar `{ tables: [...] }` como opción.
 *
 * Corre con `pnpm lint:tenant` (parte de `pnpm lint`): ESLint propio con
 * `eslint-rules/tenant-reads.json` sobre `app/(app)` y `modules/`, aparte de
 * `next lint` (que no mira `modules/` y no conoce la regla en `next build`).
 * Va con `--no-inline-config`: los `eslint-disable` de otras reglas no se
 * resuelven acá. Es un warning: no frena el CI.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const DATABASE_TYPES = path.join(__dirname, "..", "types", "database.ts");

/** Tablas de `public` cuyo Row tiene `tenant_id`, leídas de types/database.ts. */
function tenantTablesFromTypes(source) {
  const start = source.indexOf("    Tables: {");
  const end = source.indexOf("    Views: {", start);
  if (start < 0 || end < 0) return [];
  const block = source.slice(start, end);
  const tables = [];
  const re = /^ {6}([a-z0-9_]+): \{\n {8}Row: \{\n([\s\S]*?)\n {8}\}/gm;
  let m;
  while ((m = re.exec(block))) {
    // `tenant_id: string | null` (plans, system_emails, audit_logs) mezcla filas
    // globales con las del negocio: leerlas sin filtro puede ser legítimo.
    if (/^ {10}tenant_id: string$/m.test(m[2])) tables.push(m[1]);
  }
  return tables;
}

let cachedTables = null;
function defaultTables() {
  if (!cachedTables) {
    try {
      cachedTables = new Set(tenantTablesFromTypes(fs.readFileSync(DATABASE_TYPES, "utf8")));
    } catch {
      cachedTables = new Set();
    }
  }
  return cachedTables;
}

const WRITES = new Set(["insert", "update", "upsert", "delete"]);

function stringValue(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

function methodName(callee) {
  if (callee.type !== "MemberExpression" || callee.computed) return null;
  return callee.property.type === "Identifier" ? callee.property.name : null;
}

/** ¿Esta llamada (`.eq`, `.match`, `.filter`) filtra por tenant_id? */
function isTenantFilter(call) {
  const name = methodName(call.callee);
  const [first] = call.arguments;
  if (name === "eq" || name === "filter") return stringValue(first) === "tenant_id";
  if (name === "match" && first && first.type === "ObjectExpression") {
    return first.properties.some(
      (p) =>
        p.type === "Property" &&
        ((p.key.type === "Identifier" && p.key.name === "tenant_id") || stringValue(p.key) === "tenant_id"),
    );
  }
  return false;
}

/**
 * Sube por la cadena `x.a().b().c()` desde `node` y devuelve los métodos
 * llamados y el nodo más externo de la cadena (sin contar `await`).
 */
function walkChain(node) {
  const calls = [];
  let cur = node;
  for (;;) {
    const parent = cur.parent;
    if (
      parent &&
      parent.type === "MemberExpression" &&
      parent.object === cur &&
      parent.parent &&
      parent.parent.type === "CallExpression" &&
      parent.parent.callee === parent
    ) {
      calls.push(parent.parent);
      cur = parent.parent;
      continue;
    }
    // `(q as X).eq(...)`, `q!.eq(...)`
    if (parent && (parent.type === "TSAsExpression" || parent.type === "TSNonNullExpression")) {
      cur = parent;
      continue;
    }
    break;
  }
  return { calls, outer: cur };
}

/** Identificador al que se asigna la consulta (`const q = …` o `q = …`). */
function assignedIdentifier(outer) {
  let n = outer;
  while (n.parent && (n.parent.type === "AwaitExpression" || n.parent.type === "TSAsExpression")) n = n.parent;
  const p = n.parent;
  if (p && p.type === "VariableDeclarator" && p.init === n && p.id.type === "Identifier") return p.id;
  if (p && p.type === "AssignmentExpression" && p.right === n && p.left.type === "Identifier") return p.left;
  return null;
}

/** `tenantScoped(<consulta>, tenantId)` (lib/supabase/tenantScoped.ts). */
function wrappedInTenantScoped(outer) {
  const p = outer.parent;
  return Boolean(
    p &&
      p.type === "CallExpression" &&
      p.arguments[0] === outer &&
      ((p.callee.type === "Identifier" && p.callee.name === "tenantScoped") ||
        (p.callee.type === "MemberExpression" && !p.callee.computed && p.callee.property.name === "tenantScoped")),
  );
}

function findVariable(scope, name) {
  for (let s = scope; s; s = s.upper) {
    const v = s.set.get(name);
    if (v) return v;
  }
  return null;
}

module.exports = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Lecturas del panel del negocio sobre tablas con tenant_id deben filtrar por el negocio activo (.eq('tenant_id', …) o tenantScoped()).",
    },
    schema: [
      {
        type: "object",
        properties: { tables: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
    messages: {
      unscoped:
        "Lectura de '{{table}}' sin filtro por negocio: agregá .eq(\"tenant_id\", tenantId) o usá tenantScoped() (H118). La RLS es la barrera, esto evita mezclar negocios del staff interno.",
    },
  },

  create(context) {
    const opts = context.options[0] || {};
    const tables = opts.tables ? new Set(opts.tables) : defaultTables();
    const sourceCode = context.sourceCode || context.getSourceCode();

    function variableIsFiltered(id, node) {
      const scope = sourceCode.getScope ? sourceCode.getScope(node) : context.getScope();
      const variable = findVariable(scope, id.name);
      if (!variable) return false;
      return variable.references.some((ref) => {
        if (ref.identifier === id) return false;
        // `q = q.order(…)` y después `q.eq("tenant_id", …)` cuentan igual.
        return walkChain(ref.identifier).calls.some(isTenantFilter);
      });
    }

    return {
      CallExpression(node) {
        if (methodName(node.callee) !== "from") return;
        const obj = node.callee.object;
        // supabase.storage.from("bucket") no es una tabla.
        if (obj.type === "MemberExpression" && !obj.computed && obj.property.name === "storage") return;
        const table = stringValue(node.arguments[0]);
        if (!table || !tables.has(table)) return;

        const { calls, outer } = walkChain(node);
        const methods = calls.map((c) => methodName(c.callee));
        if (!methods.includes("select")) return;
        // insert/update/upsert/delete(...).select() devuelve lo escrito: no es una lectura.
        if (methods.some((m) => WRITES.has(m))) return;
        if (calls.some(isTenantFilter)) return;
        if (wrappedInTenantScoped(outer)) return;

        const id = assignedIdentifier(outer);
        if (id && variableIsFiltered(id, node)) return;

        context.report({ node, messageId: "unscoped", data: { table } });
      },
    };
  },

  // Exportado para el test de sincronía con types/database.ts.
  tenantTablesFromTypes,
};
