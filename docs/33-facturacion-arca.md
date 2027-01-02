# Facturación electrónica con ARCA (WSFEv1)

Decisión: [ADR-072](./17-decision-log.md) · Hitos: F3 y F18 · H107 (parte) ([roadmap](./02-roadmap.md)) · Base fiscal: [32-impuestos.md](./32-impuestos.md) · Diseño previo: [15-afip-integration.md](./15-afip-integration.md)

> **Aviso normativo.** Códigos, plazos y reglas de ARCA son **orientativos** y se toman de lo que devuelve ARCA cuando es posible (`FEParamGet*`, `FchTopeInf`). Validar con el contador del negocio y la norma vigente.

## 1. Qué hace

- Cada venta completada (y el cobro en espera cuando se acredita) genera su **factura A, B o C** en una cola. La devolución genera una **nota de crédito** proporcional y la anulación de una venta facturada, una nota de crédito por lo que falta acreditar.
- **Nota de débito** (FIS-012, ADR-288): desde el detalle de una venta con factura aprobada, el dueño o un encargado hace una ND A, B o C por un recargo o un interés, con la letra de la factura, asociada a ella (`CbtesAsoc`) y con sus mismas alícuotas. No mueve stock ni cuenta corriente; la venta ya no se puede anular.
- **El cajero nunca espera a ARCA.** La venta se completa siempre; el POS le pide a la Edge que emita sin esperar la respuesta, y el cron de cada minuto procesa lo pendiente con reintentos.
- El **ticket** muestra "Factura B N° 00003-00000012", el CAE con su vencimiento y el **QR fiscal** (RG 4892). Mientras no hay CAE dice "Comprobante pendiente de autorización ARCA".
- **Contingencia CAEA** (opcional): si ARCA no responde, la factura sale al instante con el CAEA de la quincena y se informa después.
- **Monitor**: pendientes, errores con el código de ARCA y qué hacer, última conexión, reproceso, comprobantes en dead-letter, CAEA vigente, comprobantes por informar y vencimientos.

Feature de plan: `facturacion_afip` (OPTIONAL, Pro, Business y Enterprise). Requiere `impuestos_iva` (datos fiscales del negocio).

## 2. Glosario (el mismo que muestra el asistente)

| Término | En simple |
|---|---|
| ARCA | La ex AFIP. |
| Homologación | Modo de prueba de ARCA: las facturas no tienen validez fiscal, sirve para probar sin riesgo. |
| Producción | Facturas reales, con validez fiscal. |
| Certificado | La llave que autoriza a NinjaSoft a facturar en tu nombre. Dura 2 años. |
| Pedido de certificado (CSR) | El texto que NinjaSoft genera y vos subís a ARCA para que te dé el certificado. La clave privada queda guardada cifrada en NinjaSoft y nunca se muestra. |
| Alias | El nombre con el que ARCA identifica al certificado ("computador fiscal"). |
| wsfe | El servicio de ARCA de factura electrónica. Hay que autorizarlo para el certificado. |
| Punto de venta | Número de caja fiscal que das de alta en ARCA, de tipo Web Services. Cada sucursal o caja usa uno. |
| CAE | Código que da ARCA y hace válida la factura. |
| CAEA | Código anticipado por quincena para facturar cuando ARCA no responde. Necesita un punto de venta propio de tipo CAEA. |
| WSASS | Autogestión de certificados de homologación de ARCA. |
| Delegación | Autorizar a la CUIT de NinjaSoft a facturar por vos (camino A, disponible próximamente). |

## 3. Configuración paso a paso (Configuración > Facturación electrónica)

Antes: Configuración > Impuestos con **condición frente al IVA y CUIT** del negocio.

