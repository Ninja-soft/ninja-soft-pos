// PAY-12 (ADR-287): "QR más rápido" en el resto de las Edges de cobro. Mismo
// patrón que mp_qr / mp_create_qr / pagos360 / modo_create_qr (ADR-048):
//   * auth y body en paralelo; membresía antes de leer la credencial;
//   * gating de plan + credencial (+ ambiente) en UNA ronda (Promise.all);
//   * id del intent generado en la Edge e insert en paralelo con el proveedor;
//   * header Server-Timing en todas las respuestas (edgeTimer).
// Y sin cambiar el contrato: la llamada al proveedor sigue después del gating
// y la respuesta de create conserva sus claves. Análisis con el AST de
// TypeScript (strings y comentarios no cuentan como código).
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const FUNCTIONS = path.resolve(__dirname, "..", "..", "supabase", "functions");

type Spec = {
  /** feature key del gating de create. */
  gate: string;
  /** Nombre de la llamada al proveedor en create (null = no hay: payway). */
  provider: string | null;
  /** Claves de la respuesta de create (en orden). */
  shape: string[];
  /** Helper de auth+membresía. */
  auth: "authenticateTenantUser" | "authMember";
};

const EDGES: Record<string, Spec> = {
  // PAY-12
  mobbex_create_qr: { gate: "mobbex", provider: "fetch", shape: ["intent_id", "init_point"], auth: "authenticateTenantUser" },
  getnet: { gate: "getnet", provider: "createGetnetCheckout", shape: ["intent_id", "init_point"], auth: "authenticateTenantUser" },
  nave: { gate: "nave", provider: "request", shape: ["intent_id", "init_point", "qr_data"], auth: "authMember" },
  gocuotas: { gate: "gocuotas", provider: "fetch", shape: ["intent_id", "init_point"], auth: "authenticateTenantUser" },
  directo: { gate: "directo", provider: "createOrder", shape: ["intent_id", "init_point"], auth: "authenticateTenantUser" },
  payway: { gate: "payway", provider: null, shape: ["intent_id", "init_point"], auth: "authenticateTenantUser" },
  // Referencia (ADR-048): ya seguían el patrón.
  modo_create_qr: { gate: "modo", provider: "createIntention", shape: ["intent_id", "init_point"], auth: "authenticateTenantUser" },
  pagos360: { gate: "pagos360", provider: "fetch", shape: ["intent_id", "init_point"], auth: "authenticateTenantUser" },
};

type Call = { name: string; pos: number; end: number; node: ts.CallExpression };

