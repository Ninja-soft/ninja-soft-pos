// PRD-16 (ADR-313): importar traslados de stock por XLSX con dry-run.
//   • Parser y plantilla de la definición (origen, destino, SKU/EAN, cantidad,
//     referencia, nota) dentro del motor único (lib/import, ADR-078).
//   • Agrupado: (origen, destino, referencia) = un documento; los envíos no
//     parten un documento.
//   • Resumen del servidor (traslados, movimientos, líneas) y mensajes.
//   • Migración: guardas, RPC existentes (nunca el saldo directo), lote
//     reversible, copia fiel de _import_revert_other, grants y manifiesto.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { buildWorkbook } from "@/lib/utils/xlsxWorkbook";
import {
  buildChunks,
  buildOutcomes,
  chunkByGroup,
  mergeServerResults,
  parseImportFile,
  templateSheets,
} from "@/lib/import/engine";
import { importErrorMessage, importNoteMessage } from "@/lib/import/messages";
import { IMPORT_BATCH_ENTITY_LABEL, revertRowMessage } from "@/lib/import/revert";
import type { ServerImportResult } from "@/lib/import/types";
import { importDefinition } from "@/modules/imports/registry";
import {
  countTransferGroups,
  stockTransferImportDefinition as def,
  transferGroupKey,
  transferSummary,
  type StockTransferImportRow,
} from "@/modules/imports/stockTransfers";
import { RPC_ROLE_MANIFEST } from "../fixtures/rpcRoleManifest";

const ROOT = process.cwd();
const MIG = "supabase/migrations/20270215110000_prd16_importar_traslados.sql";
const sql = readFileSync(join(ROOT, MIG), "utf8");

async function parse(rows: Record<string, unknown>[]) {
  const [data] = templateSheets(def, { stores: ["Centro", "Norte"] });
  const wb = buildWorkbook([{ ...data!, rows }]);
  const buf = (await wb.xlsx.writeBuffer()) as ArrayBuffer;
  return parseImportFile(def, buf);
}

const line = (over: Partial<StockTransferImportRow> = {}) => ({
  origin: "Centro",
  dest: "Norte",
  sku: "YERBA",
  barcode: "",
  product: "Yerba",
  qty: 2,
  reference: "PED-1",
  notes: "",
  ...over,
});

describe("PRD-16 · definición y parser", () => {
  it("está en el catálogo con su RPC y sin feature única (traslados o depósitos según el caso)", () => {
    expect(importDefinition("stock_transfers")).toBe(def);
    expect(def.rpc).toBe("import_stock_transfers");
    expect(def.feature).toBeUndefined();
  });

  it("la plantilla vuelve a leerse sin errores", async () => {
    const wb = buildWorkbook(templateSheets(def, { stores: ["Centro", "Norte"] }));
    const res = await parseImportFile(def, (await wb.xlsx.writeBuffer()) as ArrayBuffer, { stores: ["Centro", "Norte"] });
    expect(res.fatalError).toBeNull();
    expect(res.rows.length).toBeGreaterThan(0);
    for (const r of res.rows) expect(r.errors).toEqual([]);
  });

  it("valida cada fila: producto, cantidad > 0 y origen distinto del destino", async () => {
    const res = await parse([
      line(),
      line({ sku: "", barcode: "" }),
      line({ qty: 0 }),
      line({ dest: " centro " }),
      line({ origin: "" }),
    ]);
    const [ok, noProd, zero, same, noOrigin] = res.rows;
    expect(ok!.errors).toEqual([]);
    expect(noProd!.errors.join(" ")).toMatch(/SKU o el código de barras/);
    expect(zero!.errors.join(" ")).toMatch(/mayor a cero/);
    expect(same!.errors.join(" ")).toMatch(/mismo lugar/);
    expect(noOrigin!.errors.length).toBeGreaterThan(0);
  });

  it("el payload no manda la columna de referencia del producto", async () => {
    const res = await parse([line({ notes: "Frágil" })]);
    const [chunk] = buildChunks(def, res.rows);
    expect(chunk![0]).toEqual({
      origin: "Centro", dest: "Norte", sku: "YERBA", barcode: null, qty: 2, reference: "PED-1", notes: "Frágil", _row: 2,
    });
  });
});

