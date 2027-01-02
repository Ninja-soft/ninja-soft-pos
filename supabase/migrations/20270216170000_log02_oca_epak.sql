-- =============================================================================
-- LOG-02 · OCA e-Pak (SOAP): cotización, alta, etiqueta y seguimiento (ADR-323)
-- =============================================================================
-- El adaptador `_shared/shipping/oca.ts` deja de ser esqueleto y sigue la
-- documentación pública de OCA Developers, sección e-Pak
-- (https://developers.oca.com.ar/epak.html, sin número de versión publicado,
-- consultada el 2027-01-01; contrato: WSDL público de Oep_TrackEPak.asmx,
-- namespace #Oca_e_Pak). No se validó contra OCA (no hay credenciales): la
-- logística SIGUE en status 'skeleton' para todos y sólo opera para un
-- negocio con el flag de piloto prendido desde internal (Negocios → el
-- negocio → Feature flags).
--
--   A) Flag `shipping_oca` en el catálogo feature_flags, default false
--      (estrategia per_tenant de docs/07). Lo lee shipping_pilot_flag_on
--      (LOG-01, genérica por 'shipping_' || provider): _shipping_feature_check
--      NO se redefine, y shipping_effective_connections (LOG-03) ya lista un
--      esqueleto con su flag: NO se redefine. No es feature de plan: la key de
--      plan `oca` (OPTIONAL, Pro, Business y Enterprise, ADR-103) se sigue
--      exigiendo.
--   B) Capacidades de oca según la doc: cotiza (Tarifar_Envio_Corporativo),
--      etiqueta sólo PDF (ObtenerEtiquetasZPL no documenta su respuesta),
--      centros por CP, tracking por pieza (polling con
--      shipping_track_schedule: track=true), anulación, sin webhooks, y el
--      alta agenda el retiro (pickup=true). Coincide con la semilla de
--      20261110300100; se reafirma para que quede explícito.
--
-- Sin funciones SQL nuevas ni redefinidas: no cambia grants.expected.json ni
-- el manifiesto de roles.
--
-- Rollback: borrar la fila `shipping_oca` del catálogo (cascadea los
-- overrides). Las capacidades son las de 20261110300100.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A) Catálogo
-- -----------------------------------------------------------------------------
insert into feature_flags (key, description, default_enabled)
values ('shipping_oca', '[per_tenant] Piloto de OCA e-Pak por SOAP (LOG-02). Apagada hasta validar con una cuenta real (LOG-H01).', false)
on conflict (key) do nothing;

-- -----------------------------------------------------------------------------
-- B) Capacidades documentadas de OCA e-Pak
-- -----------------------------------------------------------------------------
update shipping_providers
   set capabilities = '{"quote":true,"label":true,"points":true,"track":true,"cancel":true,"webhooks":false,"pickup":true}'::jsonb,
       label_formats = array['pdf']
 where key = 'oca';
