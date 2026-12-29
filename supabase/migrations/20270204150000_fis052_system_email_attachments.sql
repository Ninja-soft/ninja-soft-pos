-- FIS-052 (ADR-236): adjuntos en la cola de emails de sistema.
--
-- system_emails.attachments guarda REFERENCIAS a Storage, nunca el binario:
--   [{"bucket": "...", "path": "...", "filename": "...", "content_type": "..."}]
-- process_pending_emails las descarga con service_role al despachar (tope de
-- 5 MB por email). Si un archivo falta o se pasa del tope, el email sale sin
-- ese adjunto, con un link firmado (72 h) y un incidente en ops_incidents ('edge').
-- La Edge sólo adjunta rutas del negocio de la fila (<tenant_id>/...) o platform/.
--
-- Bucket privado nuevo `system-email-attachments` (SEC-65: los públicos sólo
-- llevan imágenes). Ruta: <tenant_id>/<...> para documentos de un negocio o
-- platform/<...> para los de la plataforma. Escribe sólo service_role (sin
-- policies de escritura); lee el dueño del negocio de su carpeta. El staff
-- interno no lee por RLS: lo sirve el server/Edge con service_role.
--
-- Compatible hacia atrás (expand): columna nullable, sin cambios en las
-- funciones que encolan. El process_pending_emails viejo la ignora.

alter table public.system_emails
  add column if not exists attachments jsonb;

alter table public.system_emails
  drop constraint if exists system_emails_attachments_shape;
alter table public.system_emails
  add constraint system_emails_attachments_shape check (
    attachments is null
    or (jsonb_typeof(attachments) = 'array' and jsonb_array_length(attachments) <= 10)
  );

comment on column public.system_emails.attachments is
  'FIS-052 (ADR-236): lista de {bucket, path, filename, content_type} en Storage (nunca el binario). Máx. 10; process_pending_emails adjunta hasta 5 MB por email.';

-- ---------------------------------------------------------------------------
-- Bucket privado
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('system-email-attachments', 'system-email-attachments', false, 5242880,
        array['application/pdf', 'application/xml', 'text/xml', 'text/plain', 'text/csv',
              'image/png', 'image/jpeg'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Lectura: el dueño del negocio actual, sólo su carpeta. Sin policies de
-- insert/update/delete: escribe service_role (que saltea RLS).
drop policy if exists "system_email_attachments_read" on storage.objects;
create policy "system_email_attachments_read" on storage.objects for select to authenticated
  using (bucket_id = 'system-email-attachments'
         and (storage.foldername(name))[1] = (select current_tenant_id())::text
         and (select stock_my_role()) = 'owner');