describe("PRD-16 · agrupado por (origen, destino, referencia)", () => {
  it("la clave ignora mayúsculas y espacios; otra referencia es otro documento", () => {
    expect(transferGroupKey({ origin: " Centro", dest: "NORTE", reference: "ped-1 " })).toBe(
      transferGroupKey({ origin: "centro", dest: "Norte", reference: "PED-1" }),
    );
    expect(transferGroupKey({ origin: "Centro", dest: "Norte", reference: "A" })).not.toBe(
      transferGroupKey({ origin: "Centro", dest: "Norte", reference: "B" }),
    );
  });

  it("un archivo de 3 traslados predice 3 documentos", () => {
    const rows = [
      line(), line({ sku: "AZUCAR" }), // traslado 1 (2 líneas)
      line({ reference: "PED-2" }), // traslado 2
      line({ origin: "Norte", dest: "Centro", reference: "PED-1" }), // traslado 3
    ];
    expect(countTransferGroups(rows)).toBe(3);
  });

  it("chunkByGroup no parte un grupo entre envíos y respeta el orden", () => {
    const items = ["a1", "b1", "a2", "c1", "b2", "c2"];
    expect(chunkByGroup(items, (s) => s[0]!, 3)).toEqual([["a1", "a2"], ["b1", "b2"], ["c1", "c2"]]);
    expect(chunkByGroup(items, (s) => s[0]!, 4)).toEqual([["a1", "a2", "b1", "b2"], ["c1", "c2"]]);
    // Un grupo más grande que el tamaño va solo.
    expect(chunkByGroup(["a", "a", "a", "b"], (s) => s, 2)).toEqual([["a", "a", "a"], ["b"]]);
  });

  it("buildChunks usa el grupo de la definición y deja afuera las filas con error", async () => {
    const res = await parse([line(), line({ reference: "PED-2" }), line({ qty: -1 }), line({ sku: "AZUCAR" })]);
    const chunks = buildChunks(def, res.rows);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.map((p) => p._row)).toEqual([2, 5, 3]);
  });
});

describe("PRD-16 · resultado del servidor", () => {
  const part = (over: Partial<ServerImportResult>): ServerImportResult => ({
    applied: false, created: 0, updated: 0, skipped: 0, errors: 0, rows: [], ...over,
  });

  it("junta traslados, movimientos y líneas de varios envíos", () => {
    const m = mergeServerResults([
      part({ created: 4, transfers: 2, moves: 0, lines: 4, batch_id: "b1" }),
      part({ created: 2, transfers: 1, moves: 1, lines: 2, batch_id: "b2" }),
    ]);
    expect(m).toMatchObject({ created: 6, transfers: 3, moves: 1, lines: 6, batchIds: ["b1", "b2"] });
    // Las demás entidades no ganan campos nuevos.
    expect(mergeServerResults([part({ created: 1 })])).not.toHaveProperty("transfers");
  });

  it("resumen: 3 traslados y N líneas", () => {
    expect(transferSummary({ transfers: 3, moves: 0, lines: 7 })).toBe("3 traslados entre sucursales, con 7 líneas");
    expect(transferSummary({ transfers: 1, moves: 1, lines: 1 })).toBe(
      "1 traslado entre sucursales y 1 movimiento entre depósitos, con 1 línea",
    );
    expect(transferSummary({ transfers: 0, moves: 0, lines: 0 })).toBeNull();
    expect(def.serverSummary!(part({ transfers: 3, lines: 5 }))).toBe("Se arman 3 traslados entre sucursales, con 5 líneas.");
    expect(def.confirmText!({ create: 5, update: 0, skip: 0, error: 1 }, true, part({ transfers: 3, lines: 5 }))).toBe(
      "Se crearon 3 traslados entre sucursales, con 5 líneas.",
    );
  });

  it("un SKU inexistente da error en esa fila, con el texto en castellano", async () => {
    const res = await parse([line(), line({ sku: "NOEXISTE" })]);
    const outcomes = buildOutcomes(
      res.rows,
      part({
        created: 1, errors: 1,
        rows: [
          { row: 2, action: "create", message: null },
          { row: 3, action: "error", message: "import_product_not_found" },
        ],
      }),
    );
    expect(outcomes.map((o) => o.action)).toEqual(["create", "error"]);
    expect(outcomes[1]!.messages[0]).toMatch(/ningún producto con ese SKU/);
  });

  it("traduce los errores y avisos propios", () => {
    expect(importErrorMessage("import_transfer_origin_not_found")).toMatch(/origen/);
    expect(importErrorMessage("import_transfer_dest_not_found")).toMatch(/destino/);
    expect(importErrorMessage("different_store")).toMatch(/sucursales distintas/);
    expect(importErrorMessage("kit_not_transferable")).toMatch(/kits/);
    expect(importErrorMessage("feature_not_in_plan: traslados")).toBe("Tu plan no incluye los traslados entre sucursales.");
    expect(importErrorMessage("store_forbidden")).toMatch(/acceso a esa sucursal/);
    expect(importNoteMessage("transfer_pending_approval")).toMatch(/aprobación|apruebe/);
    expect(importNoteMessage("origin_stock_short")).toMatch(/stock del origen/);
    expect(IMPORT_BATCH_ENTITY_LABEL.stock_transfers).toBe("Traslados de stock");
    expect(revertRowMessage("transfer_changed")).toMatch(/despachó/);
  });
});

