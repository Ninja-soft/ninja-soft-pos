#!/usr/bin/env node
// =============================================================================
// Runner de N comprobantes consecutivos en HOMOLOGACIÓN de ARCA (FIS-006 ·
// ADR-241). Nunca toca producción: endpoints fijos a wsaahomo / wswhomo y
// cualquier otra URL corta la corrida (guardas del grabador, FIS-004). No usa
// la Edge ni la base. Doc: docs/33 §7.
//
// Uso (Node 22.18+ o 23.6+, que ejecutan TypeScript sin compilar):
//   $env:ARCA_CERT_PATH="C:\Users\<vos>\.ninja-arca\homo\ninjapos-homo.crt"
//   $env:ARCA_KEY_PATH="C:\Users\<vos>\.ninja-arca\homo\ninjapos-homo.key"
//   node scripts/arca-homo-runner.mjs --count 100
//
// Opciones:
//   --count <n>          comprobantes a emitir (1 a 1000, por defecto 100).
//   --pv <n>             punto de venta de homologación (ARCA_PTO_VTA, por defecto 1).
//                        Conviene uno exclusivo: si otro proceso emite en la serie, corta.
//   --mix <casos>        lista separada por comas (por defecto todos los del emisor):
//                        cf, cf_identificado, a_ri, exento_no_gravado, percepcion_iibb,
//                        internos, servicios, nc_parcial, nc_total.
//   --seed <n>           semilla de la mezcla (por defecto 1): misma semilla, misma corrida.
//   --emisor ri|monotributo   ri (por defecto): A y B; monotributo: C.
//   --receptor-cuit <c>  receptor de las A (ARCA_RECEPTOR_CUIT; por defecto la CUIT del certificado).
//   --dni <n>            DNI de la B identificada por encima del tope (por defecto 20111222).
//   --cf-threshold <$>   tope de identificación a consumidor final (por defecto 10000000).
//   --max-retries <n>    reintentos por comprobante, transitorios y 10016 (por defecto 3).
//   --out <dir>          carpeta del reporte (por defecto junto al certificado; nunca dentro del repo).
//   --chaos              timeouts muy cortos (FIS-008, scripts/arca/chaos.ts): el
//                        FECAESolicitar se corta antes de la respuesta para provocar
//                        casos inciertos reales; --chaos-emit-ms=N ajusta el corte.
//   --dry-run            ARCA falso en proceso (sin red ni certificado); reporte en una
//                        carpeta temporal salvo --out.
// Variables: ARCA_CUIT (si el certificado no la trae), ARCA_TA_PATH_DIR (tickets
// ta-wsfe.json; por defecto junto a la clave, compartidos con el grabador).
//
// Deja arca-homo-run-<fecha>.json y .md (aprobados, observaciones, latencias
// p50 / p95, reintentos y números). Sin CUIT, token ni sign. Sale con código 0
// sólo si quedaron N/N consecutivos.
// =============================================================================
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fileTickets, isInside } from "./arca-record-fixtures.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KINDS = ["cf", "cf_identificado", "a_ri", "exento_no_gravado", "percepcion_iibb", "internos", "servicios", "nc_parcial", "nc_total"];

export function parseArgs(argv) {
  const o = {
    dryRun: false,
    count: 100,
    pv: null,
    mix: null,
    seed: 1,
    emisor: "ri",
    receptorCuit: null,
    dni: null,
    cfThreshold: null,
    maxRetries: null,
    out: null,
    chaos: false,
  };
  const int = (a, v, min, max) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${a} tiene que ser un entero entre ${min} y ${max}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v == null || v.startsWith("--")) throw new Error(`Falta el valor de ${a}`);
      return v;
    };
    if (a === "--dry-run") o.dryRun = true;
    else if (a === "--chaos") o.chaos = true;
    else if (/^--chaos-emit-ms=\d+$/.test(a)) continue; // lo valida wsfeTimeoutsFromArgs
    else if (a.startsWith("--chaos-emit-ms")) throw new Error("Usá --chaos-emit-ms=N (milisegundos)");
    else if (a === "--count") o.count = int(a, next(), 1, 1000);
    else if (a === "--pv") o.pv = int(a, next(), 1, 99998);
    else if (a === "--seed") o.seed = int(a, next(), 0, 2 ** 31);
    else if (a === "--max-retries") o.maxRetries = int(a, next(), 0, 10);
    else if (a === "--cf-threshold") o.cfThreshold = int(a, next(), 1, 1e12);
    else if (a === "--mix") {
      const v = next();
      o.mix = v === "all" ? null : v.split(",").map((s) => s.trim()).filter(Boolean);
      for (const k of o.mix ?? []) if (!KINDS.includes(k)) throw new Error(`Caso desconocido en --mix: ${k} (válidos: ${KINDS.join(", ")})`);
    } else if (a === "--emisor") {
      o.emisor = next();
      if (o.emisor !== "ri" && o.emisor !== "monotributo") throw new Error("--emisor tiene que ser ri o monotributo");
    } else if (a === "--receptor-cuit") o.receptorCuit = next();
    else if (a === "--dni") o.dni = next();
    else if (a === "--out") o.out = next();
    else throw new Error(`Opción desconocida: ${a}`);
  }
  return o;
}

/** Nombre del reporte: arca-homo-run-AAAA-MM-DDTHH-MM-SS. */
export function reportBase(d) {
  return `arca-homo-run-${d.toISOString().slice(0, 19).replace(/:/g, "-")}`;
}