1. **Camino.** *Certificado propio* (hoy el único activo). *Delegar en NinjaSoft* aparece como "Disponible próximamente" hasta que NinjaSoft tenga su CUIT y su certificado cargados.
2. **Certificado de homologación.** "Generar pedido" crea la clave y el CSR en el servidor. Copiar el CSR, entrar a ARCA con clave fiscal, servicio **WSASS - Autogestión Certificados Homologación** (adherirlo desde el Administrador de Relaciones si no aparece), "Nuevo certificado" con el alias que muestra NinjaSoft y pegar el CSR. Copiar el certificado que devuelve y pegarlo en NinjaSoft: se valida que corresponda al pedido, que lo haya emitido "Computadores Test", la CUIT y el vencimiento.
3. **Autorizar wsfe (homologación).** En WSASS, "Crear autorización a servicio": alias del certificado, CUIT representada (la del negocio) y servicio **wsfe**. NinjaSoft muestra cada valor con botón copiar.
4. **Punto de venta.** En homologación sirve cualquier número (por ejemplo 1). Se asigna por sucursal y, si hace falta, por caja.
5. **Prueba.** "Probar conexión": certificado, permiso de acceso (WSAA), servicio en línea (FEDummy), puntos de venta y último comprobante autorizado. Cada falla dice qué pasó y qué hacer (tabla de la sección 6). Activar la facturación y hacer al menos 3 ventas de prueba (quedan aprobadas en homologación).
6. **Certificado de producción.** Igual que el paso 2 pero en **Administración de Certificados Digitales** (emisor "Computadores"), y autorizar wsfe en el **Administrador de Relaciones de Clave Fiscal**: Nueva relación, servicio Facturación Electrónica, representante el alias (computador fiscal).
7. **Punto de venta de producción.** ARCA, **Administración de puntos de venta y domicilios**: alta de un punto de venta "Factura Electrónica - Monotributo / Responsable Inscripto - Web Services" por sucursal. "Consultar en ARCA" lista los habilitados para elegirlos.
8. **Contingencia (opcional).** Dar de alta otro punto de venta exclusivo de tipo **CAEA** ("RECE para aplicativo y web services" con CAEA) y activarlo en NinjaSoft con ese número y la espera máxima (10 segundos por defecto).
9. **Activar producción.** Sólo el dueño, con el checklist completo: datos fiscales, certificado de producción vigente de la CUIT, 3 comprobantes aprobados en homologación, prueba completa en producción en los últimos 7 días y puntos de venta presentes en ARCA. Desde ahí las facturas son reales.

## 4. Cómo funciona por dentro

| Pieza | Dónde |
|---|---|
| Configuración, certificados (sólo metadata), checklist | `arca_settings`, `arca_certificates` (sin policies), RPC `arca_config_get`, `arca_settings_save`, `arca_set_environment`, `arca_certificate_delete` |
| Cola | `fiscal_documents`, `fiscal_document_events`; triggers `arca_sales_enqueue` y `arca_returns_enqueue`; RPC `arca_claim`, `arca_snapshot`, `arca_mark_sending`, `arca_apply_result`, `arca_document_retry`, `arca_enqueue_sale_manual`, `arca_enqueue_debit_note` (FIS-012: `origin = 'debit'`, `debit_reason`, `debit_key`) |
| Tickets WSAA | `arca_tickets`, `arca_platform_tickets` (sólo service_role, 12 h) |
| Plataforma (delegación) | `arca_platform` (sin valores por defecto), `arca_platform_get`, `arca_platform_store` |
| CAEA | `arca_caea`, `arca_caea_series`, `arca_caea_tasks`, `arca_caea_issue`, `arca_caea_inform_result`, `arca_caea_sin_movimiento_result` |
| Estado para el POS | `arca_status()` |
| Worker y acciones | Edge `arca_wsfe` |
| Lógica pura | `supabase/functions/_shared/arca/` (`wsaa`, `wsfe`, `comprobante`, `qr`, `pki`, `crypto`, `caea`, `errors`, `client`, `worker`, `caeaTasks`) |
| Conciliación de numeración (FIS-009) | `arca_series_checks`, `arca_series_to_check`, `arca_series_check_record`; lógica en `_shared/arca/seriesCheck.ts` |
| Cron | `arca-wsfe`, cada minuto si `arca_any_due()` (también en los minutos 7 y 37 si hay series para conciliar) |
| Reenvío con CAE (FIS-003 · ADR-244, FIS-071 · ADR-257) | flag `arca_settings.email_on_cae`; RPC `arca_cae_email_enqueue` (CAE o CAEA; sólo service_role, idempotencia `cae:{doc_id}`), barrido `arca_cae_email_claim` / `arca_cae_email_finish` (lease 120 s, backoff 2/10/30/120 min, tope 5, guarda contra `send_receipt_email`) al final del tick del cron; `_shared/arca/caeEmail.ts`; eventos `email_cae` (`encolado` / `enviado` / `fallido` / `omitido`) |

