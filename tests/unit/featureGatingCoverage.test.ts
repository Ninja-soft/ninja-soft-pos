// SEC-47 · Guard estático: toda feature de plan no básica tiene gating
// server-side o está declarada en lib/saas/featureGatingExceptions.ts.
//
// Sin base de datos: lee supabase/migrations y supabase/functions como texto.
//   1. Catálogo: recorre las migraciones en orden y reproduce los
//      `insert into features (...) values ...` (con su `on conflict`) y los
//      `update features set is_basic = ... where key ...`. Queda el is_basic
//      vigente de cada key.
//   2. Referencias server-side a una key:
//      - `tenant_has_feature(_for)?(..., 'key')` en SQL o TS (sin comentarios);
//      - `rpc("tenant_has_feature_for", { ..., p_key: "key" })` en las Edges;
//      - helpers que delegan en tenant_has_feature_for (GATING_HELPERS); el
//        test verifica que su última definición lo siga haciendo;
//      - medios de pago: valores de la última `payment_method_plan_key`
//        (el trigger de payments llama tenant_has_feature_for con ella);
//      - logísticas: keys de `shipping_providers` mientras la última
//        `shipping_provider_plan_key` sea la identidad y `_shipping_feature_check`
//        llame tenant_has_feature_for con ella.
//
// Límite conocido: es estático. Una referencia en una migración vieja cuenta
// aunque una versión posterior de la función la haya sacado. La versión contra
// pg_proc/pg_policy corresponde al job `rls`.

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { FEATURE_GATING_EXCEPTIONS } from "@/lib/saas/featureGatingExceptions";

const ROOT = path.resolve(__dirname, "../..");
const MIGRATIONS = path.join(ROOT, "supabase/migrations");
const FUNCTIONS = path.join(ROOT, "supabase/functions");

/** Helpers SQL que reciben la key como argumento literal y la gatean. */
const GATING_HELPERS = ["trg_assert_tenant_feature", "_report_guard"] as const;

// ── Utilidades de parseo ─────────────────────────────────────────────────────

/** Saca los comentarios `--` de SQL respetando strings '...'. */
export function stripSqlComments(sql: string): string {
  let out = "";
  let inStr = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (inStr) {
      out += c;
      if (c === "'") {
        if (sql[i + 1] === "'") {
          out += "'";
          i++;
        } else inStr = false;
      }
      continue;
    }
    if (c === "'") {
      inStr = true;
      out += c;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    out += c;
  }
  return out;
}

/** Saca comentarios de TS (bloque y de línea; no toca `https://`). */
function stripTsComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");
}

/** Parsea tuplas `(a, 'b', (c))` desde `start`; devuelve valores sin comillas. */
function parseTuples(s: string, start: number): { tuples: string[][]; end: number } {
  const tuples: string[][] = [];
  let i = start;
  for (;;) {
    while (i < s.length && /[\s,]/.test(s[i] ?? "")) i++;
    if (s[i] !== "(") break;
    i++;
    const vals: string[] = [];
    let cur = "";
    let inStr = false;
    let depth = 0;
    for (; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (c === "'") {
          if (s[i + 1] === "'") {
            cur += "'";
            i++;
            continue;
          }
          inStr = false;
        } else cur += c;
        continue;
      }
      if (c === "'") {
        inStr = true;
        continue;
      }
      if (c === "(") depth++;
      if (c === ")") {
        if (depth === 0) {
          vals.push(cur.trim());
          i++;
          break;
        }
        depth--;
      }
      if (c === "," && depth === 0) {
        vals.push(cur.trim());
        cur = "";
        continue;
      }
      cur += c;
    }
    tuples.push(vals);
  }
  return { tuples, end: i };
}

/** Texto balanceado entre el `(` en `open` y su `)`. */
function balancedArgs(s: string, open: number): string {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return s.slice(open + 1, i);
  }
  return s.slice(open + 1);
}

