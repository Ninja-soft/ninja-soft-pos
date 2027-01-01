import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import rawProfiles from "@/lib/profiles/business-profiles.json";
import {
  BUSINESS_PROFILES,
  FLAG_INFO,
  PAYMENT_LABELS,
  PROFILE_KEYS,
  getProfile,
  profileForVertical,
  type BusinessProfile,
} from "@/lib/profiles/businessProfiles";
import { PLAN_FEATURE_LABELS, buildProfilePreview, type ProfileContext } from "@/lib/profiles/preview";
import { FEATURE_INFO } from "@/lib/saas/featureInfo";
import { VERTICALS } from "@/lib/verticals/config";

const root = join(__dirname, "..", "..");
const MIG = readFileSync(join(root, "supabase/migrations/20261102200000_perfiles_rubro.sql"), "utf8");
// PLT-01 · ADR-309: heladería, estética y mayorista.
const MIG_PLT01 = readFileSync(join(root, "supabase/migrations/20270214110000_plt01_perfiles_rubro.sql"), "utf8");

function seedOf(sql: string): { key: string }[] {
  const m = sql.match(/\$profiles\$\s*([\s\S]*?)\s*\$profiles\$/);
  if (!m) throw new Error("no seed");
  return JSON.parse(m[1]!) as { key: string }[];
}

/** Semilla acumulada de las migraciones (la última gana por key), en el orden del JSON. */
function seedFromMigrations(): unknown {
  const byKey = new Map<string, unknown>();
  for (const p of [...seedOf(MIG), ...seedOf(MIG_PLT01)]) byKey.set(p.key, p);
  return (rawProfiles as { key: string }[]).map((p) => byKey.get(p.key)).concat(
    [...byKey.keys()].filter((k) => !(rawProfiles as { key: string }[]).some((p) => p.key === k)),
  );
}

const profile = (k: string): BusinessProfile => getProfile(k)!;

function ctx(over: Partial<ProfileContext> = {}): ProfileContext {
  return {
    currentProfile: null,
    currentVertical: "otro",
    flags: {},
    posLayout: {},
    categories: [],
    features: { balanza: true, efectivo: true, transferencia: true },
    ...over,
  };
}

describe("perfiles por rubro: datos", () => {
  it("son los 14 rubros pedidos, en orden, con rubro base válido", () => {
    expect(BUSINESS_PROFILES).toHaveLength(14);
    expect(BUSINESS_PROFILES.map((p) => p.key)).toEqual([...PROFILE_KEYS]);
    for (const p of BUSINESS_PROFILES) {
      expect((VERTICALS as readonly string[]).includes(p.vertical), p.key).toBe(true);
      expect(p.version).toBeGreaterThanOrEqual(1);
      expect(p.categories.length, p.key).toBeGreaterThan(0);
    }
  });

  it("la semilla de las migraciones es idéntica al JSON (datos versionados)", () => {
    expect(seedFromMigrations()).toEqual(rawProfiles);
  });

  it("toda feature o medio sugerido tiene copy y plan mínimo", () => {
    for (const p of BUSINESS_PROFILES) {
      for (const f of p.planFeatures) {
        expect(FEATURE_INFO[f], `${p.key}:${f}`).toBeDefined();
        expect(PLAN_FEATURE_LABELS[f], `${p.key}:${f}`).toBeDefined();
      }
      for (const m of p.payments) {
        expect(PAYMENT_LABELS[m], `${p.key}:${m}`).toBeDefined();
        expect(FEATURE_INFO[m], `${p.key}:${m}`).toBeDefined();
      }
    }
    for (const info of Object.values(FLAG_INFO)) {
      if (info.feature) expect(FEATURE_INFO[info.feature]).toBeDefined();
    }
  });

  it("presets clave de cada rubro", () => {
    expect(profile("gastronomia").flags).toEqual(expect.arrayContaining(["dining_enabled", "delivery_enabled"]));
    expect(profile("gastronomia").posPreset).toBe("salon");
    expect(profile("verduleria").flags).toEqual(expect.arrayContaining(["scale_enabled", "plu_enabled"]));
    expect(profile("verduleria").units[0]).toBe("kg");
    // Variantes es feature de plan: el perfil textil la SUGIERE, no es un flag.
    expect(profile("textil").planFeatures).toContain("variantes");
    expect(profile("textil").posPreset).toBe("boutique");
    expect(profile("servicios").planFeatures).toContain("agenda");
    expect(profile("otro").flags).toEqual([]);
  });

  it("perfil sugerido según el rubro del registro", () => {
    expect(profileForVertical("restaurante")).toBe("gastronomia");
    expect(profileForVertical("heladeria")).toBe("heladeria");
    expect(profileForVertical("panaderia")).toBe("cafeteria");
    expect(profileForVertical("peluqueria")).toBe("estetica");
    expect(profileForVertical("estetica")).toBe("estetica");
    expect(profileForVertical("mayorista")).toBe("mayorista");
    expect(profileForVertical("servicios")).toBe("servicios");
    expect(profileForVertical("textil")).toBe("textil");
    expect(profileForVertical(null)).toBe("otro");
  });

  it("sin rayas largas en textos", () => {
    expect(JSON.stringify(rawProfiles)).not.toContain("—");
    expect(MIG).not.toContain("—");
    expect(MIG_PLT01).not.toContain("—");
  });
});

