#!/usr/bin/env node
// =============================================================================
// Grabador de fixtures SOAP de ARCA en HOMOLOGACIÓN, saneados (FIS-004 ·
// ADR-233). Nunca toca producción: endpoints fijos a wsaahomo / wswhomo /
// awshomo y cualquier otra URL corta la corrida. Doc: docs/33 §7.
//
// Uso (Node 22.18+ o 23.6+, que ejecutan TypeScript sin compilar):
//   $env:ARCA_CERT_PATH="C:\Users\<vos>\.ninja-arca\homo\ninjapos-homo.crt"
//   $env:ARCA_KEY_PATH="C:\Users\<vos>\.ninja-arca\homo\ninjapos-homo.key"
//   node scripts/arca-record-fixtures.mjs
//
// Opciones:
//   --dry-run            ARCA falso en proceso (sin red ni certificado); escribe
//                        en una carpeta temporal salvo que se pase --out.
//   --out <dir>          carpeta de salida (por defecto tests/fixtures/arca/recorded).
//   --pv <n>             punto de venta de homologación (ARCA_PTO_VTA, por defecto 1).
//   --receptor-cuit <c>  receptor de la Factura A (ARCA_RECEPTOR_CUIT; por defecto
//                        la CUIT del certificado).
//   --padron-cuit <c>    CUIT a consultar en el padrón A5 (por defecto la del certificado).
//   --no-padron          no graba el padrón.
// Variables: ARCA_CUIT (si el certificado no la trae), ARCA_TA_PATH_DIR (dónde
// se guardan los tickets ta-<servicio>.json; por defecto junto a la clave).
//
// Emite de verdad en homologación: una Factura B de $121, una Factura A de
// $231,50 y un pedido con número salteado (rechazo 10016). No imprime la
// clave, ni el token, ni el sign; los archivos se escriben sólo si pasan el
// saneador.
// =============================================================================
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_OUT = path.join(ROOT, "tests", "fixtures", "arca", "recorded");

export function parseArgs(argv) {
  const o = { dryRun: false, out: null, pv: null, receptorCuit: null, padronCuit: null, padron: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v == null || v.startsWith("--")) throw new Error(`Falta el valor de ${a}`);
      return v;
    };
    if (a === "--dry-run") o.dryRun = true;
    else if (a === "--out") o.out = next();
    else if (a === "--pv") o.pv = Number(next());
    else if (a === "--receptor-cuit") o.receptorCuit = next();
    else if (a === "--padron-cuit") o.padronCuit = next();
    else if (a === "--no-padron") o.padron = false;
    else throw new Error(`Opción desconocida: ${a}`);
  }
  if (o.pv != null && !(Number.isInteger(o.pv) && o.pv > 0)) throw new Error("--pv tiene que ser un entero positivo");
  return o;
}

/** Escritura en una carpeta: clear() borra sólo lo que deja el grabador (*.xml y manifest.json). */
export function dirWriter(dir) {
  return {
    clear() {
      fs.mkdirSync(dir, { recursive: true });
      const existing = fs.readdirSync(dir);
      // Sólo se limpia una carpeta del grabador (con su manifest) o una sin XML ajenos.
      if (!existing.includes("manifest.json") && existing.some((f) => f.endsWith(".xml"))) {
        throw new Error(`${dir} tiene XML que no son del grabador (falta manifest.json): elegí otra carpeta con --out`);
      }
      for (const f of existing) {
        if (f.endsWith(".xml") || f === "manifest.json") fs.rmSync(path.join(dir, f));
      }
    },
    write(name, content) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    },
  };
}

export function isInside(root, p) {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function fileTickets(dir) {
  const file = (service) => path.join(dir, `ta-${service}.json`);
  return {
    get(service) {
      try {
        return JSON.parse(fs.readFileSync(file(service), "utf8"));
      } catch {
        return null;
      }
    },
    set(service, ticket) {
      fs.writeFileSync(file(service), JSON.stringify(ticket), { mode: 0o600 });
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { recordFixtures, HOMO_ENDPOINTS } = await import("./arca/recorder.ts");
  const log = (l) => console.log(l);
  let deps;

  if (args.dryRun) {
    const { createFakeArca } = await import("../tests/fixtures/arca/fakeArca.ts");
    const out = args.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "arca-recorded-dry-"));
    const mem = new Map();
    console.log(`Grabador ARCA · DRY-RUN (ARCA falso en proceso) → ${out}`);
    deps = {
      fetch: createFakeArca().fetch,
      source: "dry-run",
      cuit: "30500000003",
      signTra: () => "CMS-DE-PRUEBA-DRY-RUN",
      tickets: { get: (s) => mem.get(s) ?? null, set: (s, t) => mem.set(s, t) },
      ...dirWriter(out),
      log,
      out,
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
      throw new Error(`El certificado no es de homologación (emisor ${info.issuerCn}): el grabador no corre con uno de producción`);
    }
    if (!keyMatchesCert(certPem, keyPem)) throw new Error("La clave no corresponde al certificado");
    const cuit = (process.env.ARCA_CUIT ?? info.cuit ?? "").replace(/\D/g, "");
    if (!/^\d{11}$/.test(cuit)) throw new Error("No se pudo leer la CUIT del certificado: pasala en ARCA_CUIT");
    const taDir = path.resolve(process.env.ARCA_TA_PATH_DIR ?? path.dirname(keyPath));
    if (isInside(ROOT, path.resolve(keyPath)) || isInside(ROOT, taDir)) {
      throw new Error("La clave y los tickets (ta-*.json) tienen que estar fuera del repo");
    }
    const out = args.out ?? DEFAULT_OUT;
    console.log(`Grabador ARCA · homologación · ${HOMO_ENDPOINTS.wsfe} → ${out}`);
    console.log(`  Certificado de homologación · vence ${info.notAfter.slice(0, 10)}`);
    deps = {
      // Sin seguir redirects: un 3xx no puede llevar la corrida a otro host.
      fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
      source: "homologacion",
      cuit,
      signTra: (service) => signCms(buildTra(service), certPem, keyPem),
      tickets: fileTickets(taDir),
      secrets: [info.subjectCn, info.serial, info.fingerprintSha256, info.subject].filter(Boolean),
      ...dirWriter(out),
      log,
      out,
    };
  }

  const pv = args.pv ?? (process.env.ARCA_PTO_VTA ? Number(process.env.ARCA_PTO_VTA) : undefined);
  const m = await recordFixtures({
    ...deps,
    pv,
    receptorCuitA: args.receptorCuit ?? process.env.ARCA_RECEPTOR_CUIT ?? undefined,
    padronCuit: args.padron ? (args.padronCuit ?? undefined) : null,
  });
  console.log(`Listo: ${m.entries.length} casos grabados en ${deps.out} (${m.skipped.length} sin grabar).`);
  console.log("Siguiente: pnpm vitest run tests/unit/arcaRecorded.test.ts tests/unit/arcaSanitize.test.ts y revisar el diff.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`  FAIL ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