function parse(fn: string) {
  const file = path.join(FUNCTIONS, fn, "index.ts");
  const text = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const calls: Call[] = [];
  const strings: { value: string; pos: number }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const e = node.expression;
      const name = ts.isIdentifier(e)
        ? e.text
        : ts.isPropertyAccessExpression(e)
          ? `${ts.isIdentifier(e.expression) ? e.expression.text + "." : ""}${e.name.text}`
          : "";
      calls.push({ name, pos: node.getStart(sf), end: node.end, node });
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      strings.push({ value: node.text, pos: node.getStart(sf) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const named = (n: string) => calls.filter((c) => c.name === n || c.name.endsWith(`.${n}`));
  return { sf, text, calls, strings, named };
}

/** El bloque `if (action === "create") { ... }` (o todo el handler si no hay action). */
function createRange(p: ReturnType<typeof parse>): [number, number] {
  let range: [number, number] | null = null;
  const visit = (node: ts.Node) => {
    if (
      !range &&
      ts.isIfStatement(node) &&
      /^(action === "create"|isCreate( && env)?)$/.test(node.expression.getText(p.sf))
    ) {
      range = [node.getStart(p.sf), node.end];
    }
    ts.forEachChild(node, visit);
  };
  visit(p.sf);
  return range ?? [0, p.text.length];
}

const inRange = (pos: number, [a, b]: [number, number]) => pos >= a && pos < b;

describe("PAY-12 · patrón de latencia en las Edges de cobro", () => {
  for (const [fn, spec] of Object.entries(EDGES)) {
    describe(fn, () => {
      const p = parse(fn);
      const create = createRange(p);

      it("usa edgeTimer con su nombre y Server-Timing en el helper json", () => {
        expect(p.text).toMatch(/import \{ edgeTimer \} from "\.\.\/_shared\/timing\.ts"/);
        const timers = p.named("edgeTimer");
        expect(timers).toHaveLength(1);
        expect(timers[0]!.node.arguments[0]?.getText(p.sf)).toBe(`"${fn}"`);
        // Todas las respuestas JSON salen por el helper con timer.headers().
        expect(p.text).toMatch(/headers: \{ \.\.\.cors, \.\.\.timer\.headers\(\), "Content-Type": "application\/json" \}/);
        const plainJson = p.text.match(/headers: \{ \.\.\.cors, "Content-Type": "application\/json" \}/g) ?? [];
        expect(plainJson, "respuesta sin Server-Timing").toHaveLength(0);
        expect(p.named("timer.log").length).toBeGreaterThan(0);
      });

      it("auth y body en la misma ronda", () => {
        const first = p.named("Promise.all")[0];
        expect(first).toBeDefined();
        const body = first!.node.getText(p.sf);
        expect(body).toContain(`${spec.auth}(req`);
        expect(body).toContain("req.json()");
      });

      it("gating de plan en la misma ronda que la credencial, después de la membresía", () => {
        const member = p.named(spec.auth === "authMember" ? "authMember" : "requireTenantMember")[0];
        expect(member).toBeDefined();
        const rounds = p.named("Promise.all").filter((c) => {
          const t = c.node.getText(p.sf);
          return t.includes(`p_key: "${spec.gate}"`) || t.includes(`feature("${spec.gate}")`);
        });
        expect(rounds.length, "gating fuera de un Promise.all").toBeGreaterThan(0);
        const round = rounds[0]!;
        expect(round.pos).toBeGreaterThan(member!.pos);
        expect(round.node.getText(p.sf)).toMatch(/loadProviderSecret|loadGetnetSlot|loadNaveConnection|loadApiKeyScoped|loadCredsScoped|loadPagos360/);
      });

      it("la llamada al proveedor sale después del chequeo de gating", () => {
        const deny = p.strings.find((s) => s.value === "payment_method_not_allowed" && inRange(s.pos, create))
          ?? p.strings.find((s) => s.value === "payment_method_not_allowed");
        expect(deny).toBeDefined();
        if (!spec.provider) return;
        const prov = p.named(spec.provider).filter((c) => inRange(c.pos, create));
        expect(prov.length, `${spec.provider} en create`).toBeGreaterThan(0);
        for (const c of prov) expect(c.pos).toBeGreaterThan(deny!.pos);
      });

      it("id del intent generado en la Edge; el insert no bloquea al proveedor", () => {
        const uuid = p.named("crypto.randomUUID").filter((c) => inRange(c.pos, create));
        const ins = p.named("insertIntentWithScope").filter((c) => inRange(c.pos, create));
        expect(uuid.length).toBeGreaterThan(0);
        expect(ins.length).toBeGreaterThan(0);
        for (const i of ins) {
          expect(i.node.arguments[1]?.getText(p.sf)).toMatch(/\bid(:|,)/);
          expect(i.pos).toBeGreaterThan(uuid[0]!.pos);
        }
        if (!spec.provider) return;
        const prov = p.named(spec.provider).filter((c) => inRange(c.pos, create));
        // El insert arranca ANTES de esperar al proveedor y no se espera solo
        // (el último insert previo al proveedor: getnet tiene antes el del
        // checkout propio, que no llama a Getnet).
        const insert = ins.filter((i) => i.pos < prov[0]!.pos).at(-1)!;
        expect(insert).toBeDefined();
        expect(insert.pos).toBeLessThan(prov[0]!.pos);
        let parent: ts.Node = insert.node.parent;
        while (ts.isPropertyAccessExpression(parent) || ts.isCallExpression(parent)) parent = parent.parent;
        const awaitedAlone = ts.isAwaitExpression(parent) && !parent.getText(p.sf).includes(spec.provider);
        expect(awaitedAlone, "insert esperado antes del proveedor").toBe(false);
      });

      it("la respuesta de create conserva sus claves", () => {
        const shapes = p
          .named("json")
          .filter((c) => inRange(c.pos, create))
          .map((c) => c.node.arguments[0])
          .filter((a): a is ts.ObjectLiteralExpression => !!a && ts.isObjectLiteralExpression(a))
          .map((o) => o.properties.map((pr) => (pr.name && ts.isIdentifier(pr.name) ? pr.name.text : "?")))
          .filter((keys) => keys.includes("intent_id"));
        expect(shapes.length).toBeGreaterThan(0);
        for (const keys of shapes) expect(keys).toEqual(spec.shape);
      });
    });
  }

  it("getnet: las transiciones de intent (PAY-26) siguen intactas", () => {
    const { text } = parse("getnet");
    expect(text).toContain('import { canReceiveApproval, intentUpdateFrom, LATE_APPROVAL_FROM } from "../_shared/intentTransitions.ts"');
    expect(text).toContain('.in("status", intentUpdateFrom("getnet", d.status, "status"))');
    expect(text).toContain('.in("status", [...LATE_APPROVAL_FROM])');
    expect(text).toContain("if (!canReceiveApproval(row.status)) return local();");
  });

  it("getnet: token cacheado con reintento único ante 401 (create y status)", () => {
    const { text } = parse("getnet");
    expect(text.match(/cached: true \}/g)?.length).toBeGreaterThanOrEqual(4);
    expect(text.match(/forgetGetnetToken\(/g)).toHaveLength(2);
    expect(text).toContain("res.diag.http_status === 401 && auth.cached");
    expect(text).toContain("res.httpStatus === 401 && auth.cached");
  });

  it("nave: no usa el json de nave_server (sin Server-Timing)", () => {
    const { text } = parse("nave");
    expect(text).not.toMatch(/^\s+json,$/m);
    expect(text).toContain("return timed(ctx)");
  });
});
