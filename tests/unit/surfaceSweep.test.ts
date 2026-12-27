// @vitest-environment node
// scripts/security/surface-sweep.mjs (SEC-49): guard de destino, generación de
// args, clasificación de respuestas y reporte. El barrido en sí corre en el
// job `rls` de CI contra el stack local.
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

type Arg = { name: string | null; type: string };
type Mod = {
  isLocalHost: (h: string) => boolean;
  jwtPayload: (t: string) => Record<string, unknown> | null;
  assertLocalTarget: (o: {
    apiUrl: string;
    dbUrl: string;
    keys?: string[];
  }) => void;
  parseStatusEnv: (t: string) => Record<string, string>;
  resolveEnv: (e: Record<string, string>) => {
    apiUrl: string;
    anonKey: string;
    serviceKey: string;
    dbUrl: string;
  };
  makeRng: (s?: number) => () => number;
  rngUuid: (r: () => number) => string;
  typedValue: (t: string, r: () => number) => unknown;
  buildArgs: (
    a: Arg[],
    o?: {
      mode?: "null" | "random";
      rng?: () => number;
      override?: (a: Arg) => unknown;
    },
  ) => Record<string, unknown> | null;
  isTargetParam: (n: string) => boolean;
  entityFor: (n: string) => string | null;
  idForParam: (n: string, ids: Record<string, string>) => string | undefined;
  isEmptyBody: (b: unknown) => boolean;
  classify: (s: number, b: unknown) => string;
  anonRpcSeverity: (
    f: { secdef: boolean; volatility: string },
    c: string,
    a: boolean,
  ) => string;
  anonTableSeverity: (op: string, c: string, publicOps?: string[]) => string;
  publicTablesMap: (doc: unknown) => Map<string, string[]>;
  crossTenantSeverity: (c: string, leak: boolean, info?: boolean) => string;
  infoFunctionsSet: (doc: unknown) => Set<string>;
  worst: (l: string[]) => string;
  diffCounts: (
    a: Record<string, number>,
    b: Record<string, number>,
  ) => { table: string; before: number; after: number }[];
  functionsSql: (r: string) => string;
  countsSql: (t?: string) => string;
  renderMarkdown: (r: unknown) => string;
};

const ROOT = path.resolve(__dirname, "..", "..");
let m: Mod;
beforeAll(async () => {
  m = (await import(
    /* @vite-ignore */ pathToFileURL(
      path.join(ROOT, "scripts", "security", "surface-sweep.mjs"),
    ).href
  )) as Mod;
});

const jwt = (payload: object) =>
  [
    "e30",
    Buffer.from(JSON.stringify(payload)).toString("base64url"),
    "sig",
  ].join(".");
const LOCAL = {
  apiUrl: "http://127.0.0.1:54321",
  dbUrl: "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
};

describe("guard de destino", () => {
  it("acepta sólo hosts locales", () => {
    for (const h of [
      "localhost",
      "127.0.0.1",
      "::1",
      "[::1]",
      "host.docker.internal",
      "LOCALHOST",
    ])
      expect(m.isLocalHost(h), h).toBe(true);
    for (const h of [
      "hrkditzrsavehnhngakb.supabase.co",
      "db.x.supabase.co",
      "10.0.0.1",
      "127.0.0.1.nip.io",
      "",
    ])
      expect(m.isLocalHost(h), h).toBe(false);
  });

  it("deja pasar el stack local con keys demo (sin ref)", () => {
    expect(() =>
      m.assertLocalTarget({
        ...LOCAL,
        keys: [jwt({ iss: "supabase-demo", role: "anon" })],
      }),
    ).not.toThrow();
    expect(() =>
      m.assertLocalTarget({
        apiUrl: "http://localhost:54321",
        dbUrl: "postgres://u:p@localhost:54322/postgres",
      }),
    ).not.toThrow();
  });

  it("rechaza producción, URLs vacías y protocolos raros", () => {
    expect(() =>
      m.assertLocalTarget({
        ...LOCAL,
        apiUrl: "https://hrkditzrsavehnhngakb.supabase.co",
      }),
    ).toThrow(/NUNCA contra producción/);
    expect(() =>
      m.assertLocalTarget({
        ...LOCAL,
        dbUrl:
          "postgresql://postgres:x@db.hrkditzrsavehnhngakb.supabase.co:5432/postgres",
      }),
    ).toThrow(/DB_URL apunta/);
    expect(() => m.assertLocalTarget({ ...LOCAL, apiUrl: "" })).toThrow(
      /inválida/,
    );
    expect(() => m.assertLocalTarget({ ...LOCAL, dbUrl: "" })).toThrow(
      /inválida/,
    );
    expect(() =>
      m.assertLocalTarget({ ...LOCAL, apiUrl: "ftp://127.0.0.1" }),
    ).toThrow(/protocolo/);
    expect(() =>
      m.assertLocalTarget({ ...LOCAL, dbUrl: "http://127.0.0.1:54322" }),
    ).toThrow(/protocolo/);
  });

  it("rechaza una key de proyecto hospedado aunque la URL sea local", () => {
    expect(() =>
      m.assertLocalTarget({
        ...LOCAL,
        keys: [jwt({ ref: "hrkditzrsavehnhngakb", role: "anon" })],
      }),
    ).toThrow(/proyecto/);
    expect(m.jwtPayload("no-es-jwt")).toBeNull();
  });

  it("lee las variables de CI y la salida de supabase status", () => {
    const st = m.parseStatusEnv(
      'API_URL="http://127.0.0.1:54321"\nANON_KEY="a"\nSERVICE_ROLE_KEY="s"\nDB_URL="postgresql://x@127.0.0.1:54322/postgres"\n',
    );
    expect(m.resolveEnv(st)).toEqual({
      apiUrl: "http://127.0.0.1:54321",
      anonKey: "a",
      serviceKey: "s",
      dbUrl: "postgresql://x@127.0.0.1:54322/postgres",
    });
    expect(
      m.resolveEnv({ SUPABASE_TEST_URL: "u", API_URL: "otra", DB_URL: "d" })
        .apiUrl,
    ).toBe("u");
  });
});