Un comprobante en el worker: foto de la venta → importes (`sale_tax_lines`) → ticket WSAA (cacheado) → si tenía número de un intento incierto, recuperación con `FECompUltimoAutorizado` + `FECompConsultar` → `FECompUltimoAutorizado` → número siguiente guardado antes de mandar → `FECAESolicitar` → aprobado con CAE y QR, rechazado con observaciones, reintento con backoff (1, 2, 4 ... 60 minutos, dead-letter a los 10 intentos) o requiere acción.

Al aprobar con CAE la factura de una venta de producción, si el negocio prendió "Reenviar la factura con CAE por email" y al cliente ya le había llegado el comprobante sin CAE (`sales.receipt_emailed_at` anterior a `approved_at`), el worker le manda un email con el número, la fecha, el total, el CAE, su vencimiento y el enlace de verificación de ARCA, con el email del negocio. Una sola vez por factura; sin PDF adjunto (ADR-244).

**Conciliación periódica de numeración (FIS-009, ADR-243).** Si alguien emite con el mismo punto de venta por fuera de NinjaSoft (otro sistema, la web de ARCA), la serie puede quedar desfasada sin que nadie lo vea hasta la próxima venta. En los minutos 7-8 y 37-38 de cada hora el tick de `arca_wsfe` pide `FECompUltimoAutorizado` de hasta 20 series (`arca_series_to_check`: emisión CAE en los últimos 60 días o con un desfasaje abierto, sin chequear hace 6 h o 1 h si dio error, sin números en vuelo; excluye el PV de CAEA y homologación con delegación) y lo graba con `arca_series_check_record`, que compara contra el último aprobado local:

- `ok`: coinciden. Si venía en desfasaje, se resuelve el incidente.
- `drift_ahead`: ARCA tiene más números. En producción: aviso al dueño (`notifications` tipo `afip`), `audit_logs` `arca_series_drift` e incidente `ops_incidents` `arca` / `series_drift:<negocio>:<ambiente>:<pv>:<tipo>`.
- `drift_behind`: NinjaSoft tiene aprobados que ARCA no tiene (otra CUIT o certificado, ambiente cruzado). Audita e incidente, sin aviso al dueño.
- `error`: ARCA no respondió o no hubo acceso; conserva el último desfasaje detectado.
- `busy` (no graba): un número en vuelo o un aprobado de hace menos de 2 minutos.

Sólo informa: nunca corrige la numeración. La próxima emisión ya toma el último de ARCA. En homologación se graba el estado, sin aviso ni incidente.

## 5. Contingencia CAEA

- Quincenas: orden 1 (días 1 a 15) y orden 2 (16 a fin de mes). Se pide el CAEA de la vigente si falta y el de la próxima dentro de los 5 días previos (`FECAEASolicitar`; si ya estaba, `FECAEAConsultar`).
- Se usa sólo si el fallo de ARCA es **cierto** antes del CAE: sin permiso de acceso, `FECompUltimoAutorizado` sin respuesta en la espera configurada, o error explícito 500 a 502. Un timeout del pedido de CAE es incierto y espera la recuperación.
- Numeración propia del punto de venta CAEA (`arca_caea_series`, sincronizada con ARCA cuando responde). QR con `tipoCodAut` "A".
- Informe con `FECAEARegInformativo` hasta la fecha tope que devuelve ARCA (hoy, 8 días corridos después del cierre de la quincena); un informe rechazado deja el comprobante en "Requiere acción". Quincena sin uso: `FECAEASinMovimientoInformar`.
- Norma (orientativo): RG 5782/2025 (CAE en línea como regla, CAEA quincenal), RG 5785/2025 (CAEA como primera opción de contingencia para Web Services) y RG 5852/2026 (vigencia desde el 1 de agosto de 2026). Confirmar con el contador si el negocio puede usarlo y desde cuándo.

## 6. Errores frecuentes