export interface SourceFile {
  name: string;
  text: string;
}

/** Reproduce el catálogo `features` (key → is_basic) a partir de las migraciones en orden. */
export function collectFeatures(migrations: SourceFile[]): Map<string, boolean> {
  const feats = new Map<string, boolean>();
  for (const { text } of migrations) {
    const sql = stripSqlComments(text);
    const ins = /insert\s+into\s+(?:public\.)?features\s*\(([^)]*)\)\s*values/gi;
    let m: RegExpExecArray | null;
    while ((m = ins.exec(sql))) {
      const cols = (m[1] ?? "").split(",").map((c) => c.trim().toLowerCase());
      const ki = cols.indexOf("key");
      const bi = cols.indexOf("is_basic");
      const { tuples, end } = parseTuples(sql, ins.lastIndex);
      const semi = sql.indexOf(";", end);
      const tail = sql.slice(end, semi === -1 ? undefined : semi);
      const doUpdate = /on\s+conflict[\s\S]*do\s+update/i.test(tail);
      const upd = /is_basic\s*=\s*(excluded\.is_basic|true|false)/i.exec(tail)?.[1]?.toLowerCase();
      for (const t of tuples) {
        const key = t[ki];
        const basic = bi >= 0 && t[bi]?.toLowerCase() === "true";
        if (key === undefined) continue;
        if (!feats.has(key)) feats.set(key, basic);
        else if (doUpdate && upd) feats.set(key, upd === "excluded.is_basic" ? basic : upd === "true");
      }
    }
    const up =
      /update\s+(?:public\.)?features\s+set\s+([\s\S]*?)\s+where\s+key\s*(?:=\s*'([^']+)'|in\s*\(([^)]*)\))/gi;
    while ((m = up.exec(sql))) {
      const b = /is_basic\s*=\s*(true|false)/i.exec(m[1] ?? "");
      if (!b) continue;
      const keys = m[2] ? [m[2]] : (m[3] ?? "").split(",").map((k) => k.trim().replace(/'/g, ""));
      for (const k of keys) if (feats.has(k)) feats.set(k, (b[1] ?? "").toLowerCase() === "true");
    }
  }
  return feats;
}

/** Cuerpo de la última definición de una función SQL (o null). */
function lastFunctionBody(migrations: SourceFile[], fn: string): string | null {
  let body: string | null = null;
  const re = new RegExp(`create\\s+(?:or\\s+replace\\s+)?function\\s+(?:public\\.)?${fn}\\s*\\(`, "gi");
  for (const { text } of migrations) {
    const sql = stripSqlComments(text);
    let m: RegExpExecArray | null;
    while ((m = re.exec(sql))) {
      const asIdx = sql.slice(m.index).search(/\bas\s+(\$[a-z_]*\$)/i);
      if (asIdx === -1) continue;
      const from = m.index + asIdx;
      const tag = /\bas\s+(\$[a-z_]*\$)/i.exec(sql.slice(from))?.[1] ?? "$$";
      const open = sql.indexOf(tag, from) + tag.length;
      const close = sql.indexOf(tag, open);
      body = sql.slice(open, close === -1 ? undefined : close);
    }
  }
  return body;
}

export interface ServerRefs {
  keys: Set<string>;
  /** Problemas de los mecanismos indirectos (helpers / mapeos que dejaron de gatear). */
  problems: string[];
}