describe("perfiles PLT-01: heladería, estética y mayorista (ADR-309)", () => {
  it("heladería: mostrador, balanza opcional, categorías y unidades", () => {
    const p = profile("heladeria");
    expect(p.vertical).toBe("heladeria");
    expect(p.posPreset).toBe("mostrador");
    expect(p.flags).toContain("scale_enabled");
    expect(p.categories).toEqual(["Helados", "Postres", "Bebidas", "Envases"]);
    expect(p.units).toEqual(["un", "kg"]);
    expect(p.planFeatures).toContain("pos_quick_keys_pro");
  });

  it("estética: turnos, señas y packs sugeridos; sin mesas ni balanza", () => {
    const p = profile("estetica");
    expect(p.vertical).toBe("estetica");
    expect(p.planFeatures).toEqual(expect.arrayContaining(["agenda", "agenda_senas", "packs"]));
    expect(p.flags).not.toContain("scale_enabled");
    expect(p.flags).not.toContain("dining_enabled");
  });

  it("mayorista: cuenta corriente, listas pro, presupuestos y bultos sugeridos", () => {
    const p = profile("mayorista");
    expect(p.planFeatures).toEqual(["cuenta_corriente", "listas_precios_pro", "presupuestos", "medidas_bultos"]);
    expect(p.payments).toContain("cuenta_corriente");
    expect(p.flags).toEqual([]);
  });

  it("los perfiles nuevos sólo usan flags operativos: nunca una feature de plan como flag", () => {
    for (const k of ["heladeria", "estetica", "mayorista"]) {
      for (const f of profile(k).flags) expect(Object.keys(FLAG_INFO)).toContain(f);
    }
  });

  it("vista previa: sin plan, la balanza queda bloqueada y las features se informan sin activarse", () => {
    const p = buildProfilePreview(profile("heladeria"), ctx({ features: {} }));
    expect(p.flags.find((f) => f.key === "scale_enabled")?.status).toBe("locked");
    expect(p.planFeatures.every((f) => f.included === false)).toBe(true);
    expect(p.categories.create).toEqual(["Helados", "Postres", "Bebidas", "Envases"]);
    const m = buildProfilePreview(profile("mayorista"), ctx({ features: {} }));
    expect(m.planFeatures.map((f) => f.minPlan)).toEqual(
      m.planFeatures.map((f) => FEATURE_INFO[f.key]!.minPlan),
    );
  });

  it("migración PLT-01: sólo datos, upsert por key, versión 1 y sin tocar planes ni features", () => {
    expect(MIG_PLT01).toMatch(/insert into business_profiles[\s\S]*on conflict \(key\) do update/);
    expect(seedOf(MIG_PLT01).map((p) => p.key)).toEqual(["heladeria", "estetica", "mayorista"]);
    for (const p of seedOf(MIG_PLT01) as unknown as BusinessProfile[]) expect(p.version).toBe(1);
    expect(MIG_PLT01).not.toMatch(/create (or replace )?function/);
    expect(MIG_PLT01).not.toMatch(/^\s*(grant|revoke)\b/im);
    expect(MIG_PLT01).not.toMatch(/(plans|subscriptions|subscription_addons|tenant_feature_flags|features)\b\s+set/);
    expect(MIG_PLT01).not.toMatch(/\bdelete from\b/i);
  });
});

