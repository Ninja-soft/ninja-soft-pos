// @vitest-environment node
// =============================================================================
// SEC-65 (ADR-217): los buckets públicos de Storage sólo aceptan imágenes
// raster y con tope de tamaño. Storage valida tipo y tamaño en la subida para
// cualquier rol (también service_role), así que se prueba con el cliente admin
// en una carpeta de test y se limpia al final.
//
// Corre contra un Supabase LOCAL con las migraciones aplicadas (mismas
// variables que tests/integration/rls.test.ts). Sin ellas la suite se salta.
// NUNCA apuntar estas variables a producción: crea y borra objetos.
// =============================================================================
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env.SUPABASE_TEST_URL;
const SERVICE = process.env.SUPABASE_TEST_SERVICE_KEY;
const enabled = Boolean(URL_ && SERVICE);

const DIR = `sec65-test-${Math.random().toString(36).slice(2, 8)}`;
const PNG_1PX = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);
const RASTER = /^image\/(png|jpeg|webp|gif|avif)$/;

type B = { id: string; file_size_limit: number | null; allowed_mime_types: string[] | null };

describe.skipIf(!enabled)("buckets públicos con tipo y tamaño (SEC-65)", () => {
  let admin: SupabaseClient;
  let buckets: B[] = [];
  const uploaded: Array<[string, string]> = [];

  beforeAll(async () => {
    admin = createClient(URL_!, SERVICE!, { auth: { persistSession: false } });
    const { data, error } = await admin.storage.listBuckets();
    if (error) throw error;
    buckets = (data ?? []).filter((b) => b.public) as unknown as B[];
  });

  afterAll(async () => {
    for (const [bucket, p] of uploaded) await admin.storage.from(bucket).remove([p]);
  }, 60_000);

  it("los buckets públicos de las migraciones existen", () => {
    const ids = buckets.map((b) => b.id);
    for (const id of ["product-images", "tenant-assets", "user-avatars", "plan-assets", "ai-assets", "catalog-assets", "transfer-logos"]) {
      expect(ids).toContain(id);
    }
  });

  it("cada bucket público tiene tipos raster y tope", () => {
    for (const b of buckets) {
      expect(b.allowed_mime_types, b.id).not.toBeNull();
      expect(b.allowed_mime_types!.length, b.id).toBeGreaterThan(0);
      for (const t of b.allowed_mime_types!) expect(t, b.id).toMatch(RASTER);
      expect(b.file_size_limit, b.id).toBeGreaterThan(0);
    }
  });

  // Cada path se anota ANTES del expect: si una subida que debía fallar entra
  // (regresión), igual se borra en afterAll.
  async function put(bucket: string, p: string, body: Uint8Array, contentType: string) {
    uploaded.push([bucket, p]);
    return admin.storage.from(bucket).upload(p, body, { contentType });
  }

  it("rechazan HTML y SVG, y aceptan un PNG", async () => {
    for (const b of buckets) {
      const html = await put(b.id, `${DIR}/x.html`, new TextEncoder().encode("<script>alert(1)</script>"), "text/html");
      expect(html.error, `${b.id} html`).not.toBeNull();
      const svg = await put(b.id, `${DIR}/x.svg`, new TextEncoder().encode("<svg onload=alert(1)/>"), "image/svg+xml");
      expect(svg.error, `${b.id} svg`).not.toBeNull();
      const png = await put(b.id, `${DIR}/ok.png`, PNG_1PX, "image/png");
      expect(png.error, `${b.id} png`).toBeNull();
    }
  }, 60_000);

  it("aceptan exactamente el tope y rechazan un byte más", async () => {
    for (const b of buckets) {
      const limit = Number(b.file_size_limit);
      const exact = new Uint8Array(limit);
      exact.set(PNG_1PX);
      const ok = await put(b.id, `${DIR}/exact.png`, exact, "image/png");
      expect(ok.error, `${b.id} exact`).toBeNull();
      const big = new Uint8Array(limit + 1);
      big.set(PNG_1PX);
      const up = await put(b.id, `${DIR}/big.png`, big, "image/png");
      expect(up.error, `${b.id} big`).not.toBeNull();
      expect(up.error!.message, `${b.id} big`).toMatch(/size|exceed|large/i);
    }
  }, 120_000);
});