| Código | Qué pasó | Qué hacer |
|---|---|---|
| `coe.alreadyAuthenticated` / `ta_ya_emitido` | ARCA ya entregó un permiso de 12 h que NinjaSoft no tiene guardado | Esperar a que venza y reprocesar. No se reintenta solo. |
| `cms.cert.expired` | Certificado vencido | Generar un pedido nuevo y cargar el certificado. |
| `coe.notAuthorized` | El certificado no tiene autorizado wsfe | Autorizar el servicio para el alias. |
| `600`, `601` | La CUIT no está autorizada o no es la del certificado | Revisar la autorización o la delegación y la CUIT del negocio. |
| `602` en puntos de venta | ARCA no tiene puntos de venta para la CUIT | Dar de alta uno de tipo Web Services. |
| `10016` | Numeración desfasada | Se reconcilia y reintenta solo. |
| `500`, `501`, `502`, `sin_respuesta` | ARCA con problemas | Se reintenta solo; con CAEA, sale en contingencia. |
| `receptor_sin_cuit` | Factura A sin CUIT del cliente | Cargar el CUIT y reprocesar. |
| `importes_no_cierran` | El desglose de la venta no cierra | Revisar alícuotas y reprocesar. |

## 7. Operación

- **Secrets de la Edge:** `ARCA_KEY_ENC` (obligatorio, `openssl rand -base64 32`; guardarlo aparte: sin él las claves guardadas no se pueden leer). Opcionales: `ARCA_WSAA_URL_HOMO`, `ARCA_WSFE_URL_HOMO`, `ARCA_WSAA_URL_PROD`, `ARCA_WSFE_URL_PROD` (sólo dominios de ARCA o localhost).
- **Deploy:** migraciones `20261101100000`, `20261101100100`, `20261101100200` (después de ADR-068) y la Edge `arca_wsfe` con su `deno.json`.
- **Smoke test de homologación** (nunca producción):

  ```powershell
  $env:ARCA_CERT_PATH="C:\Users\<vos>\.ninja-arca\homo\ninjapos-homo.crt"
  $env:ARCA_KEY_PATH="C:\Users\<vos>\.ninja-arca\homo\ninjapos-homo.key"
  $env:ARCA_CUIT="20378923450"
  node scripts/arca-homo-smoke.mjs
  ```

  Hace WSAA (o usa el ticket guardado junto a la clave), FEDummy, `FECompUltimoAutorizado` y una Factura B de $121 en el punto de venta 1, y la consulta. `ARCA_SMOKE_ONLY=dummy` prueba sólo FEDummy. Necesita Node 22.18 o superior (ejecuta TypeScript sin compilar).
- **Fixtures SOAP grabados (FIS-004, ADR-233).** `scripts/arca-record-fixtures.mjs` graba requests y responses reales de homologación en `tests/fixtures/arca/recorded/` (`<op>-<caso>.xml`, `<op>-<caso>.request.xml` y `manifest.json`). Para regrabar:

  ```powershell
  $env:ARCA_CERT_PATH="C:\Users\<vos>\.ninja-arca\homo\ninjapos-homo.crt"
  $env:ARCA_KEY_PATH="C:\Users\<vos>\.ninja-arca\homo\ninjapos-homo.key"
  node scripts/arca-record-fixtures.mjs            # --dry-run para probarlo sin ARCA
  pnpm vitest run tests/unit/arcaRecorded.test.ts tests/unit/arcaSanitize.test.ts
  git diff --stat tests/fixtures/arca/recorded     # revisar antes de commitear
  ```

  - **Sólo homologación:** endpoints fijos (`wsaahomo`, `wswhomo`, `awshomo`); cualquier otra URL corta antes de salir a la red, y un certificado que no sea de "Computadores Test" aborta.
  - **Emite de verdad en homologación:** FEDummy, WSAA (`wsfe` y `ws_sr_constancia_inscripcion`, sólo si no hay ticket vigente en `ta-<servicio>.json` junto a la clave), `FECompUltimoAutorizado` B y A, Factura B de $121 a consumidor final, `FECompConsultar` de esa B, un pedido con número salteado (rechazo 10016), Factura A de $231,50 con 21 % y 10,5 % (receptor: `--receptor-cuit` / `ARCA_RECEPTOR_CUIT`, por defecto la CUIT del certificado; se graba como `a-observaciones`, `a-aprobado` o `a-rechazado` según lo que conteste ARCA), `FEParamGetPtosVenta`, `FEParamGetTiposIva`, `FECAEAConsultar` de la quincena en curso (no pide CAEA) y `getPersona_v2` (`--padron-cuit`, `--no-padron`). El 501 no se puede provocar: queda el sintético `CAE_TRANSITORIO`. Lo que no se pudo grabar queda en `manifest.skipped` con el motivo.
  - **Saneador** (`tests/fixtures/arca/sanitize.ts`): Token, Sign y CMS por placeholders; toda CUIT válida (también con guiones) por una falsa válida (`20000000001` la del certificado, después `20000000028`, …; la de ARCA `33693450239` queda); DNI de `DocNro` por `12345678`; CAE por `7600000000000n` y CAEA por `3100000000000n` (el mismo en la respuesta y en la consulta); razón social, nombre, apellido, domicilio, CP y CN del certificado por textos fijos; las fechas de la sesión se corren de mes para que la grabación caiga en enero de 2026 (las de catálogo, `FchDesde`/`FchHasta`, quedan). Si algo queda, `assertClean` corta y ese archivo no se escribe.
  - **Tests:** `tests/unit/arcaRecorded.test.ts` parsea cada grabado con `wsaa.ts`, `wsfe.ts` y `padron.ts` y lo cruza con el XML y con el caso; sin grabados se saltea, y siempre corre sobre la semilla sintética (el grabador contra el ARCA falso `tests/fixtures/arca/fakeArca.ts`). Los sintéticos de `tests/fixtures/arcaSoap.ts` se quedan.
