// @vitest-environment node
// FIS-052 (ADR-236): adjuntos de la cola system_emails. La columna guarda
// referencias a Storage; process_pending_emails descarga (service_role), arma
// el pedido a Resend / nodemailer y, si un archivo falta o se pasa de 5 MB,
// manda el email igual con un link firmado.
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  ATTACHMENT_BUCKETS,
  MAX_ATTACHMENT_BYTES,
  appendAttachmentNotice,
  buildResendBody,
  bytesToBase64,
  parseAttachmentRefs,
  resendRequest,
  resolveAttachments,
  toNodemailerAttachments,
} from "@/supabase/functions/_shared/emailAttachments";

const ROOT = path.resolve(__dirname, "..", "..");
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");
const BUCKET = "system-email-attachments";
const PDF = new TextEncoder().encode("%PDF-1.4 factura de prueba");
const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";

// Storage falso: { "<bucket>/<path>": bytes }.
function fakeAdmin(files: Record<string, Uint8Array>) {
  const download = vi.fn(async (bucket: string, p: string) => {
    const b = files[`${bucket}/${p}`];
    return b
      ? { data: new Blob([b as BlobPart]), error: null }
      : { data: null, error: { message: "Object not found" } };
  });
  const sign = vi.fn(async (bucket: string, p: string) =>
    files[`${bucket}/${p}`]
      ? {
          data: {
            signedUrl: `https://storage.test/sign/${bucket}/${p}?token=x`,
          },
          error: null,
        }
      : { data: null, error: { message: "Object not found" } },
  );
  return {
    download,
    sign,
    admin: {
      storage: {
        from: (bucket: string) => ({
          download: (p: string) => download(bucket, p),
          createSignedUrl: (p: string) => sign(bucket, p),
        }),
      },
    },
  };
}

describe("parseAttachmentRefs", () => {
  it("acepta referencias válidas del bucket privado", () => {
    const { refs, invalid } = parseAttachmentRefs([
      {
        bucket: BUCKET,
        path: "platform/inv/1.pdf",
        filename: "Factura A 0001.pdf",
        content_type: "application/pdf",
      },
    ]);
    expect(invalid).toEqual([]);
    expect(refs).toEqual([
      {
        bucket: BUCKET,
        path: "platform/inv/1.pdf",
        filename: "Factura A 0001.pdf",
        content_type: "application/pdf",
      },
    ]);
  });

  it("rechaza buckets fuera de la lista, rutas con .. y sin nombre", () => {
    const { refs, invalid } = parseAttachmentRefs([
      { bucket: "customer-files", path: "t/x.pdf", filename: "x.pdf" },
      { bucket: BUCKET, path: "../otro/x.pdf", filename: "x.pdf" },
      { bucket: BUCKET, path: "/abs.pdf", filename: "x.pdf" },
      { bucket: BUCKET, path: "platform/ok.pdf", filename: "" },
    ]);
    expect(refs).toEqual([]);
    expect(invalid.map((p) => p.reason)).toEqual([
      "bucket_not_allowed",
      "invalid_ref",
      "invalid_ref",
      "invalid_ref",
    ]);
  });

  it("limpia el nombre (sin control ni comillas) y limita el content_type a los del bucket", () => {
    const { refs } = parseAttachmentRefs([
      {
        bucket: BUCKET,
        path: "platform/a.pdf",
        filename: 'fa"c\r\ntura.pdf',
        content_type: "nope; x",
      },
      {
        bucket: BUCKET,
        path: "platform/b.html",
        filename: "b.html",
        content_type: "text/html",
      },
      {
        bucket: BUCKET,
        path: "platform/c.pdf",
        filename: "c.pdf",
        content_type: "Application/PDF",
      },
    ]);
    expect(refs[0]!.filename).toBe("fa_c_tura.pdf");
    expect(refs[0]!.content_type).toBe("application/octet-stream");
    expect(refs[1]!.content_type).toBe("application/octet-stream");
    expect(refs[2]!.content_type).toBe("application/pdf");
  });

  it("no-array o null → sin adjuntos; tope de 10", () => {
    expect(parseAttachmentRefs(null).refs).toEqual([]);
    expect(parseAttachmentRefs({}).refs).toEqual([]);
    const many = Array.from({ length: 15 }, (_, i) => ({
      bucket: BUCKET,
      path: `platform/${i}.pdf`,
      filename: `${i}.pdf`,
    }));
    expect(parseAttachmentRefs(many).refs).toHaveLength(10);
  });

  it("sólo buckets privados permitidos", () => {
    expect(ATTACHMENT_BUCKETS).toEqual([BUCKET]);
  });
});

