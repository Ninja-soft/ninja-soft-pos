// @vitest-environment node
// SEC-20 (ADR-266): la migración 20270208200000 consolida las policies
// PERMISSIVE que el advisor `multiple_permissive_policies` marcaba en 13
// tablas. Cada expresión nueva tiene que ser exactamente la de la última
// definición de las policies que reemplaza (o su OR), leída de las
// migraciones anteriores.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "..", "..", "supabase", "migrations");
const MIG = "20270208200000_sec20_policies_consolidadas.sql";
const read = (f: string) =>
  readFileSync(join(DIR, f), "utf8").replace(/\r\n/g, "\n");

type Policy = {
  name: string;
  table: string;
  file: string;
  restrictive: boolean;
  cmd: string;
  to: string | null;
  using: string | null;
  check: string | null;
};

// Sentencias de primer nivel sin comentarios. Respeta '...' y $tag$...$tag$:
// lo que va dentro de un DO o de una función no se toma como policy.
function statements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "'") {
      const end = sql.indexOf("'", i + 1);
      cur += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === "$") {
      const m = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        cur += sql.slice(i, end + m[0].length);
        i = end + m[0].length;
        continue;
      }
    }
    if (ch === ";") {
      out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Contenido del primer "(...)" balanceado que arranca en `from`.
function group(s: string, from: number): { body: string; end: number } {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'") {
      i = s.indexOf("'", i + 1);
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") {
      depth--;
      if (depth === 0) return { body: s.slice(from + 1, i), end: i + 1 };
    }
  }
  throw new Error(`paréntesis sin cerrar: ${s.slice(0, 80)}`);
}