- **Runner de 100 comprobantes consecutivos (FIS-006, ADR-241).** `scripts/arca-homo-runner.mjs` emite N comprobantes seguidos en homologación con el cliente de la Edge, directo contra ARCA (no usa la Edge ni la base: no deja `fiscal_documents` en ningún negocio). Lo corre Lucas con el certificado de homologación (FIS-007):

  ```powershell
  $env:ARCA_CERT_PATH="C:\Users\<vos>\.ninja-arca\homo\ninjapos-homo.crt"
  $env:ARCA_KEY_PATH="C:\Users\<vos>\.ninja-arca\homo\ninjapos-homo.key"
  node scripts/arca-homo-runner.mjs --dry-run --count 100   # ARCA falso: tiene que dar "100/100 consecutivos"
  node scripts/arca-homo-runner.mjs --count 100 --pv 1      # homologación de verdad (~10-15 min)
  ```

  - **Mezcla determinística** (`--seed`, por defecto 1; `--mix` para un subconjunto): Factura B a consumidor final, B identificada por encima del tope (`--dni`, `--cf-threshold`, por defecto $10.000.000), Factura A a un RI con 21 % y 10,5 % (`--receptor-cuit`, por defecto la del certificado), B con exento y no gravado, A con percepción de IIBB en `Tributos`, B con internos, servicios (concepto 2 con fechas) y NC parcial y total asociadas (`CbtesAsoc`) a una factura previa del lote. Con `--emisor monotributo`: Factura C y NC C. Los primeros casos recorren toda la mezcla; el resto se sortea.
  - **Por comprobante:** `FECompUltimoAutorizado` → `FECAESolicitar` con último + 1 → `FECompConsultar`, y compara número (el anterior de la serie + 1), CAE, total, fecha y documento. Al final, el último autorizado de cada serie tiene que ser el último que aprobó el runner.
  - **Reintentos** (`--max-retries`, por defecto 3, backoff 2/4/8 s): 501/502 y sin respuesta se reintentan con el mismo número; un timeout o 10016 primero consulta ese número (si ARCA lo autorizó igual, se reconcilia sin duplicar). **Corta** ante cualquier rechazo (`Errors` o resultado R), un error de configuración (600, 601, 602, WSAA), una diferencia con `FECompConsultar` o si la serie avanzó por fuera del runner (usá un punto de venta exclusivo), y explica el motivo y qué hacer.
  - **Reporte** `arca-homo-run-<fecha>.json` y `.md` junto al certificado (o `--out`, nunca dentro del repo): aprobados, observaciones, latencias p50 y p95, reintentos, series y números. Sin CUIT, token ni sign. Sale con código 0 sólo con N/N consecutivos.
  - **`--chaos`** (FIS-008, `scripts/arca/chaos.ts`): `FECAESolicitar` con timeout de 250 ms (`--chaos-emit-ms=N`) para provocar casos inciertos reales; el runner los reconcilia con `FECompConsultar` y el reporte lo marca.
  - **Guardas** (las del grabador): endpoints fijos de homologación y `assertHomologacion` antes de cada llamada, sin seguir redirects, certificado de "Computadores Test", clave y tickets (`ta-wsfe.json`, compartido con el grabador) fuera del repo.