describe("generación de args", () => {
  it("el PRNG es determinístico y los UUID son v4", () => {
    const a = m.makeRng(7);
    const b = m.makeRng(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(m.rngUuid(m.makeRng(1))).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("un valor por tipo de Postgres; desconocidos → null", () => {
    const r = m.makeRng(3);
    expect(typeof m.typedValue("text", r)).toBe("string");
    expect(Number.isInteger(m.typedValue("integer", r))).toBe(true);
    expect(typeof m.typedValue("numeric", r)).toBe("number");
    expect(typeof m.typedValue("boolean", r)).toBe("boolean");
    expect(m.typedValue("jsonb", r)).toEqual({});
    expect(m.typedValue("date", r)).toBe("2026-01-15");
    expect(m.typedValue("timestamp with time zone", r)).toMatch(/^2026-01-15T/);
    const arr = m.typedValue("uuid[]", r) as string[];
    expect(arr).toHaveLength(1);
    expect(arr[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(m.typedValue("price_lists", r)).toBeNull();
  });

  it("buildArgs: null, aleatorio, override y args sin nombre", () => {
    const args: Arg[] = [
      { name: "p_tenant", type: "uuid" },
      { name: "p_qty", type: "integer" },
    ];
    expect(m.buildArgs(args)).toEqual({ p_tenant: null, p_qty: null });
    const rnd = m.buildArgs(args, { mode: "random", rng: m.makeRng(9) })!;
    expect(rnd.p_tenant).toMatch(/^[0-9a-f-]{36}$/);
    expect(typeof rnd.p_qty).toBe("number");
    expect(m.buildArgs(args, { mode: "random", rng: m.makeRng(9) })).toEqual(
      rnd,
    );
    const over = m.buildArgs(args, {
      mode: "random",
      override: (a) => (a.name === "p_tenant" ? "B" : undefined),
    })!;
    expect(over.p_tenant).toBe("B");
    expect(m.buildArgs([{ name: null, type: "jsonb" }])).toBeNull();
    expect(m.buildArgs([])).toEqual({});
  });

  it("parámetros de negocio / entidad y su ID del negocio B", () => {
    for (const n of [
      "p_tenant",
      "p_tenant_id",
      "p_store_id",
      "p_from_store_id",
    ])
      expect(m.isTargetParam(n), n).toBe(true);
    for (const n of ["p_token", "p_tenants", "tenant_id", "p_id", "p_identity"])
      expect(m.isTargetParam(n), n).toBe(false);
    expect(m.entityFor("p_tenant")).toBe("tenant");
    expect(m.entityFor("p_tenant_id")).toBe("tenant");
    expect(m.entityFor("p_from_store_id")).toBe("from_store");
    const ids = { tenant: "T", store: "S", product: "P" };
    expect(m.idForParam("p_tenant_id", ids)).toBe("T");
    expect(m.idForParam("p_from_store_id", ids)).toBe("S");
    expect(m.idForParam("p_parent_product_id", ids)).toBe("P");
    expect(m.idForParam("p_register_id", ids)).toBeUndefined();
  });
});

describe("clasificación y severidad", () => {
  it("clasifica respuestas del Data API", () => {
    expect(m.classify(0, "timeout")).toBe("timeout");
    expect(m.classify(401, { code: "42501" })).toBe("denied");
    expect(m.classify(403, {})).toBe("denied");
    expect(m.classify(400, { code: "42501" })).toBe("denied");
    expect(m.classify(404, { code: "PGRST202" })).toBe("not_found");
    expect(m.classify(400, { code: "P0001", message: "x" })).toBe("error");
    expect(m.classify(500, "boom")).toBe("error");
    for (const b of [null, "", [], {}, false, 0, [null], { a: null }])
      expect(m.classify(200, b), JSON.stringify(b)).toBe("empty");
    expect(m.classify(200, { ok: false, error: "forbidden" })).toBe(
      "controlled",
    );
    expect(m.classify(200, { error: "x" })).toBe("controlled");
    expect(m.classify(200, [{ id: 1 }])).toBe("data");
    expect(m.classify(200, true)).toBe("data");
    expect(m.isEmptyBody({ a: 1 })).toBe(false);
  });

  it("severidades por fase", () => {
    const secdef = { secdef: true, volatility: "s" };
    const vol = { secdef: false, volatility: "v" };
    const pure = { secdef: false, volatility: "i" };
    expect(m.anonRpcSeverity(secdef, "data", true)).toBe("allowlisted");
    expect(m.anonRpcSeverity(secdef, "denied", false)).toBe("ok");
    expect(m.anonRpcSeverity(secdef, "empty", false)).toBe("high");
    expect(m.anonRpcSeverity(vol, "empty", false)).toBe("medium");
    expect(m.anonRpcSeverity(pure, "data", false)).toBe("info");
    expect(m.anonTableSeverity("select", "empty")).toBe("ok");
    expect(m.anonTableSeverity("select", "data")).toBe("medium");
    expect(m.anonTableSeverity("insert", "empty")).toBe("high");
    expect(m.anonTableSeverity("insert", "denied")).toBe("ok");
    expect(m.anonTableSeverity("select", "data", ["select"])).toBe("allowlisted");
    expect(m.anonTableSeverity("select", "empty", ["select"])).toBe("ok");
    expect(m.anonTableSeverity("insert", "data", ["select"])).toBe("high");
    expect(m.anonTableSeverity("insert", "empty", ["select"])).toBe("high");
    expect(m.crossTenantSeverity("data", true)).toBe("high");
    expect(m.crossTenantSeverity("data", false)).toBe("review");
    expect(m.crossTenantSeverity("empty", false)).toBe("ok");
    expect(m.crossTenantSeverity("data", false, true)).toBe("info");
    expect(m.crossTenantSeverity("data", true, true)).toBe("high");
    expect(m.crossTenantSeverity("denied", false, true)).toBe("ok");
    expect(m.worst(["ok", "info", "high", "review"])).toBe("high");
    expect(m.worst(["ok", "allowlisted"])).toBe("allowlisted");
    expect(m.worst([])).toBe("ok");
  });

  it("diff de conteos por tabla", () => {
    expect(m.diffCounts({ a: 1, b: 2 }, { a: 1, b: 3, c: 1 })).toEqual([
      { table: "b", before: 2, after: 3 },
      { table: "c", before: 0, after: 1 },
    ]);
  });
});

describe("tablas públicas por diseño", () => {
  it("lee anon-public-tables.json y rechaza ops que no sean select", () => {
    const doc = JSON.parse(
      fs.readFileSync(
        path.join(ROOT, "supabase", "security", "anon-public-tables.json"),
        "utf8",
      ),
    );
    const map = m.publicTablesMap(doc);
    expect(map.get("plans")).toEqual(["select"]);
    expect(map.has("feature_flags")).toBe(false);
    const ok = { name: "t", ops: ["select"], reason: "motivo suficiente" };
    expect(() =>
      m.publicTablesMap({ tables: [{ ...ok, ops: ["insert"] }] }),
    ).toThrow();
    expect(() => m.publicTablesMap({ tables: [{ ...ok, ops: [] }] })).toThrow();
    expect(() => m.publicTablesMap({ tables: [{ ...ok, reason: "" }] })).toThrow();
    expect(() => m.publicTablesMap({ tables: [ok, ok] })).toThrow();
  });
});

describe("helpers info de la fase 3 (SEC-49d)", () => {
  const read = (f: string) =>
    JSON.parse(
      fs.readFileSync(path.join(ROOT, "supabase", "security", f), "utf8"),
    );

  it("lee sweep-info-functions.json y rechaza entradas inválidas", () => {
    const set = m.infoFunctionsSet(read("sweep-info-functions.json"));
    expect(set.has("acc_tenant_gone(p_tenant uuid)")).toBe(true);
    expect(set.has("nubceo_venta_id(p_mapping jsonb, p_sale_id uuid, p_number bigint)")).toBe(true);
    const ok = { sig: "f(p uuid)", kind: "pure_formatter", reason: "motivo suficiente" };
    expect(() => m.infoFunctionsSet({ functions: [{ ...ok, kind: "definer" }] })).toThrow();
    expect(() => m.infoFunctionsSet({ functions: [{ ...ok, reason: "" }] })).toThrow();
    expect(() => m.infoFunctionsSet({ functions: [ok, ok] })).toThrow();
  });

  it("cada entrada existe en grants.expected.json y es SECURITY INVOKER", () => {
    const fns = read("grants.expected.json").functions as { sig: string; secdef: boolean }[];
    const list = read("sweep-info-functions.json").functions as { sig: string }[];
    expect(list.length).toBeGreaterThan(0);
    for (const f of list) {
      const g = fns.find((x) => x.sig === f.sig);
      expect(g, f.sig).toBeDefined();
      expect(g!.secdef, f.sig).toBe(false);
    }
  });
});

describe("SQL y reporte", () => {
  it("el SQL de catálogo sólo acepta roles conocidos y UUIDs", () => {
    expect(m.functionsSql("anon")).toContain("has_function_privilege('anon'");
    expect(() => m.functionsSql("postgres'; drop")).toThrow();
    expect(m.countsSql("00000000-0000-0000-0000-000000000001")).toContain(
      "tenant_id = ''00000000-0000-0000-0000-000000000001''",
    );
    expect(() => m.countsSql("x' or 1=1 --")).toThrow();
    expect(m.countsSql()).not.toContain("tenant_id");
  });

  it("el markdown separa hallazgos y allowlisted", () => {
    const call = (cls: string) => [
      { mode: "null", status: 200, class: cls, sample: "[]" },
    ];
    const md = m.renderMarkdown({
      meta: {
        apiUrl: "http://127.0.0.1:54321",
        startedAt: "2026-12-27T00:00:00Z",
        durationSec: 3,
        warnings: [],
      },
      anonRpc: [
        {
          name: "public_plans",
          sig: "public_plans()",
          severity: "allowlisted",
          calls: call("data"),
        },
        {
          name: "leaky",
          sig: "leaky(p uuid)",
          severity: "high",
          calls: call("data"),
        },
        {
          name: "_pc_money",
          sig: "_pc_money(p numeric)",
          severity: "info",
          calls: call("data"),
        },
      ],
      anonTables: [
        {
          name: "plans",
          kind: "r",
          op: "select",
          status: 200,
          class: "data",
          severity: "allowlisted",
          sample: "[{}]",
        },
        {
          name: "feature_flags",
          kind: "r",
          op: "select",
          status: 200,
          class: "data",
          severity: "medium",
          sample: "[{}]",
        },
      ],
      crossTenant: [
        {
          name: "acc_tenant_gone",
          sig: "acc_tenant_gone(p_tenant uuid)",
          targetArgs: ["p_tenant"],
          status: 200,
          class: "data",
          leak: false,
          severity: "info",
          sample: "true",
        },
        {
          name: "odd_report",
          sig: "odd_report(p_store_id uuid)",
          targetArgs: ["p_store_id"],
          status: 200,
          class: "data",
          leak: false,
          severity: "review",
          sample: "{}",
        },
      ],
      sideEffects: [
        {
          phase: "anon (1-2)",
          table: "public_rate_windows",
          before: 0,
          after: 2,
        },
      ],
    });
    expect(md).toContain("| high | 1 |");
    expect(md).toContain("`leaky(p uuid)`");
    expect(md).toMatch(/Allowlisted[\s\S]*`public_plans\(\)`/);
    expect(md).toContain("`_pc_money`");
    expect(md).toMatch(/no allowlisted\)[\s\S]*`feature_flags`[\s\S]*Tablas públicas por diseño[\s\S]*`plans`/);
    expect(md).toContain("| medium | 1 |");
    expect(md).toContain("| allowlisted | 2 |");
    expect(md).toContain("`public_rate_windows`");
    expect(md).toMatch(/negocio B que devuelven datos[\s\S]*`odd_report\(p_store_id uuid\)`[\s\S]*Efectos colaterales/);
    expect(md).not.toMatch(/negocio B que devuelven datos[\s\S]*`acc_tenant_gone\(p_tenant uuid\)`[\s\S]*Efectos colaterales/);
    expect(md).toMatch(/Info · fase 3[\s\S]*`acc_tenant_gone`/);
  });
});