function parsePolicy(stmt: string, file: string): Policy | null {
  const head = /^create\s+policy\s+"?(\w+)"?\s+on\s+(?:public\.)?(\w+)/i.exec(
    stmt,
  );
  if (!head) return null;
  const lower = stmt.toLowerCase();
  const u = /\busing\s*\(/.exec(lower);
  let using: string | null = null;
  let rest = 0;
  if (u) {
    const g = group(stmt, u.index + u[0].length - 1);
    using = g.body;
    rest = g.end;
  }
  const c = /\bwith\s+check\s*\(/.exec(lower.slice(rest));
  const check = c ? group(stmt, rest + c.index + c[0].length - 1).body : null;
  const pre = lower.slice(0, u ? u.index : c ? rest + c.index : lower.length);
  return {
    name: head[1]!,
    table: head[2]!,
    file,
    restrictive: /\bas\s+restrictive\b/.test(pre),
    cmd: (
      /\bfor\s+(all|select|insert|update|delete)\b/.exec(pre)?.[1] ?? "all"
    ).toUpperCase(),
    to: /\bto\s+(\w+)/.exec(pre)?.[1] ?? null,
    using,
    check,
  };
}

// Última definición de cada policy en las migraciones anteriores a SEC-20.
const files = readdirSync(DIR)
  .filter((f) => f.endsWith(".sql") && f < MIG)
  .sort();
const latest = new Map<string, Policy>();
for (const f of files) {
  for (const st of statements(read(f))) {
    const p = parsePolicy(st, f);
    if (p) latest.set(`${p.table}.${p.name}`, p);
  }
}
const mineStmts = statements(read(MIG));
const mine = new Map<string, Policy>();
for (const st of mineStmts) {
  const p = parsePolicy(st, MIG);
  if (p) mine.set(`${p.table}.${p.name}`, p);
}
const old = (k: string): Policy => {
  const p = latest.get(k);
  if (!p) throw new Error(`no encontré ${k} en las migraciones`);
  return p;
};
const neu = (k: string): Policy => {
  const p = mine.get(k);
  if (!p) throw new Error(`SEC-20 no crea ${k}`);
  return p;
};

// Las migraciones 20261106200000 y 20261108500000 envolvieron en pg_policies
// current_tenant_id() (y demás llamadas sin argumentos) en "(select ...)".
// Se normalizan los dos lados igual: sin envolver, sin "public.", minúsculas
// y espacios colapsados.
const FNS = [
  "current_tenant_id",
  "auth.uid",
  "internal_scope",
  "is_tenant_manager",
  "platform_staff_billing_role",
];
function norm(e: string | null): string | null {
  if (e === null) return null;
  let s = e
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\bpublic\./g, "");
  for (const fn of FNS) {
    const esc = fn.replace(".", "\\.");
    s = s.replace(
      new RegExp(`\\(\\s*select\\s+${esc}\\(\\)\\s*\\)`, "g"),
      `${fn}()`,
    );
  }
  return s.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();
}
const or = (a: string | null, b: string | null) =>
  `(${norm(a)}) or (${norm(b)})`;

const SPLIT = [
  "coupons",
  "delivery_zones",
  "menu_windows",
  "menus",
  "product_menus",
];
const MERGED = [
  "tenant_billing_terms",
  "platform_charges",
  "platform_charge_lines",
  "platform_billing_mode_changes",
  "platform_transfer_reports",
  "platform_documents",
  "platform_document_lines",
];

describe("migración SEC-20", () => {
  it("las fuentes se leen de las migraciones (parser)", () => {
    expect(old("coupons.coupons_write").file).toBe(
      "20260609310000_coupons.sql",
    );
    expect(old("appointments.appointments_staff_own_select").file).toBe(
      "20260608640000_perf_appointments_rls_initplan.sql",
    );
    expect(old("platform_documents.platform_documents_owner").file).toBe(
      "20270207160000_fis048_platform_documents.sql",
    );
    expect(mine.size).toBe(SPLIT.length * 3 + MERGED.length + 1);
  });

  it.each(SPLIT)(
    "%s: <t>_write FOR ALL pasa a insert/update/delete con el mismo predicado",
    (t) => {
      const w = old(`${t}.${t}_write`);
      const s = old(`${t}.${t}_select`);
      expect(w.cmd).toBe("ALL");
      expect(w.restrictive).toBe(false);
      expect(w.using).not.toBeNull();
      expect(w.check).not.toBeNull();
      // La lectura que se pierde (write.using) ya estaba contenida en <t>_select:
      // write.using = select.using AND (dueño o encargado).
      expect(norm(w.using)!.startsWith(`${norm(s.using)} and exists`)).toBe(
        true,
      );
      expect(mineStmts).toContain(
        `drop policy if exists ${t}_write on public.${t}`,
      );
      expect(mine.has(`${t}.${t}_select`)).toBe(false);

      const ins = neu(`${t}.${t}_insert`);
      const upd = neu(`${t}.${t}_update`);
      const del = neu(`${t}.${t}_delete`);
      for (const p of [ins, upd, del]) {
        expect(p.restrictive).toBe(false);
        expect(p.to).toBe(w.to);
      }
      expect([ins.cmd, upd.cmd, del.cmd]).toEqual([
        "INSERT",
        "UPDATE",
        "DELETE",
      ]);
      expect(ins.using).toBeNull();
      expect(norm(ins.check)).toBe(norm(w.check));
      expect(norm(upd.using)).toBe(norm(w.using));
      expect(norm(upd.check)).toBe(norm(w.check));
      expect(norm(del.using)).toBe(norm(w.using));
      expect(del.check).toBeNull();
    },
  );

  it.each(MERGED)("%s: <t>_select = <t>_staff OR <t>_owner", (t) => {
    const staff = old(`${t}.${t}_staff`);
    const owner = old(`${t}.${t}_owner`);
    for (const p of [staff, owner]) {
      expect(p.cmd).toBe("SELECT");
      expect(p.to).toBe("authenticated");
      expect(p.restrictive).toBe(false);
      expect(p.check).toBeNull();
    }
    const m = neu(`${t}.${t}_select`);
    expect(m.cmd).toBe("SELECT");
    expect(m.to).toBe("authenticated");
    expect(m.restrictive).toBe(false);
    expect(m.check).toBeNull();
    expect(norm(m.using)).toBe(or(staff.using, owner.using));
    expect(mineStmts).toContain(
      `drop policy if exists ${t}_staff on public.${t}`,
    );
    expect(mineStmts).toContain(
      `drop policy if exists ${t}_owner on public.${t}`,
    );
  });

  it("appointments_staff_own_select: misma expresión, otra vez RESTRICTIVE", () => {
    const o = old("appointments.appointments_staff_own_select");
    const first = statements(read("20260608550000_commissions_tips.sql"))
      .map((s) => parsePolicy(s, "h39"))
      .find((p) => p?.name === "appointments_staff_own_select");
    // H39 la creó restrictiva; la reescritura de perf la dejó permissive.
    expect(first?.restrictive).toBe(true);
    expect(o.restrictive).toBe(false);
    const m = neu("appointments.appointments_staff_own_select");
    expect(m.restrictive).toBe(true);
    expect(m.cmd).toBe("SELECT");
    expect(m.to).toBe("authenticated");
    expect(norm(m.using)).toBe(norm(o.using));
    // appointments_tenant_isolation no cambia: sigue siendo la única permissive.
    expect(mine.has("appointments.appointments_tenant_isolation")).toBe(false);
  });

  it("todas las expresiones nuevas son initplan y ninguna usa is_internal()", () => {
    for (const p of mine.values()) {
      for (const e of [p.using, p.check]) {
        if (!e) continue;
        expect(e).not.toMatch(/is_internal\(\)/);
        for (const fn of FNS) {
          const bare = e.replace(
            new RegExp(`\\(select ${fn.replace(".", "\\.")}\\(\\)\\)`, "g"),
            "",
          );
          expect(bare, `${p.name}: ${fn}() sin "(select ...)"`).not.toContain(
            `${fn}(`,
          );
        }
      }
    }
  });

  it("guardarraíl de catálogo sólo para service_role", () => {
    const sql = read(MIG);
    expect(sql).toMatch(
      /create or replace function public\.rls_multiple_permissive_policies\(\)/,
    );
    expect(sql).toMatch(/security definer\s+set search_path = ''/);
    expect(sql).toContain(
      "revoke all on function public.rls_multiple_permissive_policies() from public, anon, authenticated;",
    );
    expect(sql).toContain(
      "grant execute on function public.rls_multiple_permissive_policies() to service_role;",
    );
  });
});