// -----------------------------------------------------------------------------
// Migración
// -----------------------------------------------------------------------------
function fnBody(src: string, name: string): string {
  const start = src.indexOf(`create or replace function ${name}(`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = src.indexOf("\n$$;", start);
  return src.slice(start, end + 4);
}

const NEW_FNS = [
  "_import_transfer_endpoint",
  "_import_transfer_image",
  "_import_track_transfer",
  "_import_stock_transfers_run",
  "import_stock_transfers",
  "_import_revert_transfer",
  "_import_revert_other",
];

describe("PRD-16 · migración", () => {
  it("todas las funciones son SECURITY DEFINER con search_path fijo", () => {
    for (const f of NEW_FNS) {
      const body = fnBody(sql, f);
      expect(body, f).toMatch(/security definer/);
      expect(body, f).toMatch(/set search_path = public, pg_temp/);
    }
  });

  it("sólo import_stock_transfers tiene grant a authenticated; las helpers no", () => {
    const grants = [...sql.matchAll(/grant execute on function (\w+)\(/g)].map((m) => m[1]);
    expect(grants).toEqual(["import_stock_transfers"]);
    for (const f of NEW_FNS.filter((n) => n !== "import_stock_transfers")) {
      expect(sql, f).toMatch(new RegExp(`revoke all on function ${f}\\([^)]*\\) from public, anon, authenticated;`));
    }
    expect(sql).toMatch(/revoke all on function import_stock_transfers\(jsonb, boolean, text\) from public, anon;/);
  });

  it("guardas primero (_import_guard: negocio, dueño/encargado, importacion_excel) y feature + sucursal por caso", () => {
    const rpc = fnBody(sql, "import_stock_transfers");
    expect(rpc).toMatch(/v_tenant uuid := _import_guard\(null, p_rows\);/);
    const run = fnBody(sql, "_import_stock_transfers_run");
    expect(run).toMatch(/tenant_has_feature_for\(p_tenant, 'traslados'\)/);
    expect(run).toMatch(/tenant_has_feature_for\(p_tenant, 'multi_sucursal'\)/);
    expect(run).toMatch(/tenant_has_feature_for\(p_tenant, 'depositos'\)/);
    expect(run).toMatch(/user_can_access_store\(v_o\.store_id\) or user_can_access_store\(v_d\.store_id\)/);
  });

  it("crea por las RPC existentes y nunca escribe el saldo directo", () => {
    const run = fnBody(sql, "_import_stock_transfers_run");
    expect(run).toMatch(/transfer_save\(null, g\.origin::uuid, g\.dest::uuid/);
    expect(run).toMatch(/transfer_submit\(v_id\)/);
    expect(run).toMatch(/warehouse_move_create\(g\.origin::uuid, g\.dest::uuid, v_items, 'reposicion', v_note, false\)/);
    // Nunca despacha ni recibe: quedan enviados.
    expect(sql).not.toMatch(/perform transfer_dispatch|transfer_receive\(|warehouse_move_receive\(/);
    const mine = NEW_FNS.filter((f) => f !== "_import_revert_other").map((f) => fnBody(sql, f)).join("\n");
    expect(mine).not.toMatch(/update (products|product_variants|product_stock|warehouse_stock)\b/);
    expect(mine).not.toMatch(/insert into (stock_movements|product_stock|warehouse_stock)\b/);
  });

  it("dry-run con NJDRY; al aplicar deja lote y auditoría por lote", () => {
    const rpc = fnBody(sql, "import_stock_transfers");
    expect(rpc).toMatch(/raise exception 'dry_run' using errcode = 'NJDRY'/);
    expect(rpc).toMatch(/insert into import_batches[\s\S]*'stock_transfers'/);
    expect(rpc).toMatch(/set_config\('ninja\.import_batch', v_batch::text, true\)/);
    expect(rpc).toMatch(/perform _import_audit\(v_tenant, 'stock_transfers', p_file_name, v_res\)/);
    expect(sql).toMatch(/'stock_transfers'\)\); -- PRD-16/);
  });

  it("deshacer cancela por transfer_cancel / warehouse_move_cancel si nadie lo tocó", () => {
    const rev = fnBody(sql, "_import_revert_transfer");
    expect(rev).toMatch(/md5\(v_img::text\) <> r\.after_hash/);
    expect(rev).toMatch(/transfer_cancel\(r\.entity_id, 'Deshacer importación'\)/);
    expect(rev).toMatch(/warehouse_move_cancel\(r\.entity_id, 'Deshacer importación'\)/);
  });

  it("_import_revert_other es copia de 20270214100000 + sólo el bloque PRD-16", () => {
    const prd18 = readFileSync(join(ROOT, "supabase/migrations/20270214100000_prd18_reversion_importaciones.sql"), "utf8");
    const src = fnBody(prd18, "_import_revert_other");
    const mine = fnBody(sql, "_import_revert_other");
    const block =
      "  -- PRD-16: traslados y movimientos entre depósitos importados.\n" +
      "  if b.entity = 'stock_transfers' then\n" +
      "    return _import_revert_transfer(b, r);\n" +
      "  end if;\n\n";
    expect(mine).toContain(block);
    expect(mine.replace(block, "")).toBe(src);
  });

  it("ninguna migración posterior vuelve a definir _import_revert_other sin el bloque", () => {
    // La copia tiene que salir de la ÚLTIMA definición.
    const dir = join(ROOT, "supabase/migrations");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql") && f < "20270215110000")
      .filter((f) => readFileSync(join(dir, f), "utf8").includes("function _import_revert_other("));
    expect(files.sort().at(-1)).toBe("20270214100000_prd18_reversion_importaciones.sql");
  });

  it("grants.expected.json y el manifiesto de roles listan la RPC", () => {
    const grants = JSON.parse(readFileSync(join(ROOT, "supabase/security/grants.expected.json"), "utf8")) as {
      functions: { sig: string; authenticated: boolean; anon: boolean; secdef?: boolean }[];
    };
    const bySig = new Map(grants.functions.map((f) => [f.sig, f]));
    const pub = bySig.get("import_stock_transfers(p_rows jsonb, p_apply boolean, p_file_name text)");
    expect(pub).toMatchObject({ authenticated: true, anon: false, secdef: true });
    for (const s of [
      "_import_revert_transfer(b import_batches, r import_batch_rows)",
      "_import_stock_transfers_run(p_tenant uuid, p_rows jsonb, p_file text)",
      "_import_track_transfer(p_tenant uuid, p_id uuid, p_kind text, p_label text)",
      "_import_transfer_endpoint(p_tenant uuid, p_value text, OUT store_id uuid, OUT warehouse_id uuid)",
      "_import_transfer_image(p_kind text, p_tenant uuid, p_id uuid)",
    ]) {
      expect(bySig.get(s), s).toMatchObject({ authenticated: false, anon: false });
    }
    expect(RPC_ROLE_MANIFEST["import_stock_transfers(p_rows jsonb, p_apply boolean, p_file_name text)"]).toEqual({
      min: "manager",
    });
  });
});