describe("perfiles por rubro: migración", () => {
  it("RPC SECURITY DEFINER que exige dueño, audita y no otorga features", () => {
    expect(MIG).toMatch(/create or replace function apply_business_profile\(/);
    expect(MIG).toMatch(/security definer\s*\nset search_path = public, pg_temp/);
    expect(MIG).toMatch(/and role = 'owner'/);
    expect(MIG).toMatch(/insert into audit_logs[\s\S]*'business_profile_applied'/);
    expect(MIG).toMatch(/tenant_has_feature_for\(v_tenant, 'balanza'\)/);
    expect(MIG).toMatch(/revoke execute on function apply_business_profile\(text, boolean\) from public, anon/);
    // No toca planes ni addons ni feature flags del negocio.
    expect(MIG).not.toMatch(/update (plans|subscriptions|subscription_addons|tenant_feature_flags)/);
  });

  it("sólo prende flags (nunca los pasa a false) y no borra", () => {
    expect(MIG).toMatch(/dining_enabled\s+= dining_enabled\s+or/);
    expect(MIG).not.toMatch(/_enabled\s*=\s*false/);
    expect(MIG).not.toMatch(/\bdelete from\b/i);
    expect(MIG).not.toMatch(/set deleted_at/);
  });

  it("RLS por negocio con internal_scope(), nunca is_internal()", () => {
    expect(MIG).toMatch(/tenant_id = current_tenant_id\(\) or internal_scope\(\)/);
    expect(MIG).not.toMatch(/or is_internal\(\)/);
    expect(MIG).toMatch(/alter table tenant_business_profiles enable row level security/);
    expect(MIG).toMatch(/alter table business_profiles enable row level security/);
    expect(MIG).toMatch(/revoke insert, update, delete on tenant_business_profiles from anon, authenticated/);
  });
});

describe("vista previa (diff)", () => {
  it("negocio nuevo + kiosco: prende venta libre, crea categorías y cambia el rubro", () => {
    const p = buildProfilePreview(profile("kiosco"), ctx());
    expect(p.flags).toEqual([expect.objectContaining({ key: "allow_free_sale", status: "activate" })]);
    expect(p.layout.status).toBe("same"); // mostrador es el diseño de fábrica
    expect(p.categories.create).toEqual(profile("kiosco").categories);
    expect(p.industry).toEqual({ from: "otro", to: "kiosco", changes: true });
    expect(p.changeCount).toBe(1 + profile("kiosco").categories.length + 1);
  });

  it("lo que ya está prendido queda igual y no cuenta como cambio", () => {
    const p = buildProfilePreview(
      profile("almacen"),
      ctx({ flags: { allow_free_sale: true }, currentVertical: "kiosco", categories: profile("almacen").categories }),
    );
    expect(p.flags.find((f) => f.key === "allow_free_sale")?.status).toBe("already_on");
    expect(p.categories.create).toEqual([]);
    expect(p.industry.changes).toBe(false);
    expect(p.changeCount).toBe(2); // scale + plu
  });

  it("balanza sin la feature: bloqueada con su plan, no se activa", () => {
    const p = buildProfilePreview(profile("verduleria"), ctx({ features: {} }));
    const scale = p.flags.find((f) => f.key === "scale_enabled");
    expect(scale?.status).toBe("locked");
    expect(scale?.minPlan).toBe(FEATURE_INFO.balanza!.minPlan);
    expect(p.flags.find((f) => f.key === "plu_enabled")?.status).toBe("activate");
  });

  it("cambiar a un rubro sin mesas NO apaga mesas ni delivery", () => {
    const p = buildProfilePreview(
      profile("textil"),
      ctx({ currentProfile: "gastronomia", flags: { dining_enabled: true, delivery_enabled: true } }),
    );
    expect(p.keptOn).toEqual(["dining_enabled", "delivery_enabled"]);
    expect(p.flags).toEqual([]);
  });

  it("diseño del POS: respeta uno personalizado y Salón sólo con mesas", () => {
    expect(buildProfilePreview(profile("textil"), ctx({ posLayout: { density: "compact" } })).layout.status).toBe(
      "keep_custom",
    );
    expect(buildProfilePreview(profile("textil"), ctx()).layout.status).toBe("apply");
    expect(buildProfilePreview(profile("gastronomia"), ctx()).layout).toEqual({ status: "apply", preset: "salon" });
    expect(buildProfilePreview(profile("verduleria"), ctx({ posLayout: null })).layout.status).toBe("apply");
  });

  it("categorías: sin distinguir mayúsculas y opcionales", () => {
    const p = buildProfilePreview(profile("cafeteria"), ctx({ categories: ["  café ", "BEBIDAS FRÍAS"] }));
    expect(p.categories.existing).toEqual(["Café", "Bebidas frías"]);
    expect(p.categories.create).toEqual(["Pastelería", "Sándwiches"]);
    const off = buildProfilePreview(profile("cafeteria"), ctx({ categories: [] }), { createCategories: false });
    expect(off.categories.create).toEqual([]);
    expect(off.changeCount).toBe(1 + 1); // venta libre + rubro
  });

  it("features de plan y medios: se informan con su plan, nunca se activan", () => {
    const p = buildProfilePreview(profile("textil"), ctx({ features: { variantes: false, efectivo: true } }));
    expect(p.planFeatures).toEqual([
      { key: "variantes", label: PLAN_FEATURE_LABELS.variantes, included: false, minPlan: "Pro" },
    ]);
    expect(p.payments.find((m) => m.key === "efectivo")?.included).toBe(true);
    expect(p.payments.find((m) => m.key === "mercadopago_point")?.included).toBe(false);
    const withPlan = buildProfilePreview(profile("textil"), ctx({ features: { variantes: true } }));
    expect(withPlan.planFeatures[0]!.included).toBe(true);
  });

  it("mismo perfil: se marca y sólo completa lo que falta", () => {
    const p = buildProfilePreview(
      profile("otro"),
      ctx({ currentProfile: "otro", currentVertical: "otro", categories: ["General"] }),
    );
    expect(p.sameProfile).toBe(true);
    expect(p.changeCount).toBe(0);
  });
});