describe("resolveAttachments", () => {
  it("descarga y codifica en base64", async () => {
    const { admin } = fakeAdmin({ [`${BUCKET}/${T1}/f.pdf`]: PDF });
    const r = await resolveAttachments(
      admin,
      [
        {
          bucket: BUCKET,
          path: `${T1}/f.pdf`,
          filename: "f.pdf",
          content_type: "application/pdf",
        },
      ],
      T1,
    );
    expect(r.problems).toEqual([]);
    expect(r.attachments).toEqual([
      {
        filename: "f.pdf",
        content: Buffer.from(PDF).toString("base64"),
        contentType: "application/pdf",
      },
    ]);
  });

  it("archivo inexistente → problema not_found, sin link (no se puede firmar)", async () => {
    const { admin } = fakeAdmin({});
    const r = await resolveAttachments(
      admin,
      [{ bucket: BUCKET, path: `${T1}/no.pdf`, filename: "no.pdf" }],
      T1,
    );
    expect(r.attachments).toEqual([]);
    expect(r.problems).toEqual([
      {
        filename: "no.pdf",
        bucket: BUCKET,
        path: `${T1}/no.pdf`,
        reason: "not_found",
        signedUrl: null,
      },
    ]);
  });

  it("pasado del tope de 5 MB → too_large con link firmado; los anteriores se adjuntan", async () => {
    const big = new Uint8Array(MAX_ATTACHMENT_BYTES - PDF.length + 1);
    const { admin, sign } = fakeAdmin({
      [`${BUCKET}/platform/a.pdf`]: PDF,
      [`${BUCKET}/platform/b.pdf`]: big,
    });
    const r = await resolveAttachments(
      admin,
      [
        { bucket: BUCKET, path: "platform/a.pdf", filename: "a.pdf" },
        { bucket: BUCKET, path: "platform/b.pdf", filename: "b.pdf" },
      ],
      null,
    );
    expect(r.attachments.map((a) => a.filename)).toEqual(["a.pdf"]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]!.reason).toBe("too_large");
    expect(r.problems[0]!.signedUrl).toContain(
      "/sign/system-email-attachments/platform/b.pdf",
    );
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it("no descarga de buckets fuera de la lista", async () => {
    const { admin, download } = fakeAdmin({ "customer-files/t/x.pdf": PDF });
    const r = await resolveAttachments(
      admin,
      [{ bucket: "customer-files", path: `${T1}/x.pdf`, filename: "x.pdf" }],
      T1,
    );
    expect(download).not.toHaveBeenCalled();
    expect(r.problems[0]!.reason).toBe("bucket_not_allowed");
  });

  it("no adjunta el archivo de OTRO negocio aunque exista (service_role saltea la RLS)", async () => {
    const { admin, download } = fakeAdmin({ [`${BUCKET}/${T2}/f.pdf`]: PDF });
    const r = await resolveAttachments(
      admin,
      [{ bucket: BUCKET, path: `${T2}/f.pdf`, filename: "f.pdf" }],
      T1,
    );
    expect(download).not.toHaveBeenCalled();
    expect(r.attachments).toEqual([]);
    expect(r.problems[0]!.reason).toBe("foreign_path");
    expect(r.problems[0]!.signedUrl).toBeNull();
    // Fila sin negocio: sólo platform/.
    const r2 = await resolveAttachments(
      admin,
      [{ bucket: BUCKET, path: `${T2}/f.pdf`, filename: "f.pdf" }],
      null,
    );
    expect(r2.problems[0]!.reason).toBe("foreign_path");
  });
});

describe("armado del envío", () => {
  it("el pedido a Resend lleva los adjuntos en base64 con su tipo (fetch mockeado)", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response("{}", { status: 200 }),
    );
    const { admin } = fakeAdmin({ [`${BUCKET}/${T1}/f.pdf`]: PDF });
    const { attachments } = await resolveAttachments(
      admin,
      [
        {
          bucket: BUCKET,
          path: `${T1}/f.pdf`,
          filename: "f.pdf",
          content_type: "application/pdf",
        },
      ],
      T1,
    );
    const res = await fetchMock(
      ...resendRequest("re_test_key", "NinjaPos <no-reply@example.test>", {
        to: "qa@example.test",
        subject: "Tu factura",
        html: "<p>hola</p>",
        attachments,
      }),
    );
    expect(res.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer re_test_key",
    );
    const sent = JSON.parse(String(init.body));
    expect(sent.to).toBe("qa@example.test");
    expect(sent.attachments).toEqual([
      {
        filename: "f.pdf",
        content: Buffer.from(PDF).toString("base64"),
        content_type: "application/pdf",
      },
    ]);
  });

  it("sin adjuntos el pedido a Resend queda igual que antes", () => {
    expect(
      buildResendBody("F <a@b.c>", { to: "x@y.z", subject: "s", html: "h" }),
    ).toEqual({
      from: "F <a@b.c>",
      to: "x@y.z",
      subject: "s",
      html: "h",
    });
  });

  it("nodemailer recibe base64 con encoding y contentType", () => {
    expect(
      toNodemailerAttachments([
        { filename: "f.pdf", content: "QUJD", contentType: "application/pdf" },
      ]),
    ).toEqual([
      {
        filename: "f.pdf",
        content: "QUJD",
        encoding: "base64",
        contentType: "application/pdf",
      },
    ]);
    expect(toNodemailerAttachments(undefined)).toEqual([]);
  });

  it("el aviso de adjuntos faltantes va antes de </body> y escapa", () => {
    const html = appendAttachmentNotice("<html><body><p>x</p></body></html>", [
      {
        filename: "<b>f.pdf",
        bucket: BUCKET,
        path: "a",
        reason: "too_large",
        signedUrl: "https://s.test/a?x=1&y=2",
      },
      {
        filename: "g.pdf",
        bucket: BUCKET,
        path: "b",
        reason: "not_found",
        signedUrl: null,
      },
    ]);
    expect(html).toMatch(/<\/div><\/body><\/html>$/);
    expect(html).toContain('href="https://s.test/a?x=1&amp;y=2"');
    expect(html).toContain("&lt;b&gt;f.pdf");
    expect(html).toContain("g.pdf (no disponible");
    expect(appendAttachmentNotice("<p>x</p>", [])).toBe("<p>x</p>");
  });

  it("bytesToBase64 coincide con Buffer en archivos grandes (por bloques)", () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 256);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  });
});

describe("process_pending_emails y la migración", () => {
  const edge = read("supabase/functions/process_pending_emails/index.ts");
  const mig = read(
    "supabase/migrations/20270204150000_fis052_system_email_attachments.sql",
  );

  it("la Edge lee la columna, resuelve, avisa y registra el incidente", () => {
    expect(edge).toContain("attachments");
    expect(edge).toContain(
      "resolveAttachments(admin, row.attachments, row.tenant_id)",
    );
    expect(edge).toContain("appendAttachmentNotice(html, res.problems)");
    expect(edge).toContain('admin.rpc("ops_incident_upsert"');
    expect(edge).toContain("fetch(...resendRequest(apiKey, from, args))");
    expect(edge).toContain("toNodemailerAttachments(attachments)");
  });

  it("el bucket es privado, con tope de 5 MB y sin policies de escritura", () => {
    expect(mig).toMatch(
      /'system-email-attachments', 'system-email-attachments', false, 5242880/,
    );
    expect(mig).not.toMatch(/for (insert|update|delete) to authenticated/);
    expect(mig).toContain(
      "(storage.foldername(name))[1] = (select current_tenant_id())::text",
    );
  });
});
