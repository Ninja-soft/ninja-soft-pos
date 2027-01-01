import { tenantScoped } from "@/lib/supabase/tenantScoped";
import { getCurrentTenantId } from "@/lib/supabase/currentUser";
import { canBuyByPack } from "@/lib/purchases/packs";
import { createClient } from "@/lib/supabase/client";
import type { Tables } from "@/types/database";
import type { Paged } from "@/lib/utils/pagination";
import { normalizeAttributes } from "@/lib/products/attributes";
import {
  diffPackages,
  packageFromRow,
  type ProductPackage,
  type ProductPackageRow,
} from "@/lib/products/packages";
import { hasSearchWords, sanitizeIlike } from "@/lib/utils/search";
import {
  diffAltCodes,
  diffSaleUnits,
  normalizeCode,
  saleUnitFromRow,
  type AltCode,
  type ProductUsage,
  type SaleUnit,
  type SaleUnitRow,
} from "@/lib/products/catalogCodes";
import { normalizeBrandName } from "@/lib/products/brandName";
import type {
  CategoryInput,
  ProductOutput,
  StockAdjustInput,
} from "./schemas";
import {
  StockAdjustSchema,
  MermaSchema,
  type MermaInput,
  ProductionSchema,
  type ProductionInput,
} from "./schemas";
import { fetchMyMembership } from "@/lib/tenant/myMembership";

export interface ProductsPageParams {
  page: number; // 1-based
  pageSize: number;
  search?: string;
  categoryId?: string | null;
  brandId?: string | null;
  /** ADR-122: tipo de servicio (service_types.id). */
  serviceTypeId?: string | null;
}

// `plu` (código corto de 6 dígitos) e `is_favorite`/`favorite_order` (botón
// rápido del POS · H36) aún no viven en los tipos generados (no se regeneran).
// Se exponen por intersección para tiparlos en toda la app.
export type Product = Tables<"products"> & {
  plu: string | null;
  is_favorite: boolean;
  favorite_order: number;
  // F24 · H158: no acepta descuento manual.
  no_discount?: boolean;
  // Servicio (F12 · H38): duración por defecto del turno (min) y % de comisión.
  service_duration_min: number | null;
  commission_pct: number | null;
  // Estación de preparación (F13 · H45): a qué pantalla del KDS rutea. null = sin estación.
  station: string | null;
  // Servicios profesionales (ADR-116).
  invoice_detail?: string | null;
  service_clarification_ids?: string[] | null;
  // ADR-122: tipo del servicio.
  service_type_id?: string | null;
  // ADR-151: precio a definir al cobrar ('open'); price queda como sugerido.
  price_mode?: "fixed" | "open" | null;
  // ADR-296: el producto es una gift card (vender emite un código por unidad).
  is_gift_card?: boolean;
  open_price_min?: number | null;
  open_price_max?: number | null;
  // F24 · H163: compra, venta o ambos (insumos fuera del POS).
  usage?: ProductUsage | null;
  categories?: { name: string } | null;
};

/** Coincidencia exacta de un código (scanner, Enter). H163: + bulto. */
export interface CodeMatch {
  product: Product;
  variant?: ProductVariant;
  /** El código era el de una unidad de venta (bulto, caja, pack). */
  saleUnit?: SaleUnit & { id: string };
}

// H163: ids de artículos con un código alternativo que contiene lo buscado
// (para sumarlos a la búsqueda por texto). Sin la migración, ninguno.
async function altCodeProductIds(search: string): Promise<string[]> {
  const up = normalizeCode(search);
  if (!/^[A-Z0-9._-]{3,60}$/.test(up)) return [];
  const supabase = createClient();
  const { data, error } = await supabase
    .from("product_barcodes" as never)
    .select("product_id")
    .is("deleted_at", null)
    .ilike("code", `%${up}%`)
    .limit(50);
  if (error) return [];
  return [...new Set(((data ?? []) as { product_id: string }[]).map((r) => r.product_id))];
}

// H163: el código principal de la búsqueda + los alternativos.
function searchOr(s: string, altIds: string[]): string {
  const base = `name.ilike.%${s}%,sku.ilike.%${s}%,barcode.ilike.%${s}%,plu.ilike.%${s}%`;
  return altIds.length ? `${base},id.in.(${altIds.join(",")})` : base;
}

// PLT-49: la RPC no existe todavía (base sin la migración).
function isMissingFn(error: { code?: string } | null): boolean {
  return error?.code === "PGRST202";
}

// PLT-49 · H161: el query base del listado. Con búsqueda usa la RPC
// product_search (sin acentos y con las palabras en cualquier orden, también
// por marca, etiquetas y códigos alternativos); la RLS sigue decidiendo las
// filas y PostgREST embebe el rubro, filtra, ordena y pagina encima. Con
// `altIds` (los códigos alternativos que matchean) es la búsqueda de antes
// (ilike del texto entero), para una base sin la migración. Devuelve el
// builder SIN ejecutar (no es async: un await lo correría).
function productsQuery(s: string, altIds: string[] | null, rpcLimit: number | null, count?: "exact") {
  const supabase = createClient();
  const cols = "*, categories(name)";
  const opts = count ? { count } : undefined;
  const base = supabase.from("products").select(cols, opts).is("deleted_at", null);
  // Sin palabras útiles la RPC no filtraría: el listado común, con su límite.
  if (!s || !hasSearchWords(s)) return base;
  if (!altIds) {
    return supabase
      .rpc("product_search" as never, { p_q: s, p_limit: rpcLimit } as never, opts)
      .select(cols)
      .is("deleted_at", null) as unknown as typeof base;
  }
  // Matchea también por PLU (código corto de 6 dígitos) para tipearlo en el
  // POS y por los códigos alternativos (H163).
  return base.or(searchOr(s, altIds));
}

// H163: la columna sólo viaja si el form la manda (base sin la migración).
export function usageColumns(input: { usage?: ProductUsage | null }) {
  return input.usage ? { usage: input.usage } : {};
}
export type Category = Tables<"categories">;
export type Brand = Tables<"brands">;
export type StockMovement = Tables<"stock_movements">;
export interface KitComponent {
  id: string;
  componentProductId: string;
  name: string;
  quantity: number;
}

