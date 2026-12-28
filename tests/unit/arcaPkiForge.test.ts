// @vitest-environment node
// OPS-47: node-forge ≥ 1.4.4 en la firma CMS del TRA (WSAA) y en la lectura de
// certificados. Certificados y claves se generan acá, autofirmados y
// descartables: nunca se usan certificados reales.
// La firma se verifica también con node:crypto (otro verificador que forge).
import { readFileSync } from "node:fs";
import { createHash, createPublicKey, verify as nodeVerify } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import forge from "node-forge";
import { buildTra } from "@/supabase/functions/_shared/arca/wsaa";
import { buildCsr, csrInfo, generateKeyPem, keyMatchesCert, parseCertificate, readCms, signCms } from "@/supabase/functions/_shared/arca/pki";

const EDGES = ["arca_wsfe", "arca_padron", "platform_billing"] as const;

function semver(v: string): number[] {
  return v.split(".").map((n) => Number.parseInt(n, 10));
}
function atLeast(v: string, min: string): boolean {
  const a = semver(v);
  const b = semver(min);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

function selfSignedFor(keyPem: string, cuit: string) {
  const key = forge.pki.privateKeyFromPem(keyPem) as forge.pki.rsa.PrivateKey;
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  cert.serialNumber = "01";
  const now = Date.now();
  cert.validity.notBefore = new Date(now - 86_400_000);
  cert.validity.notAfter = new Date(now + 30 * 86_400_000);
  const subject = [
    { shortName: "CN", value: "ops47test" },
    { name: "serialNumber", value: `CUIT ${cuit}` },
  ];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.sign(key, forge.md.sha256.create());
  return forge.pki.certificateToPem(cert);
}

let keyPem: string;
let certPem: string;

beforeAll(async () => {
  // Mismo camino que la Edge: WebCrypto RSA 2048 → PKCS#8 PEM.
  keyPem = await generateKeyPem();
  certPem = selfSignedFor(keyPem, "20378923450");
}, 60_000);

describe("versión de node-forge (OPS-47)", () => {
  it("node_modules y los deno.json de las Edges usan la misma versión, ≥ 1.4.4", () => {
    const installed = (JSON.parse(readFileSync("node_modules/node-forge/package.json", "utf8")) as { version: string }).version;
    expect(atLeast(installed, "1.4.4")).toBe(true);
    for (const fn of EDGES) {
      const deno = JSON.parse(readFileSync(`supabase/functions/${fn}/deno.json`, "utf8")) as { imports: Record<string, string> };
      expect(deno.imports["node-forge"], fn).toBe(`npm:node-forge@${installed}`);
    }
    const lock = readFileSync("supabase/functions/arca_wsfe/deno.lock", "utf8");
    expect(lock).toContain(`"npm:node-forge@${installed}"`);
    expect(lock).not.toMatch(/node-forge@1\.3\./);
  });
});

describe("firma CMS del TRA con node-forge actual", () => {
  it("SignedData attached, SHA-256, atributos firmados y firma válida con node:crypto", () => {
    const tra = buildTra("wsfe", new Date("2026-12-27T15:00:00Z"));
    const cms = signCms(tra, certPem, keyPem);
    expect(cms).toMatch(/^[A-Za-z0-9+/]+=*$/);

    const der = forge.util.decode64(cms);
    const root = forge.asn1.fromDer(der);
    // ContentInfo { contentType = signedData, [0] SignedData }
    const rootVal = root.value as forge.asn1.Asn1[];
    expect(forge.asn1.derToOid(rootVal[0]!.value as string)).toBe(forge.pki.oids.signedData);

    const msg = forge.pkcs7.messageFromAsn1(root) as unknown as {
      certificates: forge.pki.Certificate[];
      rawCapture: {
        authenticatedAttributes: forge.asn1.Asn1[];
        signature: string;
        digestAlgorithm: string;
        contentType: string;
      };
    };
    expect(forge.asn1.derToOid(msg.rawCapture.digestAlgorithm)).toBe(forge.pki.oids.sha256);
    expect(forge.asn1.derToOid(msg.rawCapture.contentType)).toBe(forge.pki.oids.data);
    expect(msg.certificates).toHaveLength(1);

    // El TRA va adentro (attached) y se lee tal cual.
    const read = readCms(cms);
    expect(read.content).toBe(tra);
    expect(read.signerCuit).toBe("20378923450");

    // Atributos firmados: contentType=data, messageDigest=SHA-256(TRA), signingTime.
    const attrs = new Map<string, forge.asn1.Asn1>();
    for (const a of msg.rawCapture.authenticatedAttributes) {
      const [oid, set] = a.value as forge.asn1.Asn1[];
      attrs.set(forge.asn1.derToOid(oid!.value as string), (set!.value as forge.asn1.Asn1[])[0]!);
    }
    expect(forge.asn1.derToOid(attrs.get(forge.pki.oids.contentType as string)!.value as string)).toBe(forge.pki.oids.data);
    const digest = createHash("sha256").update(Buffer.from(tra, "utf8")).digest("binary");
    expect(attrs.get(forge.pki.oids.messageDigest as string)!.value).toBe(digest);
    expect(attrs.has(forge.pki.oids.signingTime as string)).toBe(true);

    // Firma RSA PKCS#1 v1.5 sobre el DER del SET de atributos, verificada con node:crypto.
    const set = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, msg.rawCapture.authenticatedAttributes);
    const signedBytes = Buffer.from(forge.asn1.toDer(set).getBytes(), "binary");
    // Con la clave del certificado EMBEBIDO en el CMS, que tiene que ser el nuestro.
    const embeddedPem = forge.pki.certificateToPem(msg.certificates[0]!);
    expect(parseCertificate(embeddedPem).fingerprintSha256).toBe(parseCertificate(certPem).fingerprintSha256);
    const pub = createPublicKey(embeddedPem);
    expect(nodeVerify("sha256", signedBytes, pub, Buffer.from(msg.rawCapture.signature, "binary"))).toBe(true);
    // Y un byte cambiado no verifica.
    const tampered = Buffer.from(signedBytes);
    tampered.writeUInt8(tampered.readUInt8(tampered.length - 1) ^ 0x01, tampered.length - 1);
    expect(nodeVerify("sha256", tampered, pub, Buffer.from(msg.rawCapture.signature, "binary"))).toBe(false);
  });

  it("clave PKCS#8 de WebCrypto: corresponde al certificado y firma el CSR", () => {
    expect(keyPem).toContain("-----BEGIN PRIVATE KEY-----");
    expect(keyMatchesCert(certPem, keyPem)).toBe(true);
    const csr = buildCsr(keyPem, { cuit: "20378923450", organization: "Prueba SA", alias: "ops47" });
    expect(csrInfo(csr).verified).toBe(true);
  });

  it("PEM con CRLF y espacios: forge lo lee directo y también vía normalizePem (pem.decode más estricto desde 1.5.0)", () => {
    const pasted = `  ${certPem.replace(/\n/g, "\r\n")}  \r\n`;
    expect(forge.pki.certificateFromPem(certPem.replace(/\n/g, "\r\n")).serialNumber).toBe("01");
    expect(parseCertificate(pasted).cuit).toBe("20378923450");
  });
});
