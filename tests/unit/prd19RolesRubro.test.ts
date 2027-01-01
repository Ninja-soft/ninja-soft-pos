// PRD-19 · H35 · ADR-314 — Roles mínimos por rubro en los presets.
// La semilla de la RPC apply_industry_preset_roles (JSON en la migración) es la
// misma que PRESET_ROLE_DEFS / PRESET_ROLES de modules/onboarding/presets.ts, y
// cada rol sugerido usa sólo permisos del catálogo, de nivel Cajero, sin escalar.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  PRESETS,
  PRESET_ROLES,
  PRESET_ROLE_DEFS,
  suggestedRolesFor,
  type PresetRoleKey,
} from "@/modules/onboarding/presets";
import {
  CAPABILITY_BY_KEY,
  ROLE_COLORS,
  ROLE_ICONS,
  SYSTEM_ROLES,
  SYSTEM_ROLE_BY_KEY,
  normalizeCapabilities,
} from "@/lib/permissions/capabilities";

const MIG_DIR = join(process.cwd(), "supabase", "migrations");
const MIG_FILE = "20270215120000_prd19_roles_rubro.sql";
const MIG = readFileSync(join(MIG_DIR, MIG_FILE), "utf8");

function sqlSeed(): { roles: Record<string, Record<string, unknown>>; presets: Record<string, string[]> } {
  const m = MIG.match(/\$json\$([\s\S]*?)\$json\$/);
  if (!m) throw new Error("no encontré la semilla $json$ en la migración");
  return JSON.parse(m[1] ?? "");
}

describe("PRD-19 · roles sugeridos por rubro", () => {
  it("la semilla del SQL es igual a la de presets.ts", () => {
    const seed = sqlSeed();
    expect(seed.roles).toEqual(JSON.parse(JSON.stringify(PRESET_ROLE_DEFS)));
    expect(seed.presets).toEqual(PRESET_ROLES);
  });

  it("todo preset del wizard tiene su entrada (aunque sea vacía)", () => {
    expect(Object.keys(PRESET_ROLES).sort()).toEqual(PRESETS.map((p) => p.key).sort());
  });

  it("los rubros de la tarjeta sugieren sus roles", () => {
    const names = (k: keyof typeof PRESET_ROLES) => suggestedRolesFor(k).map((r) => r.def.name);
    expect(names("peluqueria")).toEqual(["Profesional"]);
    expect(names("restaurante")).toEqual(["Mozo", "Cocina"]);
    expect(names("retail")).toEqual(["Cajero", "Repositor"]);
    expect(names("heladeria")).toEqual([]);
  });

  it.each(Object.entries(PRESET_ROLE_DEFS))("%s usa permisos del catálogo, nivel Cajero y ya normalizados", (_k, def) => {
    expect(def.base).toBe("cashier");
    expect(ROLE_COLORS).toContain(def.color);
    expect(ROLE_ICONS).toContain(def.icon);
    for (const c of def.capabilities) expect(CAPABILITY_BY_KEY.has(c), c).toBe(true);
    // Normalizar (dependencias + lo que permite el nivel) no cambia nada: lo que
    // se muestra es exactamente lo que la base guarda.
    expect(normalizeCapabilities(def.capabilities, "cashier")).toEqual(def.capabilities);
    expect(def.name.length).toBeLessThanOrEqual(40);
    expect(def.description.length).toBeLessThanOrEqual(200);
  });

  it("no escala: ningún rol sugerido tiene más de lo que permite Cajero ni permisos de dueño o encargado", () => {
    for (const def of Object.values(PRESET_ROLE_DEFS)) {
      for (const c of def.capabilities) {
        expect(CAPABILITY_BY_KEY.get(c)!.minBase, c).not.toMatch(/owner|manager/);
      }
      expect(def.capabilities).not.toContain("sales.void");
      expect(def.capabilities).not.toContain("cash.movements");
    }
  });

  it("sólo el rol marcado system coincide con un rol de sistema (los demás no chocan de nombre)", () => {
    const systemNames = new Set(SYSTEM_ROLES.map((r) => r.name.toLowerCase()));
    for (const [k, def] of Object.entries(PRESET_ROLE_DEFS) as [PresetRoleKey, (typeof PRESET_ROLE_DEFS)[PresetRoleKey]][]) {
      if (def.system) {
        expect(SYSTEM_ROLE_BY_KEY.get(def.system)!.name, k).toBe(def.name);
      } else {
        expect(systemNames.has(def.name.toLowerCase()), k).toBe(false);
      }
    }
  });
});

describe("PRD-19 · migración", () => {
  it("RPC SECURITY DEFINER con search_path, sólo authenticated", () => {
    expect(MIG).toMatch(/create or replace function apply_industry_preset_roles\(\s*p_preset text,\s*p_roles\s+text\[\] default null\s*\)/);
    expect(MIG).toMatch(/security definer\s+set search_path = public, pg_temp/);
    expect(MIG).toMatch(/revoke execute on function apply_industry_preset_roles\(text, text\[\]\) from public, anon;/);
    expect(MIG).toMatch(/grant\s+execute on function apply_industry_preset_roles\(text, text\[\]\) to authenticated;/);
  });

  it("sólo el dueño, gateada por roles_permisos, crea por permission_role_save y audita", () => {
    expect(MIG).toMatch(/v_tenant\s+uuid := _perm_owner_tenant\(\);/);
    expect(MIG).toMatch(/tenant_has_feature_for\(v_tenant, 'roles_permisos'\)/);
    // Sin la feature devuelve available=false antes de crear nada.
    const gate = MIG.indexOf("'available', false");
    const save = MIG.indexOf("permission_role_save(");
    expect(gate).toBeGreaterThan(0);
    expect(save).toBeGreaterThan(gate);
    expect(MIG).toMatch(/'industry_preset_roles_applied'/);
    // No asigna el rol a nadie.
    expect(MIG).not.toMatch(/update tenant_users/);
    expect(MIG).not.toMatch(/permission_assign_role/);
  });

  it("no recrea ninguna función existente (apply_industry_preset queda igual)", () => {
    const defs = [...MIG.matchAll(/create or replace function\s+(?:public\.)?([a-z_0-9]+)\s*\(/gi)].map((m) => m[1]);
    expect(defs).toEqual(["apply_industry_preset_roles"]);
    const others = readdirSync(MIG_DIR).filter((f) => f !== MIG_FILE && f.endsWith(".sql"));
    for (const f of others) {
      expect(readFileSync(join(MIG_DIR, f), "utf8"), f).not.toMatch(/function\s+(?:public\.)?apply_industry_preset_roles\s*\(/i);
    }
  });
});