/** Junta las keys con referencia server-side en migraciones y Edge Functions. */
export function collectServerRefs(migrations: SourceFile[], functions: SourceFile[]): ServerRefs {
  const keys = new Set<string>();
  const problems: string[] = [];
  const sources = [
    ...migrations.map((f) => stripSqlComments(f.text)),
    ...functions.map((f) => stripTsComments(f.text)),
  ];
  const quoted = /['"]([a-z0-9_]+)['"]/g;

  const directCall = /tenant_has_feature(?:_for)?\s*\(/g;
  const edgeRpc = /["']tenant_has_feature(?:_for)?["']\s*,\s*\{([^}]*)\}/g;
  const helperCall = new RegExp(`\\b(${GATING_HELPERS.join("|")})\\s*\\(`, "g");
  for (const s of sources) {
    let m: RegExpExecArray | null;
    while ((m = directCall.exec(s))) {
      for (const q of balancedArgs(s, m.index + m[0].length - 1).matchAll(quoted)) keys.add(q[1]!);
    }
    while ((m = edgeRpc.exec(s))) {
      for (const q of (m[1] ?? "").matchAll(/p_key\s*:\s*['"]([a-z0-9_]+)['"]/g)) keys.add(q[1]!);
    }
    while ((m = helperCall.exec(s))) {
      for (const q of balancedArgs(s, m.index + m[0].length - 1).matchAll(quoted)) keys.add(q[1]!);
    }
  }

  for (const h of GATING_HELPERS) {
    const body = lastFunctionBody(migrations, h);
    if (!body || !/tenant_has_feature_for\s*\(/.test(body))
      problems.push(`el helper ${h} ya no llama tenant_has_feature_for`);
  }

  // Medios de pago: payment_method_plan_key + un tenant_has_feature_for(..., payment_method_plan_key(...)).
  const pmk = lastFunctionBody(migrations, "payment_method_plan_key");
  const pmkUsed = sources.some((s) => /tenant_has_feature_for\s*\([^;]*payment_method_plan_key\s*\(/.test(s));
  if (!pmk || !pmkUsed) problems.push("payment_method_plan_key no existe o nadie gatea con ella");
  else for (const q of pmk.matchAll(/then\s+'([a-z0-9_]+)'/g)) keys.add(q[1]!);

  // Logísticas: shipping_provider_plan_key identidad + _shipping_feature_check que gatea con ella.
  const spk = lastFunctionBody(migrations, "shipping_provider_plan_key");
  const sfc = lastFunctionBody(migrations, "_shipping_feature_check");
  if (spk || sfc) {
    const identity = !!spk && /else\s+p_key\b/.test(spk);
    const gated = !!sfc && /shipping_provider_plan_key\s*\(/.test(sfc) && /tenant_has_feature_for\s*\(/.test(sfc);
    if (!identity || !gated) problems.push("shipping_provider_plan_key dejó de ser la identidad o _shipping_feature_check no gatea");
    else {
      for (const { text } of migrations) {
        const sql = stripSqlComments(text);
        const ins = /insert\s+into\s+(?:public\.)?shipping_providers\s*\(([^)]*)\)\s*values/gi;
        let m: RegExpExecArray | null;
        while ((m = ins.exec(sql))) {
          const ki = (m[1] ?? "").split(",").map((c) => c.trim().toLowerCase()).indexOf("key");
          for (const t of parseTuples(sql, ins.lastIndex).tuples) { const k = t[ki]; if (k && k !== "simulador") keys.add(k); };
        }
      }
    }
  }
  return { keys, problems };
}

/** Keys no básicas sin gating server-side ni excepción declarada. */
export function ungatedFeatures(
  features: Map<string, boolean>,
  refs: Set<string>,
  exceptions: Readonly<Record<string, unknown>>,
): string[] {
  return [...features]
    .filter(([key, basic]) => !basic && !refs.has(key) && !(key in exceptions))
    .map(([key]) => key)
    .sort();
}

// ── Lectura del repo ─────────────────────────────────────────────────────────

function readDir(dir: string, ext: RegExp): SourceFile[] {
  const out: SourceFile[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (ext.test(e.name)) out.push({ name: path.relative(ROOT, p), text: fs.readFileSync(p, "utf8") });
    }
  };
  walk(dir);
  return out;
}

const migrations = readDir(MIGRATIONS, /\.sql$/);
const functions = readDir(FUNCTIONS, /\.ts$/);
const features = collectFeatures(migrations);
const refs = collectServerRefs(migrations, functions);

describe("SEC-47 · cobertura de gating server-side de features de plan", () => {
  it("lee el catálogo de features de las migraciones", () => {
    // Si esto cae, cambió la forma de los inserts y el parser dejó de verlos.
    expect(features.size).toBeGreaterThan(100);
    expect(features.get("pos")).toBe(true);
    expect(features.get("promociones")).toBe(false);
    expect(features.get("panel_dueno")).toBe(true); // reclasificada a BASE por update (ADR-026)
  });

  it("los mecanismos indirectos de gating siguen gateando", () => {
    expect(refs.problems).toEqual([]);
  });

  it("toda feature no básica tiene gating server-side o excepción declarada", () => {
    const missing = ungatedFeatures(features, refs.keys, FEATURE_GATING_EXCEPTIONS);
    expect(
      missing,
      `Features de plan sin tenant_has_feature_for en el servidor: ${missing.join(", ")}. ` +
        "Gatealas en el trigger/RPC/policy/Edge que escribe el dato (CLAUDE.md §6) o, si es un servicio, " +
        "un add-on o deuda reconocida, declarala con motivo en lib/saas/featureGatingExceptions.ts.",
    ).toEqual([]);
  });

  it("la lista de excepciones no tiene entradas obsoletas", () => {
    for (const [key, e] of Object.entries(FEATURE_GATING_EXCEPTIONS)) {
      expect(features.has(key), `${key}: no existe en features`).toBe(true);
      expect(features.get(key), `${key}: es básica, no necesita excepción`).toBe(false);
      expect(refs.keys.has(key), `${key}: ya tiene gating server-side, sacala de las excepciones`).toBe(false);
      expect(e.reason.trim().length, `${key}: falta el motivo`).toBeGreaterThan(10);
      if (e.kind === "deuda") expect(e.todo?.trim(), `${key}: una deuda necesita su TODO`).toBeTruthy();
    }
  });
});

describe("SEC-47 · el guard detecta una feature nueva sin gating", () => {
  const base: SourceFile[] = [
    {
      name: "0001.sql",
      text: `-- comentario con tenant_has_feature_for(t, 'nueva_sin_gating')
insert into features (key, label, description, grupo, is_basic, sort) values
  ('nueva_sin_gating', 'Nueva', 'Hace algo (con, comas)', 'ventas', false, 1),
  ('nueva_gateada', 'Otra', 'It''s ok', 'ventas', false, 2),
  ('basica', 'Básica', 'x', 'ventas', false, 3)
on conflict (key) do nothing;
update features set is_basic = true where key in ('basica');
create or replace function f() returns void language plpgsql as $$
begin
  if not tenant_has_feature_for(v_tenant, 'nueva_gateada') then raise exception 'x'; end if;
end;
$$;`,
    },
  ];

  it("marca la que sólo tiene el comentario y respeta el update a básica", () => {
    const f = collectFeatures(base);
    expect(f.get("basica")).toBe(true);
    const r = collectServerRefs(base, []);
    expect(ungatedFeatures(f, r.keys, {})).toEqual(["nueva_sin_gating"]);
  });

  it("una Edge con rpc(tenant_has_feature_for, { p_key }) cuenta como gating", () => {
    const edge: SourceFile = {
      name: "fn/index.ts",
      text: `const { data } = await admin.rpc("tenant_has_feature_for", { p_tenant: t, p_key: "nueva_sin_gating" });`,
    };
    const r = collectServerRefs(base, [edge]);
    expect(ungatedFeatures(collectFeatures(base), r.keys, {})).toEqual([]);
  });

  it("una excepción declarada la deja pasar", () => {
    const r = collectServerRefs(base, []);
    expect(
      ungatedFeatures(collectFeatures(base), r.keys, { nueva_sin_gating: { kind: "deuda" } }),
    ).toEqual([]);
  });
});