// ADR-151: el modo de precio sólo viaja si el form lo manda (undefined = no se
// tocó y el producto era fijo). Así el front funciona contra una base sin la
// migración mientras nadie use el precio libre.
export function openPriceColumns(input: Pick<ProductOutput, "price_mode" | "open_price_min" | "open_price_max">) {
  if (!input.price_mode) return {};
  const open = input.price_mode === "open";
  return {
    price_mode: input.price_mode,
    open_price_min: open ? (input.open_price_min ?? null) : null,
    open_price_max: open ? (input.open_price_max ?? null) : null,
  };
}

// "oferta, premium" -> ["oferta","premium"]; null/"" -> [].
function toTags(v: string | null | undefined): string[] {
  if (!v) return [];
  return v
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

// Búsqueda exacta de antes de H163 (base sin product_by_code).
async function legacyFindAllByCode(
  code: string,
  limit = 10,
): Promise<CodeMatch[]> {
  const c = code.trim();
  if (!/^[A-Za-z0-9._\-]+$/.test(c)) return [];
  const supabase = createClient();
  const out: CodeMatch[] = [];

  const { data: variants, error: vErr } = await supabase
    .from("product_variants")
    .select("*")
    .is("deleted_at", null)
    .or(`barcode.eq.${c},sku.eq.${c}`)
    .limit(limit);
  if (vErr) throw vErr;
  const vRows = (variants ?? []) as unknown as ProductVariant[];
  if (vRows.length > 0) {
    const { data: parents, error: pErr } = await supabase
      .from("products")
      .select("*, categories(name)")
      .is("deleted_at", null)
      .in("id", [...new Set(vRows.map((v) => v.product_id))]);
    if (pErr) throw pErr;
    const byId = new Map(((parents ?? []) as unknown as Product[]).map((p) => [p.id, p]));
    for (const v of vRows) {
      const p = byId.get(v.product_id);
      if (p) out.push({ product: p, variant: v });
    }
  }

  const { data, error } = await supabase
    .from("products")
    .select("*, categories(name)")
    .is("deleted_at", null)
    .or(`barcode.eq.${c},sku.eq.${c},plu.eq.${c}`)
    .limit(limit);
  if (error) throw error;
  for (const p of (data ?? []) as unknown as Product[]) {
    if (!out.some((r) => r.product.id === p.id && !r.variant)) out.push({ product: p });
  }
  return out;
}

export const productsApi = {
  list: async (
    search?: string,
    categoryId?: string | null,
    brandId?: string | null,
  ): Promise<Product[]> => {
    const s = sanitizeIlike(search);
    // PLT-49: con filtros de rubro o marca el límite va por fuera de la RPC
    // (si no, cortaría antes de filtrar).
    const rpcLimit = categoryId || brandId ? null : 200;
    const run = (altIds: string[] | null) => {
      let q = productsQuery(s, altIds, rpcLimit).order("name").limit(200);
      if (categoryId) q = q.eq("category_id", categoryId);
      if (brandId) q = q.eq("brand_id", brandId);
      return q;
    };
    let res = await run(null);
    if (s && isMissingFn(res.error)) res = await run(await altCodeProductIds(s));
    if (res.error) throw res.error;
    return (res.data ?? []) as unknown as Product[];
  },

  // Cantidad de productos ACTIVOS del tenant (head count, sin traer filas). Lo usa
  // el aviso de "vaciar catálogo" para mostrar cuántos se van a dar de baja.
  activeCount: async (): Promise<number> => {
    const supabase = createClient();
    const { count, error } = await supabase
      .from("products")
      .select("id", { count: "exact", head: true })
      .is("deleted_at", null);
    if (error) throw error;
    return count ?? 0;
  },

  // Vaciar catálogo: da de baja LÓGICA todos los productos del tenant (RPC server-
  // side, owner/manager, auditada). Devuelve cuántos se dieron de baja. Acción
  // destructiva desde la UI: el catálogo del POS queda vacío.
  emptyCatalog: async (): Promise<number> => {
    const supabase = createClient();
    const { data, error } = await supabase.rpc("empty_my_catalog" as never);
    if (error) throw error;
    return (data as number) ?? 0;
  },

  // Productos ACTIVOS por una lista de ids (H40 — recompra rápida). Filtra los
  // dados de baja (deleted_at) e inactivos: el POS usa esto para resolver el
  // precio actual al "repetir última venta" y omitir lo que ya no se vende.
  getByIds: async (ids: string[]): Promise<Product[]> => {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return [];
    const supabase = createClient();
    const { data, error } = await supabase
      .from("products")
      .select("*, categories(name)")
      .is("deleted_at", null)
      .eq("is_active", true)
      .in("id", unique);
    if (error) throw error;
    return (data ?? []) as unknown as Product[];
  },

  // Listado paginado server-side (.range + count exact). Búsqueda server-side
  // con product_search (PLT-49; saneada para no romper el filtro). Cargar bajo
  // demanda: trae solo la página pedida.
  listPaged: async (params: ProductsPageParams): Promise<Paged<Product>> => {
    const { page, pageSize, search, categoryId, brandId, serviceTypeId } = params;
    const start = Math.max(0, (page - 1) * pageSize);
    const end = start + pageSize - 1;

    const s = sanitizeIlike(search);
    const run = (altIds: string[] | null) => {
      let q = productsQuery(s, altIds, null, "exact").order("name");
      if (categoryId) q = q.eq("category_id", categoryId);
      if (brandId) q = q.eq("brand_id", brandId);
      // ADR-122: la columna todavía no está en los tipos generados.
      if (serviceTypeId) q = (q as unknown as { eq: (c: string, v: string) => typeof q }).eq("service_type_id", serviceTypeId);
      return q.range(start, end);
    };
    let res = await run(null);
    if (s && isMissingFn(res.error)) res = await run(await altCodeProductIds(s));
    if (res.error) throw res.error;
    return { rows: (res.data ?? []) as unknown as Product[], total: res.count ?? 0 };
  },

  // Busca por código exacto (escaneo) con EL resolver de la base (H163,
  // product_by_code): variante, artículo por barcode/SKU/PLU, alternativo,
  // unidad de venta y PLU sin ceros. Devuelve la primera coincidencia.
  findByCode: async (code: string): Promise<CodeMatch | null> => {
    const all = await productsApi.findAllByCode(code, 5);
    return all[0] ?? null;
  },

  // Todas las coincidencias EXACTAS de un código. La usa el buscador
  // reutilizable (ProductSearchCombobox): una sola coincidencia se agrega
  // directo; varias se muestran en la lista para elegir.
  findAllByCode: async (code: string, limit = 10): Promise<CodeMatch[]> => {
    const c = code.trim();
    // Solo códigos simples: evita romper los filtros y la inyección.
    if (!/^[A-Za-z0-9._\-]+$/.test(c)) return [];
    const supabase = createClient();
    const { data: hits, error } = await supabase.rpc(
      "product_by_code" as never,
      { p_code: c, p_limit: limit } as never,
    );
    if (error) {
      // Base sin la migración H163: la búsqueda de siempre.
      if ((error as { code?: string }).code === "PGRST202") return legacyFindAllByCode(c, limit);
      throw error;
    }
    type Hit = { product_id: string; variant_id: string | null; sale_unit_id: string | null };
    const rows = (hits ?? []) as unknown as Hit[];
    if (rows.length === 0) return [];
    const pIds = [...new Set(rows.map((r) => r.product_id))];
    const vIds = [...new Set(rows.map((r) => r.variant_id).filter(Boolean) as string[])];
    const uIds = [...new Set(rows.map((r) => r.sale_unit_id).filter(Boolean) as string[])];
    const empty = { data: [] as unknown[], error: null };
    const [pr, vr, ur] = await Promise.all([
      supabase.from("products").select("*, categories(name)").is("deleted_at", null).in("id", pIds),
      vIds.length
        ? supabase.from("product_variants").select("*").is("deleted_at", null).in("id", vIds)
        : Promise.resolve(empty),
      uIds.length
        ? supabase
            .from("product_sale_units" as never)
            .select("id, label, units, price, discount_pct, barcode, is_active")
            .in("id", uIds)
        : Promise.resolve(empty),
    ]);
    if (pr.error) throw pr.error;
    if (vr.error) throw vr.error;
    if (ur.error) throw ur.error;
    const pById = new Map(((pr.data ?? []) as unknown as Product[]).map((p) => [p.id, p]));
    const vById = new Map(((vr.data ?? []) as unknown as ProductVariant[]).map((v) => [v.id, v]));
    const uById = new Map(((ur.data ?? []) as unknown as SaleUnitRow[]).map((u) => [u.id, u]));
    const out: CodeMatch[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      const product = pById.get(r.product_id);
      if (!product) continue;
      const key = `${r.product_id}|${r.variant_id ?? ""}|${r.sale_unit_id ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const variant = r.variant_id ? vById.get(r.variant_id) : undefined;
      if (r.variant_id && !variant) continue;
      const u = r.sale_unit_id ? uById.get(r.sale_unit_id) : undefined;
      if (r.sale_unit_id && !u) continue;
      out.push({
        product,
        ...(variant ? { variant } : {}),
        ...(u ? { saleUnit: { ...saleUnitFromRow(u), id: u.id } } : {}),
      });
    }
    return out;
  },

  // Producto de una etiqueta de balanza (ADR-063): el código embebido se
  // busca como PLU (tal cual, sin ceros o a 6 dígitos) o como SKU.
  findByScaleCode: async (candidates: string[]): Promise<Product | null> => {
    const codes = candidates.filter((c) => /^\d{1,6}$/.test(c));
    if (codes.length === 0) return null;
    const supabase = createClient();
    const list = codes.join(",");
    const { data, error } = await supabase
      .from("products")
      .select("*, categories(name)")
      .is("deleted_at", null)
      .or(`plu.in.(${list}),sku.in.(${list})`)
      .limit(5);
    if (error) throw error;
    const rows = (data ?? []) as unknown as (Product & { plu?: string | null })[];
    // Preferencia: PLU exacto en el orden de los candidatos, después SKU.
    for (const c of codes) {
      const byPlu = rows.find((p) => p.plu === c);
      if (byPlu) return byPlu;
    }
    for (const c of codes) {
      const bySku = rows.find((p) => p.sku === c);
      if (bySku) return bySku;
    }
    return null;
  },

  // Productos más vendidos (frecuentes) para la venta rápida del kiosco.
  top: async (limit = 12): Promise<Product[]> => {
    const supabase = createClient();
    const { data, error } = await supabase.rpc("top_products", {
      p_limit: limit,
    });
    if (error) throw error;
    return (data ?? []) as unknown as Product[];
  },

  // Favoritos del POS (H36): productos/servicios marcados como botón rápido.
  // Orden por favorite_order y luego nombre. La RLS filtra por tenant.
  // `is_favorite`/`favorite_order` aún no están en los tipos generados: se
  // castea el nombre de tabla para poder filtrar/ordenar por esas columnas.
  favorites: async (): Promise<Product[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("products" as never)
      .select("*, categories(name)")
      .is("deleted_at", null)
      .eq("is_favorite", true)
      .order("favorite_order")
      .order("name")
      .limit(60);
    if (error) throw error;
    return (data ?? []) as unknown as Product[];
  },

  // Toggle del favorito desde el listado de productos (un toque, sin abrir el
  // form). `is_favorite` aún no está en los tipos generados: cast del payload.
  setFavorite: async (id: string, is_favorite: boolean): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase
      .from("products")
      .update({ is_favorite } as never)
      .eq("id", id);
    if (error) throw error;
  },

  create: async (input: ProductOutput): Promise<Product> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("products")
      .insert({
        name: input.name,
        sku: input.sku,
        barcode: input.barcode,
        // PLU vacío (null) → lo genera el trigger si el tenant lo tiene activo.
        plu: input.plu ?? null,
        category_id: input.category_id ?? null,
        brand_id: input.brand_id ?? null,
        price: input.price,
        cost: input.cost ?? null,
        replacement_cost: input.replacement_cost ?? null,
        stock: input.stock,
        stock_min: input.stock_min,
        unit: input.unit,
        // ADR-068: manda el código; el trigger mantiene tax_rate.
        tax_rate_code: input.tax_rate_code,
        is_service: input.is_service,
        internal_tax_mode: input.internal_tax_mode,
        internal_tax_base: input.internal_tax_base,
        internal_tax_rate: input.internal_tax_mode === "pct" ? (input.internal_tax_rate ?? null) : null,
        internal_tax_amount: input.internal_tax_mode === "fixed" ? (input.internal_tax_amount ?? null) : null,
        internal_tax_included: input.internal_tax_included,
        season: input.season,
        tags: toTags(input.tags),
        image_url: input.image_url,
        description: input.description,
        model: input.model ?? null,
        attributes: normalizeAttributes(input.attributes),
        is_active: input.is_active,
        is_kit: input.is_kit,
        is_serialized: input.is_serialized,
        has_variants: input.has_variants,
        track_stock: input.track_stock,
        allow_negative:
          input.allow_negative === "inherit"
            ? null
            : input.allow_negative === "yes",
        warranty_months: input.warranty_months,
        // Botón rápido del POS (H36): favorito + orden.
        is_favorite: input.is_favorite,
        favorite_order: input.favorite_order,
        // F24 · H158: producto no bonificable.
        no_discount: input.no_discount ?? false,
        // PRD-09: la columna sólo viaja si el form la tocó (undefined = no).
        ...(input.is_gift_card === undefined ? {} : { is_gift_card: input.is_gift_card }),
        // Servicio (H38): duración del turno + comisión (null = producto normal).
        service_duration_min: input.service_duration_min ?? null,
        commission_pct: input.commission_pct ?? null,
        // Estación de preparación (F13 · H45): ruteo al KDS (null = sin estación).
        station: input.station ?? null,
        // Servicios profesionales (ADR-116). Un servicio no lleva stock (el
        // trigger products_service_no_stock también lo fuerza).
        invoice_detail: input.invoice_detail ?? null,
        service_clarification_ids: input.service_clarification_ids ?? [],
        ...(input.is_service ? { track_stock: false } : {}),
        // ADR-122: tipo del servicio (sólo los servicios mandan la columna).
        ...(input.is_service ? { service_type_id: input.service_type_id ?? null } : {}),
        ...openPriceColumns(input),
        ...usageColumns(input),
        // `plu`/`is_favorite` aún no están en los tipos generados: casteamos el payload.
      } as never)
      .select("*")
      .single();
    if (error) throw error;
    return data as unknown as Product;
  },

  update: async (id: string, input: ProductOutput): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase
      .from("products")
      .update({
        name: input.name,
        sku: input.sku,
        barcode: input.barcode,
        // PLU editable a mano (6 dígitos) o vacío para quitarlo.
        plu: input.plu ?? null,
        category_id: input.category_id ?? null,
        brand_id: input.brand_id ?? null,
        price: input.price,
        cost: input.cost ?? null,
        replacement_cost: input.replacement_cost ?? null,
        stock_min: input.stock_min,
        unit: input.unit,
        // ADR-068: manda el código; el trigger mantiene tax_rate.
        tax_rate_code: input.tax_rate_code,
        is_service: input.is_service,
        internal_tax_mode: input.internal_tax_mode,
        internal_tax_base: input.internal_tax_base,
        internal_tax_rate: input.internal_tax_mode === "pct" ? (input.internal_tax_rate ?? null) : null,
        internal_tax_amount: input.internal_tax_mode === "fixed" ? (input.internal_tax_amount ?? null) : null,
        internal_tax_included: input.internal_tax_included,
        season: input.season,
        tags: toTags(input.tags),
        description: input.description,
        model: input.model ?? null,
        attributes: normalizeAttributes(input.attributes),
        is_active: input.is_active,
        is_kit: input.is_kit,
        is_serialized: input.is_serialized,
        has_variants: input.has_variants,
        track_stock: input.track_stock,
        allow_negative:
          input.allow_negative === "inherit"
            ? null
            : input.allow_negative === "yes",
        warranty_months: input.warranty_months,
        // Botón rápido del POS (H36): favorito + orden.
        is_favorite: input.is_favorite,
        favorite_order: input.favorite_order,
        // F24 · H158: producto no bonificable.
        no_discount: input.no_discount ?? false,
        // PRD-09: la columna sólo viaja si el form la tocó (undefined = no).
        ...(input.is_gift_card === undefined ? {} : { is_gift_card: input.is_gift_card }),
        // Servicio (H38): duración del turno + comisión (null = producto normal).
        service_duration_min: input.service_duration_min ?? null,
        commission_pct: input.commission_pct ?? null,
        // Estación de preparación (F13 · H45): ruteo al KDS (null = sin estación).
        station: input.station ?? null,
        // Servicios profesionales (ADR-116). Un servicio no lleva stock (el
        // trigger products_service_no_stock también lo fuerza).
        invoice_detail: input.invoice_detail ?? null,
        service_clarification_ids: input.service_clarification_ids ?? [],
        ...(input.is_service ? { track_stock: false } : {}),
        // ADR-122: tipo del servicio (sólo los servicios mandan la columna).
        ...(input.is_service ? { service_type_id: input.service_type_id ?? null } : {}),
        ...openPriceColumns(input),
        ...usageColumns(input),
        // image_url no se toca en update: en edición la maneja la galería
        // (ProductImages). El campo URL del form aplica al crear.
      } as never)
      .eq("id", id);
    if (error) throw error;
  },

  // Componentes de un kit/combo.
  kitComponents: async (kitId: string): Promise<KitComponent[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("product_kit_components")
      .select("id, component_product_id, quantity, products!product_kit_components_component_product_id_fkey(name)")
      .eq("kit_product_id", kitId);
    if (error) throw error;
    type Row = {
      id: string;
      component_product_id: string;
      quantity: number;
      products: { name: string } | { name: string }[] | null;
    };
    return ((data ?? []) as unknown as Row[]).map((r) => {
      const p = Array.isArray(r.products) ? r.products[0] : r.products;
      return {
        id: r.id,
        componentProductId: r.component_product_id,
        name: p?.name ?? "Sin nombre",
        quantity: r.quantity,
      };
    });
  },

  // Reemplaza la lista de componentes del kit (borra y vuelve a insertar).
  saveKitComponents: async (
    kitId: string,
    components: { componentProductId: string; quantity: number }[],
  ): Promise<void> => {
    const supabase = createClient();
    const del = await supabase
      .from("product_kit_components")
      .delete()
      .eq("kit_product_id", kitId);
    if (del.error) throw del.error;
    if (components.length === 0) return;
    const ins = await supabase.from("product_kit_components").insert(
      components.map((c) => ({
        kit_product_id: kitId,
        component_product_id: c.componentProductId,
        quantity: c.quantity,
      })),
    );
    if (ins.error) throw ins.error;
  },

  softDelete: async (id: string): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase
      .from("products")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", id);
    if (error) throw error;
  },

  adjustStock: async (
    productId: string,
    input: StockAdjustInput,
  ): Promise<number> => {
    const supabase = createClient();
    const parsed = StockAdjustSchema.parse(input);
    const { data, error } = await supabase.rpc("adjust_product_stock", {
      p_product_id: productId,
      p_delta: parsed.delta,
      p_reason: parsed.reason,
      p_notes: parsed.notes ?? undefined,
    });
    if (error) throw error;
    return data as number;
  },

  // Registra una merma tipada (F13 · H50): descuenta `qty` del stock con el
  // sub-motivo (vencido/roto/preparación fallida/devolución/otro) vía
  // register_stock_waste. Devuelve el nuevo stock. La RPC no está en los tipos
  // generados → cast (la DB + RLS validan).
  // storeId (F17 · H94): sucursal donde se perdió (null = la principal, como
  // antes). Sólo se manda con stock por sucursal activo.
  registerWaste: async (
    productId: string,
    input: MermaInput,
    storeId: string | null = null,
  ): Promise<number> => {
    const supabase = createClient();
    const parsed = MermaSchema.parse(input);
    const { data, error } = await supabase.rpc("register_stock_waste" as never, {
      p_product_id: productId,
      p_qty: parsed.qty,
      p_loss_reason: parsed.reason,
      p_notes: parsed.notes ?? undefined,
      ...(storeId ? { p_store_id: storeId } : {}),
    } as never);
    if (error) throw error;
    return data as number;
  },

  // Registra una producción / batch (F13 · H50): SUMA `qty` al stock del producto
  // preparado vía register_production. Devuelve el nuevo stock. RPC no tipada → cast.
  // storeId (F17 · H94): sucursal donde se produjo (null = la principal, como
  // antes). Sólo se manda con stock por sucursal activo.
  registerProduction: async (
    productId: string,
    input: ProductionInput,
    storeId: string | null = null,
  ): Promise<number> => {
    const supabase = createClient();
    const parsed = ProductionSchema.parse(input);
    const { data, error } = await supabase.rpc("register_production" as never, {
      p_product_id: productId,
      p_qty: parsed.qty,
      p_notes: parsed.notes ?? undefined,
      ...(storeId ? { p_store_id: storeId } : {}),
    } as never);
    if (error) throw error;
    return data as number;
  },

  // storeId (F17 · H94): sólo los movimientos de esa sucursal; null = todas.
  movements: async (productId: string, storeId: string | null = null): Promise<StockMovement[]> => {
    const supabase = createClient();
    let q = supabase
      .from("stock_movements")
      .select("*")
      .eq("product_id", productId);
    if (storeId) q = q.eq("store_id", storeId);
    const { data, error } = await q
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) throw error;
    return (data ?? []) as StockMovement[];
  },
};

// Estado del PLU del tenant (para el form de producto y el prompt del primer
// producto). `decided` indica si ya se le preguntó al tenant si quiere PLU.
export interface PluSettings {
  enabled: boolean;
  mode: "random" | "incremental";
  decided: boolean;
}

export const pluSettingsApi = {
  get: async (): Promise<PluSettings> => {
    const supabase = createClient();
    // plu_* y plu_prompted aún no están en los tipos generados: select("*") + cast.
    const tenantId = await getCurrentTenantId();
    const { data } = tenantId
      ? await tenantScoped(supabase.from("pos_settings").select("*"), tenantId).maybeSingle()
      : { data: null };
    const row =
      (data as unknown as {
        plu_enabled?: boolean;
        plu_mode?: string;
        plu_prompted?: boolean;
      } | null) ?? null;
    return {
      enabled: row?.plu_enabled ?? false,
      mode: row?.plu_mode === "incremental" ? "incremental" : "random",
      decided: row?.plu_prompted ?? false,
    };
  },

  // Resuelve el prompt del primer producto: marca que ya se preguntó y, si el
  // dueño aceptó, habilita el PLU con el modo elegido. Upsert por tenant_id.
  decide: async (accept: boolean, mode: "random" | "incremental"): Promise<void> => {
    const supabase = createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) throw new Error("no_user");
    const mem = await fetchMyMembership<{ tenant_id: string }>(supabase, user, "tenant_id");
    const tenantId = (mem as { tenant_id?: string } | null)?.tenant_id;
    if (!tenantId) throw new Error("no_tenant");
    const { error } = await supabase.from("pos_settings").upsert(
      {
        tenant_id: tenantId,
        plu_prompted: true,
        ...(accept ? { plu_enabled: true, plu_mode: mode } : {}),
      } as never,
      { onConflict: "tenant_id" },
    );
    if (error) throw error;
  },
};

// Aplana el árbol de categorías (por parent_id) a una lista en orden de árbol
// con la profundidad de cada una (0 = nivel 1). Reusado en el form y el modal.
export function flattenCategories(
  list: Category[],
): { cat: Category; depth: number }[] {
  const byParent = new Map<string | null, Category[]>();
  for (const c of list) {
    const k = c.parent_id ?? null;
    const arr = byParent.get(k) ?? [];
    arr.push(c);
    byParent.set(k, arr);
  }
  const out: { cat: Category; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    const kids = (byParent.get(parent) ?? []).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const c of kids) {
      out.push({ cat: c, depth });
      walk(c.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

// ── Medidas por bulto (feature BASE medidas_bultos) ─────────────────────────
// La tabla product_packages tiene RLS por tenant y un trigger de gating
// server-side (trg_assert_tenant_feature('medidas_bultos')). Baja lógica.
export const packagesApi = {
  list: async (productId: string): Promise<ProductPackage[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("product_packages")
      .select("id, idx, code, units_per_pack, pack_count, weight_kg, height_cm, width_cm, depth_cm")
      .eq("product_id", productId)
      .is("deleted_at", null)
      .order("idx");
    if (error) throw error;
    return ((data ?? []) as ProductPackageRow[]).map(packageFromRow);
  },

  // Sincroniza la lista editada contra lo guardado (alta / edición / baja lógica).
  save: async (
    productId: string,
    saved: ProductPackage[],
    edited: ProductPackage[],
  ): Promise<void> => {
    const supabase = createClient();
    const d = diffPackages(saved, edited);
    if (d.remove.length > 0) {
      const { error } = await supabase
        .from("product_packages")
        .update({ deleted_at: new Date().toISOString() })
        .in("id", d.remove);
      if (error) throw error;
    }
    for (const u of d.update) {
      const { id, ...patch } = u;
      const { error } = await supabase.from("product_packages").update(patch).eq("id", id);
      if (error) throw error;
    }
    if (d.insert.length > 0) {
      const { error } = await supabase
        .from("product_packages")
        .insert(d.insert.map((r) => ({ ...r, product_id: productId })));
      if (error) throw error;
    }
  },
};

// ── Códigos alternativos (F24 · H163) ────────────────────────────────────
// RLS por negocio, alta y baja con products.edit, choque de códigos validado
// por trigger (barcode_taken:<origen>). Baja lógica.
export type AltCodeWithSupplier = AltCode & { supplierName: string | null };

const missingTable = (e: unknown) => {
  const c = (e as { code?: string } | null)?.code;
  return c === "42P01" || c === "PGRST205";
};

export const altCodesApi = {
  list: async (productId: string): Promise<AltCodeWithSupplier[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("product_barcodes" as never)
      .select("id, code, supplier_id, variant_id, created_at, suppliers(name)")
      .eq("product_id", productId)
      .is("deleted_at", null)
      .order("created_at");
    if (error) {
      if (missingTable(error)) return [];
      throw error;
    }
    type Row = { id: string; code: string; supplier_id: string | null; variant_id: string | null; suppliers: { name: string } | null };
    return ((data ?? []) as unknown as Row[]).map((r) => ({
      id: r.id,
      code: r.code,
      supplierId: r.supplier_id,
      variantId: r.variant_id,
      supplierName: r.suppliers?.name ?? null,
    }));
  },

  save: async (productId: string, saved: AltCode[], edited: AltCode[]): Promise<void> => {
    const d = diffAltCodes(saved, edited);
    if (d.insert.length + d.remove.length === 0) return;
    const supabase = createClient();
    if (d.remove.length > 0) {
      const { error } = await supabase
        .from("product_barcodes" as never)
        .update({ deleted_at: new Date().toISOString() } as never)
        .in("id", d.remove);
      if (error) throw error;
    }
    if (d.insert.length > 0) {
      const { error } = await supabase
        .from("product_barcodes" as never)
        .insert(d.insert.map((r) => ({ ...r, product_id: productId })) as never);
      if (error) throw error;
    }
  },
};

// ── Unidades de venta con coeficiente (F24 · H163) ────────────────────────
export const saleUnitsApi = {
  list: async (productId: string): Promise<SaleUnit[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("product_sale_units" as never)
      .select("id, label, units, price, discount_pct, barcode, is_active")
      .eq("product_id", productId)
      .is("deleted_at", null)
      .order("units");
    if (error) {
      if (missingTable(error)) return [];
      throw error;
    }
    return ((data ?? []) as unknown as SaleUnitRow[]).map(saleUnitFromRow);
  },

  /**
   * Todas las activas del negocio (POS: elegir unidad o bulto; etiquetas: el
   * precio por bulto). Sin la migración, ninguna. noDiscount = el artículo no
   * es bonificable (el bulto se cobra N × unitario).
   */
  active: async (): Promise<(SaleUnit & { id: string; productId: string; noDiscount: boolean })[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("product_sale_units" as never)
      .select("id, product_id, label, units, price, discount_pct, barcode, is_active, products(no_discount)")
      .is("deleted_at", null)
      .eq("is_active", true)
      .order("units")
      .limit(2000);
    if (error) return [];
    return ((data ?? []) as unknown as (SaleUnitRow & { product_id: string; products?: { no_discount?: boolean | null } | null })[]).map(
      (r) => ({
        ...saleUnitFromRow(r),
        id: r.id,
        productId: r.product_id,
        noDiscount: r.products?.no_discount === true,
      }),
    );
  },

  save: async (productId: string, saved: SaleUnit[], edited: SaleUnit[]): Promise<void> => {
    const d = diffSaleUnits(saved, edited);
    if (d.insert.length + d.update.length + d.remove.length === 0) return;
    const supabase = createClient();
    if (d.remove.length > 0) {
      const { error } = await supabase
        .from("product_sale_units" as never)
        .update({ deleted_at: new Date().toISOString() } as never)
        .in("id", d.remove);
      if (error) throw error;
    }
    for (const u of d.update) {
      const { id, ...patch } = u;
      const { error } = await supabase.from("product_sale_units" as never).update(patch as never).eq("id", id);
      if (error) throw error;
    }
    if (d.insert.length > 0) {
      const { error } = await supabase
        .from("product_sale_units" as never)
        .insert(d.insert.map((r) => ({ ...r, product_id: productId })) as never);
      if (error) throw error;
    }
  },
  /**
   * PLT-61: bultos vivos del negocio (activos o no en el POS) para comprar por
   * bulto en la OC y en la factura. Sin la migración de H163, ninguno.
   */
  forPurchases: async (): Promise<{ id: string; productId: string; label: string; units: number }[]> => {
    const tenantId = await getCurrentTenantId();
    if (!tenantId) return [];
    const { data, error } = await createClient()
      .from("product_sale_units" as never)
      .select("id, product_id, label, units, products(unit, has_variants, is_serialized, is_service)")
      .eq("tenant_id", tenantId)
      .is("deleted_at", null)
      .order("units")
      .limit(5000);
    if (error) return [];
    type Row = { id: string; product_id: string; label: string; units: number; products?: Parameters<typeof canBuyByPack>[0] | null };
    // El pesable, las variantes, las series y los servicios no se compran por bulto.
    return ((data ?? []) as unknown as Row[])
      .filter((r) => canBuyByPack(r.products ?? {}))
      .map((r) => ({ id: r.id, productId: r.product_id, label: r.label, units: Number(r.units) }));
  },
};

// ── Precio por bulto en una lista (PLT-61 · H163) ─────────────────────────
export interface ListPackPrice {
  id: string;
  priceListId: string;
  saleUnitId: string;
  price: number;
}

export const listPackPricesApi = {
  /** Todos los precios por bulto vivos del negocio. Sin la migración, ninguno. */
  all: async (): Promise<ListPackPrice[]> => {
    const tenantId = await getCurrentTenantId();
    if (!tenantId) return [];
    const { data, error } = await createClient()
      .from("price_list_sale_unit_prices" as never)
      .select("id, price_list_id, sale_unit_id, price")
      .eq("tenant_id", tenantId)
      .is("deleted_at", null)
      .limit(5000);
    if (error) return [];
    return ((data ?? []) as unknown as { id: string; price_list_id: string; sale_unit_id: string; price: number }[]).map(
      (r) => ({ id: r.id, priceListId: r.price_list_id, saleUnitId: r.sale_unit_id, price: Number(r.price) }),
    );
  },

  /** Fija el precio del bulto en la lista; null lo quita (vuelve al derivado). */
  set: async (priceListId: string, saleUnitId: string, price: number | null): Promise<void> => {
    const { error } = await createClient().rpc("price_list_sale_unit_price_set" as never, {
      p_list: priceListId,
      p_sale_unit: saleUnitId,
      p_price: price,
    } as never);
    if (error) throw error;
  },
};

// Nodo del árbol de categorías: la categoría + sus hijos (recursivo) + la
// profundidad (0 = nivel 1) y el total de descendientes (para los contadores).
export interface CategoryTreeNode {
  cat: Category;
  depth: number;
  children: CategoryTreeNode[];
  descendantCount: number;
}

// Arma el árbol anidado de categorías a partir de la lista plana (parent_id).
// Cada nivel se ordena alfabéticamente. Reusado por el modal de categorías para
// el listado desglosable.
export function buildCategoryTree(list: Category[]): CategoryTreeNode[] {
  const byParent = new Map<string | null, Category[]>();
  for (const c of list) {
    const k = c.parent_id ?? null;
    const arr = byParent.get(k) ?? [];
    arr.push(c);
    byParent.set(k, arr);
  }
  const build = (parent: string | null, depth: number): CategoryTreeNode[] => {
    const kids = (byParent.get(parent) ?? []).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    return kids.map((cat) => {
      const children = build(cat.id, depth + 1);
      const descendantCount = children.reduce(
        (acc, n) => acc + 1 + n.descendantCount,
        0,
      );
      return { cat, depth, children, descendantCount };
    });
  };
  return build(null, 0);
}

// Máxima profundidad permitida (10 niveles: depth 0..9).
// Es un tope de producto, no de base: en la DB `parent_id` es un self-FK sin
// límite de profundidad, así que el control vive acá y en la UI.
export const CATEGORY_MAX_DEPTH = 9;

export const categoriesApi = {
  list: async (): Promise<Category[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("categories")
      .select("*")
      .is("deleted_at", null)
      .order("name");
    if (error) throw error;
    return (data ?? []) as Category[];
  },

  create: async (input: CategoryInput): Promise<Category> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("categories")
      .insert({ name: input.name, parent_id: input.parent_id ?? null })
      .select("*")
      .single();
    if (error) throw error;
    return data as Category;
  },

  // Resuelve una ruta del árbol (raíz → hoja): reusa los nodos existentes y
  // crea los nuevos colgando del anterior. Devuelve el id de la hoja (o null).
  ensurePath: async (
    nodes: { id: string | null; name: string }[],
  ): Promise<string | null> => {
    let parent: string | null = null;
    for (const n of nodes) {
      if (n.id) {
        parent = n.id;
        continue;
      }
      const name = n.name.trim();
      if (!name) continue;
      const created: Category = await categoriesApi.create({ name, parent_id: parent });
      parent = created.id;
    }
    return parent;
  },

  rename: async (id: string, name: string): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase
      .from("categories")
      .update({ name })
      .eq("id", id);
    if (error) throw error;
  },

  softDelete: async (id: string): Promise<void> => {
    const supabase = createClient();
    const now = new Date().toISOString();
    // Baja lógica recursiva: la categoría y TODOS sus descendientes (a cualquier
    // profundidad). El .or de hijos directos dejaba nietos/bisnietos huérfanos.
    const { data: all } = await supabase
      .from("categories")
      .select("id, parent_id")
      .is("deleted_at", null);
    const childrenOf = new Map<string, string[]>();
    for (const c of all ?? []) {
      const p = (c as { parent_id: string | null }).parent_id;
      if (!p) continue;
      const arr = childrenOf.get(p) ?? [];
      arr.push((c as { id: string }).id);
      childrenOf.set(p, arr);
    }
    const ids: string[] = [];
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      ids.push(cur);
      for (const child of childrenOf.get(cur) ?? []) stack.push(child);
    }
    const { error } = await supabase
      .from("categories")
      .update({ deleted_at: now })
      .in("id", ids);
    if (error) throw error;
  },
};

export type ProductVariant = Tables<"product_variants">;

// Etiqueta corta de la variante para el carrito/ticket: "M / Rojo" (o solo "M").
export function variantLabel(v: Pick<ProductVariant, "option1" | "option2">): string {
  return v.option2 ? `${v.option1} / ${v.option2}` : v.option1;
}

// Precio efectivo de una variante: override propio o precio base del padre.
export function variantPrice(
  v: Pick<ProductVariant, "price_override">,
  basePrice: number,
): number {
  return v.price_override ?? basePrice;
}

// Fila editable de variante en el form. id ausente = alta nueva.
export interface VariantRow {
  id?: string;
  option1: string;
  option2: string | null;
  sku: string | null;
  barcode: string | null;
  price_override: number | null;
  stock: number;
}

export const variantsApi = {
  // Variantes activas de un producto, ordenadas por eje 1 / eje 2.
  list: async (productId: string): Promise<ProductVariant[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("product_variants")
      .select("*")
      .eq("product_id", productId)
      .is("deleted_at", null)
      .order("option1")
      .order("option2", { nullsFirst: true });
    if (error) throw error;
    return (data ?? []) as ProductVariant[];
  },

  // Upsert masivo: filas con id se actualizan, sin id se insertan. No borra
  // (la baja se hace explícita con remove). Persiste también variant_axes y
  // marca has_variants en el producto padre.
  bulkUpsert: async (
    productId: string,
    tenantId: string,
    rows: VariantRow[],
    axes: string[],
  ): Promise<void> => {
    const supabase = createClient();

    // Pre-check de gating (Fase D): variantes es feature gateada. Cortesía
    // client-side — corta antes de tocar la DB con un error amigable. El
    // enforcement server-side estricto para variantes llegará con RLS más fina
    // (policy sobre product_variants que invoque tenant_has_feature) en una
    // iteración posterior; por ahora la barrera dura es a nivel UI + esta RPC.
    const { data: allowed, error: gateErr } = await supabase.rpc(
      "tenant_has_feature",
      { p_key: "variantes" },
    );
    if (gateErr) throw gateErr;
    if (!allowed) {
      throw new Error(
        "Las variantes no están incluidas en tu plan. Mejorá tu plan para usarlas.",
      );
    }

    const toInsert = rows.filter((r) => !r.id);
    const toUpdate = rows.filter((r) => r.id);

    if (toInsert.length) {
      const { error } = await supabase.from("product_variants").insert(
        toInsert.map((r) => ({
          tenant_id: tenantId,
          product_id: productId,
          option1: r.option1,
          option2: r.option2,
          sku: r.sku,
          barcode: r.barcode,
          price_override: r.price_override,
          stock: r.stock,
        })),
      );
      if (error) throw error;
    }

    for (const r of toUpdate) {
      const { error } = await supabase
        .from("product_variants")
        .update({
          option1: r.option1,
          option2: r.option2,
          sku: r.sku,
          barcode: r.barcode,
          price_override: r.price_override,
          stock: r.stock,
        })
        .eq("id", r.id!)
        .eq("tenant_id", tenantId);
      if (error) throw error;
    }

    const { error: prodErr } = await supabase
      .from("products")
      .update({ has_variants: true, variant_axes: axes })
      .eq("id", productId);
    if (prodErr) throw prodErr;
  },

  // Baja lógica de una variante.
  remove: async (id: string): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase
      .from("product_variants")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", id);
    if (error) throw error;
  },
};

export type ProductSerial = Tables<"product_serials">;

export const serialsApi = {
  list: async (productId: string): Promise<ProductSerial[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("product_serials")
      .select("*")
      .eq("product_id", productId)
      .order("created_at", { ascending: false });
    if (error) throw error;
    return (data ?? []) as ProductSerial[];
  },

  add: async (productId: string, serials: string[]): Promise<void> => {
    const clean = Array.from(
      new Set(serials.map((s) => s.trim()).filter(Boolean)),
    );
    if (clean.length === 0) return;
    const supabase = createClient();
    // Ignora duplicados existentes (unique product_id+serial).
    const { error } = await supabase
      .from("product_serials")
      .upsert(
        clean.map((serial) => ({ product_id: productId, serial })),
        { onConflict: "product_id,serial", ignoreDuplicates: true },
      );
    if (error) throw error;
  },

  remove: async (id: string): Promise<void> => {
    const supabase = createClient();
    // Solo se borran los disponibles; los vendidos quedan como histórico.
    const { error } = await supabase
      .from("product_serials")
      .delete()
      .eq("id", id)
      .eq("status", "in_stock");
    if (error) throw error;
  },
};

export const brandsApi = {
  list: async (): Promise<Brand[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("brands")
      .select("*")
      .is("deleted_at", null)
      .order("name");
    if (error) throw error;
    // Se muestran siempre en mayúsculas (también las que aún no pasaron por
    // el backfill de la migración 20261206100000).
    return ((data ?? []) as Brand[])
      .map((b) => ({ ...b, name: normalizeBrandName(b.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, "es"));
  },

  // Las marcas van siempre en mayúsculas (el trigger de brands lo garantiza;
  // acá se normaliza igual para comparar). Si ya existe con otra grafía
  // ("Epson" vs "EPSON"), se devuelve la existente en vez de chocar con el
  // índice único.
  create: async (name: string): Promise<Brand> => {
    const supabase = createClient();
    const clean = normalizeBrandName(name);
    const { data, error } = await supabase
      .from("brands")
      .insert({ name: clean })
      .select("*")
      .single();
    if (error) {
      if (error.code === "23505") {
        const { data: existing } = await supabase
          .from("brands")
          .select("*")
          .eq("name", clean)
          .is("deleted_at", null)
          .maybeSingle();
        if (existing) return existing as Brand;
      }
      throw error;
    }
    return data as Brand;
  },

  update: async (id: string, name: string): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase
      .from("brands")
      .update({ name: normalizeBrandName(name) })
      .eq("id", id);
    if (error) throw error;
  },

  remove: async (id: string): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase
      .from("brands")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", id);
    if (error) throw error;
  },
};