- **Delegación:** cuando NinjaSoft tenga CUIT, el staff la carga en `/internal/arca` (CUIT, generar pedido, pegar certificado por ambiente). Recién ahí el camino A se habilita para los clientes.

## 8. Libro IVA Digital (ADR-076)

Contabilidad > **Libro IVA Digital** (`/contabilidad/libro-iva`, dueño o encargado, feature `facturacion_afip`). Elegís el mes, "Revisar el mes" y, si no hay errores, "Descargar ZIP".

- **Ventas:** comprobantes de `fiscal_documents` aprobados en **producción** (CAE o CAEA) con fecha en el mes. Importes recalculados desde `sale_tax_lines` con `breakdownFromSale` / `scaleBreakdown` (lo mismo que se mandó a ARCA) y verificados contra `imp_total`.
- **Compras:** `supplier_invoices` vigentes del mes (`vat_lines`, exento, no gravado, `other_taxes`), en pesos al tipo de cambio cargado.
- **Archivos** (ancho fijo, CRLF, ASCII): `LIBRO_IVA_DIGITAL_VENTAS_CBTE.txt` (266), `..._VENTAS_ALICUOTAS.txt` (62), `..._COMPRAS_CBTE.txt` (325), `..._COMPRAS_ALICUOTAS.txt` (84) y `LEEME.txt`. Notas de crédito en positivo; comprobantes sin IVA con alícuota 0 % en cero y código de operación E o N; compras B y C como no gravado.
- **Bloquean:** comprobantes del mes sin CAE, negocio o proveedor sin CUIT, A o M sin CUIT del cliente, CUIT inválido, alícuota inválida, totales que no cierran, IVA de compra que no corresponde al neto.
- **Piezas:** RPC `libro_iva_data` y `libro_iva_log` (migración `20261103100000`), route handler `app/api/libro-iva`, formateador `lib/tax/libroIva.ts`, zip `lib/utils/zip.ts`, pantalla `components/tax/LibroIvaDigital.tsx`.
- **Importar en el Portal IVA:** Portal IVA > Nueva declaración > período > Libro IVA > Ventas > Importar (comprobantes y alícuotas) y lo mismo en Compras. Si el Portal trae las ventas desde Mis Comprobantes, usar uno solo de los dos caminos.
- **Validar con el contador** y con una importación real: reglas del importador, compras B y C, prorrateo (pendiente) y período de imputación de compras (hoy, la fecha de emisión).

## 9. Pendiente

Con certificado real: 100 comprobantes consecutivos en homologación, recuperación ante un error transitorio real, CAEA en homologación y paso a producción de un piloto. Funcional: factura E (WSFEX), aceptación o rechazo de la FCE (wsfecred, FIS-016), homologar la moneda extranjera, venta offline del POS con CAEA local, reenvío automático del ticket con CAE por email (FIS-003). *La emisión de FCE MiPyME (201 a 213) está hecha detrás del flag `arca_fce`, apagado hasta homologarla: FIS-015 · ADR-307 (CBU, alias, transferencia SCA/ADC, vencimiento del pago, mínimo con vigencia `fce_min_amount`, cliente `fce_obligado`; no sale por CAEA).* *La factura en moneda extranjera está hecha detrás del flag `arca_moneda_extranjera`, apagado: FIS-013 · ADR-319 (`sale_set_invoice_currency` con código ARCA y cotización cargada; el worker convierte los importes, pide `FEParamGetCotizacion` del día hábil anterior y manda `MonCotiz` de ARCA con `CanMisMonExt`; más del 10 % de diferencia → requiere acción; NC/ND siguen a su factura; `imp_total` en pesos; no sale por CAEA).* *Las notas de débito están hechas: FIS-012 · ADR-288 (deuda: sin cargo en cuenta corriente ni asiento, fuera de `report_iva_ventas`).* *La actualización del ticket con el CAE y la reimpresión sugerida ("Reimprimir con CAE", nunca automática) están hechas: FIS-002 · ADR-232.*