/** Escribe .json y .md; el reporte nunca queda dentro del repo. */
export function writeReport(dir, report, markdown) {
  const abs = path.resolve(dir);
  if (isInside(ROOT, abs)) throw new Error("El reporte va fuera del repo (junto al certificado): elegí otra carpeta con --out");
  fs.mkdirSync(abs, { recursive: true });
  const base = path.join(abs, reportBase(new Date(report.startedAt)));
  fs.writeFileSync(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(`${base}.md`, markdown);
  return base;
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const { runHomologacion, reportMarkdown } = await import("./arca/runner.ts");
  const { wsfeTimeoutsFromArgs } = await import("./arca/chaos.ts");
  const timeouts = wsfeTimeoutsFromArgs(argv);
  const { HOMO_ENDPOINTS } = await import("./arca/recorder.ts");
  const log = (l) => console.log(l);
  let deps;
  let out;

  if (args.dryRun) {
    const { createFakeArca } = await import("../tests/fixtures/arca/fakeArca.ts");
    out = args.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "arca-homo-run-dry-"));
    const mem = new Map();
    console.log(`Runner ARCA · DRY-RUN (ARCA falso en proceso) · ${args.count} comprobantes`);
    deps = {
      fetch: createFakeArca({ approveA: true, echoConsulta: true }).fetch,
      source: "dry-run",
      cuit: "30500000003",
      signTra: () => "CMS-DE-PRUEBA-DRY-RUN",
      tickets: { get: (s) => mem.get(s) ?? null, set: (s, t) => mem.set(s, t) },
      retryDelayMs: 0,
    };
  } else {
    const { parseCertificate, signCms, keyMatchesCert } = await import("../supabase/functions/_shared/arca/pki.ts");
    const { buildTra } = await import("../supabase/functions/_shared/arca/wsaa.ts");
    const { EXPECTED_ISSUER_CN } = await import("../supabase/functions/_shared/arca/config.ts");
    const certPath = process.env.ARCA_CERT_PATH;
    const keyPath = process.env.ARCA_KEY_PATH;
    if (!certPath || !keyPath) throw new Error("Faltan ARCA_CERT_PATH y ARCA_KEY_PATH (o usá --dry-run)");
    const certPem = fs.readFileSync(certPath, "utf8");
    const keyPem = fs.readFileSync(keyPath, "utf8");
    const info = parseCertificate(certPem);
    if (info.issuerCn !== EXPECTED_ISSUER_CN.homologacion) {
      throw new Error(`El certificado no es de homologación (emisor ${info.issuerCn}): el runner no corre con uno de producción`);
    }
    if (!keyMatchesCert(certPem, keyPem)) throw new Error("La clave no corresponde al certificado");
    const cuit = (process.env.ARCA_CUIT ?? info.cuit ?? "").replace(/\D/g, "");
    if (!/^\d{11}$/.test(cuit)) throw new Error("No se pudo leer la CUIT del certificado: pasala en ARCA_CUIT");
    const taDir = path.resolve(process.env.ARCA_TA_PATH_DIR ?? path.dirname(keyPath));
    if (isInside(ROOT, path.resolve(keyPath)) || isInside(ROOT, taDir)) {
      throw new Error("La clave y los tickets (ta-*.json) tienen que estar fuera del repo");
    }
    out = args.out ?? path.dirname(path.resolve(certPath));
    console.log(`Runner ARCA · homologación · ${HOMO_ENDPOINTS.wsfe} · ${args.count} comprobantes`);
    console.log(`  Certificado de homologación · vence ${info.notAfter.slice(0, 10)}`);
    deps = {
      // Sin seguir redirects: un 3xx no puede llevar la corrida a otro host.
      fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
      source: "homologacion",
      cuit,
      signTra: (service) => signCms(buildTra(service), certPem, keyPem),
      tickets: fileTickets(taDir),
    };
  }
  if (timeouts.chaos) console.log(`  CAOS: FECAESolicitar con timeout de ${timeouts.emitTimeoutMs} ms (consultas ${timeouts.queryTimeoutMs} ms)`);
  // Antes de emitir nada: la carpeta del reporte tiene que estar fuera del repo.
  if (isInside(ROOT, path.resolve(out))) throw new Error("El reporte va fuera del repo (junto al certificado): elegí otra carpeta con --out");

  const pv = args.pv ?? (process.env.ARCA_PTO_VTA ? Number(process.env.ARCA_PTO_VTA) : undefined);
  const report = await runHomologacion({
    ...deps,
    count: args.count,
    pv,
    seed: args.seed,
    emisor: args.emisor,
    mix: args.mix,
    receptorCuitA: args.receptorCuit ?? process.env.ARCA_RECEPTOR_CUIT ?? undefined,
    dni: args.dni ?? undefined,
    cfThreshold: args.cfThreshold ?? undefined,
    maxRetries: args.maxRetries ?? undefined,
    ...(timeouts.chaos ? { chaos: true, queryTimeoutMs: timeouts.queryTimeoutMs, emitTimeoutMs: timeouts.emitTimeoutMs } : {}),
    log,
  });
  const base = writeReport(out, report, reportMarkdown(report));
  console.log(`Reporte: ${base}.json y .md`);
  console.log(report.summary);
  if (!report.consecutive) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`  FAIL ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
