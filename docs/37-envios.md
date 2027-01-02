# 37 · Envíos y logística

> Fase 1 (ADR-103, F19 · H121). Qué hace el módulo, qué tiene que tramitar el dueño con cada logística y qué quedó verificado contra cada API.

## 1. Qué hace

- **Configuración > Envíos**: conectar cada logística con las credenciales del contrato del negocio, para todo el negocio o para una sucursal (la sucursal pisa al negocio, como los medios de pago). Botón **Probar** antes de guardar. Ambiente de prueba o producción.
- **Envíos** (menú Operación): crear un envío desde una venta del POS (por número de venta), un pedido o a mano; cotizar entre las logísticas conectadas de la sucursal; elegir servicio (a domicilio o a sucursal o punto de retiro); imprimir la etiqueta (PDF por el navegador, o ZPL directo a una Zebra registrada por el puente local: **Imprimir lote en Zebra**, un trabajo por etiqueta y sin diálogo; sin Zebra o sin puente se descarga el `.zpl`, HW-04 · ADR-317); seguimiento con línea de tiempo; cancelar; filtros por estado, logística y sucursal; impresión por lote.
- **Manifiesto del día** (LOG-05 · ADR-325): en Envíos se elige logística, sucursal y fecha y se descarga un PDF A4 con los envíos creados ese día (hora de Argentina) para esa logística y sucursal: seguimiento, destinatario, destino, bultos, peso y valor declarado, totales y firma de quien retira (aclaración, DNI y hora). No entran borradores, cotizados, cancelados ni con error. Lee sólo lo guardado (no llama al carrier ni agenda el retiro) y sale por el mismo motor de PDF que los remitos.
- **Costo de envío** (LOG-06 · ADR-326): en Reportes, lo cobrado al cliente (renglón Envío de la venta, una vez por venta aunque tenga varios envíos) contra lo que cobra cada logística (costo de la cotización guardada), por logística y sucursal, con la diferencia, los envíos sin cobro o sin costo y export XLSX. Mismos estados excluidos que el manifiesto. Dueño o encargado; RPC `shipping_cost_report` (SECURITY INVOKER, RLS del usuario). No llama al carrier.
- **Simulador de envíos**: disponible en cualquier negocio con Envíos, sin contrato. Sirve para probar todo el circuito y capacitar al personal. Las etiquetas dicen "Etiqueta de prueba". Escenarios por el nombre del destinatario: `[rechazo]`, `[caido]`, `[timeout]`, `[ausente]`.

Plan: Envíos está desde **Pro** (feature `envios`). Andreani, Correo Argentino y OCA desde Pro; Envíopack (agregador) desde Business.

## 2. Qué pedirle a cada logística

Regla general en Argentina: **sin contrato no hay API**. Las credenciales las da el ejecutivo de cuentas del carrier, por CUIT. NinjaSoft nunca usa credenciales propias: cada negocio usa su contrato.

### Andreani (integrado)

1. Contrato con Andreani (PyME, Middle Market o Corporativo). Hay reportes de que piden un mínimo de envíos mensuales para dar acceso a la API REST (entre 250 y 300, a confirmar con tu ejecutivo).
2. Pedile a tu ejecutivo el **alta de la API REST** para tu CUIT. Te tienen que dar:
   - **Usuario y contraseña de la API** (se guardan cifrados del lado del servidor; nunca vuelven al navegador).
   - **Número de cliente** (formato `CL...`).
   - **Un número de contrato por servicio**: envío a domicilio y envío a sucursal (si usás los dos).
   - **Código de tu sucursal de origen** para cotizar (por ejemplo `BAR`).
3. Cargalo en Configuración > Envíos > Andreani, dejá **Prueba (QA)** prendido, tocá **Probar** y creá un envío de prueba. Cuando funcione, pasá a **Producción** con las credenciales reales.
4. Opcional: dirección de despacho distinta a la de la sucursal (depósito) y remitente que figura en la etiqueta.

Limitaciones: Andreani **no permite cancelar por API**. Si cancelás un envío ya creado, NinjaSoft lo marca cancelado (queda auditado) y tenés que avisarle a tu ejecutivo para que no lo retire ni lo cobre. La etiqueta sale en **PDF** (térmica 10x15); ZPL no está disponible.

### Correo Argentino (próximamente)

- **MiCorreo** (pymes): creá la cuenta en MiCorreo con tu CUIT y pedile a Correo Argentino la **credencial de la API** (usuario y contraseña, una por ambiente). En NinjaSoft cargás esa credencial y el email y la contraseña de tu cuenta MiCorreo (con ellos obtenemos tu número de cliente). Ojo: con MiCorreo el envío se **importa** a tu cuenta y la etiqueta se paga e imprime en la web de MiCorreo; tampoco hay seguimiento ni cancelación por API. Un bulto por envío, hasta 25 kg y 150 cm por lado.
- **PAQ.AR** (empresas): acuerdo comercial corporativo; todavía no está integrado.

El adaptador ya sigue el manual público de la API MiCorreo (ADR-310), pero no se validó con una cuenta real: se habilita por negocio con el flag `shipping_correo_argentino` (LOG-H01). Podés dejar las credenciales cargadas desde ya.

### OCA (próximamente)

Pedí a OCA (0800-999-7700 o tu ejecutivo) una **cuenta e-Pak** con tu CUIT. Te dan usuario y contraseña de e-Pak y te habilitan una **operativa por servicio** (puerta a puerta, puerta a sucursal, etc.): anotá el número de cada una.

- Cargá también el **número de cuenta** OCA (por ejemplo `111757/001`), el CUIT y la franja horaria del retiro. Si llevás los paquetes a una sucursal en vez de pedir el retiro, cargá el número de la **sucursal OCA de origen**.
- Al crear un envío, NinjaSoft ingresa la orden de retiro en e-Pak (confirmada para el próximo día hábil) y guarda la **orden de retiro** y el **número de envío** de 19 dígitos.
- La etiqueta es **PDF**, en hoja A4 o para etiquetadora 10x15 (ZPL todavía no: OCA no documenta su respuesta). Se anula desde NinjaSoft mientras OCA no empezó a procesar la orden; después, desde e-Pak.
- El seguimiento se consulta solo (OCA no tiene webhooks). OCA tiene **ambiente de prueba (QA)** con datos de prueba públicos en su documentación.

El adaptador sigue la [documentación pública de e-Pak de OCA Developers](https://developers.oca.com.ar/epak.html) (ADR-323), pero no se validó con una cuenta real: se habilita por negocio con el flag `shipping_oca` (LOG-H01). Podés dejar las credenciales cargadas desde ya.

### Envíopack (agregador, próximamente)

Útil si no tenés contrato con cada logística: con una sola cuenta accedés a varios correos (OCA, Andreani, Urbano y otros) con sus tarifas. Creá la cuenta con tu CUIT, copiá la **API key** y la **secret key** desde **Credenciales de API** y el **ID del depósito** desde **Configuración > Mis depósitos** (sin el depósito no se crean envíos). Elegí si el correo retira en tu depósito o si llevás los paquetes a una sucursal.

- Al cotizar, cada correo de tu cuenta Envíopack aparece como una tarifa más, junto a Andreani o Correo, de la más barata a la más cara. Para envíos a sucursal, las sucursales que se listan son las del correo elegido.
- Envíopack **no tiene ambiente de prueba**: en modo prueba sólo se cotiza; para crear envíos pasá la conexión a producción.
- La etiqueta es **PDF** (no hay ZPL) y está lista cuando Envíopack procesa el envío con el correo. Cancelar desde NinjaSoft borra el pedido en Envíopack mientras no esté procesado; después se anula desde su panel.
- Envíopack no permite consultar el seguimiento en forma periódica: NinjaSoft lo consulta cuando tocás **Actualizar seguimiento** (el aviso automático por webhook llega con LOG-04).

El adaptador sigue la [documentación pública de la API de Envíopack](https://developers.enviopack.com.ar/) (ADR-320), pero no se validó con una cuenta real: se habilita por negocio con el flag `shipping_enviopack` (LOG-H01). Podés dejar las credenciales cargadas desde ya.

### Pickit, HOP, Andesmar, Urbano, Bluemail, Cabify Logistics, Moova, Zipnova

No publican su API: la documentación la entrega un comercial después del alta. Se integran cuando un negocio con contrato la consiga (nos la pasa y armamos el adaptador) o a través de un agregador (Envíopack o Zipnova) en la fase 2. Si trabajás con alguna, avisanos: priorizamos por demanda.

## 3. Cómo funciona por dentro (para soporte)

- Crear un envío lo deja **Generando** y encola el alta en la logística; la pantalla lo procesa en el momento y, si la logística tarda, sigue un proceso cada 2 minutos.
- **Nunca se crea dos veces**: la misma operación repetida (doble clic, reintento, corte de red) devuelve el mismo envío. Si la logística no respondió a tiempo al crear, el envío queda **Con error** con el aviso "No sabemos si la logística creó el envío": hay que revisar el panel del carrier antes de **Reintentar** (pide confirmación).
- El seguimiento se consulta solo cada 2 horas (cada 30 minutos cuando está en reparto) durante 30 días; **Actualizar seguimiento** lo pide ya. Las logísticas sin `track` en sus capacidades (Correo Argentino, Envíopack) no entran en esa consulta automática.
- Una logística en `skeleton` (Correo Argentino, OCA, Envíopack) sólo aparece para cotizar y crear en un negocio con su flag de piloto `shipping_<logística>` prendido (ADR-310, ADR-320, ADR-323).
- La etiqueta se guarda en un almacenamiento privado y se entrega con un link que vence a los 2 minutos.
- Roles: dueño y encargado conectan logísticas, reintentan y cancelan envíos ya creados; el cajero crea envíos, imprime y cancela los que todavía no están en la logística; solo lectura mira.

## 4. Verificación contra las APIs (2026-10-13)

| Logística | Qué se verificó | Cómo |
|---|---|---|
| Andreani | Login, sucursales por CP, alta a domicilio y a sucursal (202), consulta de la orden, etiqueta PDF, trazas de un envío | QA público `apisqa.andreani.com` con las credenciales de prueba publicadas; respuestas guardadas como fixtures en `tests/fixtures/shipping/andreani.ts` |
| Andreani | Tarifa (`/v1/tarifas`) | **No verificada**: el contrato de prueba responde "No se pudo obtener la tarifa". Hay que probar con un contrato real |
| Andreani | Estados intermedios del seguimiento | Verificados "Ingreso al circuito operativo" y "Entregado"; el resto se mapea por texto, a confirmar con envíos reales |
| Correo Argentino (MiCorreo) | Nada contra la API real | Adaptador según el [manual público de la API MiCorreo](https://www.correoargentino.com.ar/MiCorreo/public/img/pag/apiMiCorreo.pdf) (ADR-310); fixtures con sus ejemplos en `tests/fixtures/shipping/correoArgentino.ts`. Se valida con una cuenta real en LOG-H01 |
| Envíopack | Nada contra la API real | Adaptador según la [documentación pública de Envíopack](https://developers.enviopack.com.ar/) (ADR-320): auth, cotización multi-correo, sucursales, pedido + envío, etiqueta PDF, tracking y cancelación; fixtures con sus ejemplos en `tests/fixtures/shipping/enviopack.ts`. Se valida con una cuenta real en LOG-H01 |
| OCA e-Pak | Nada contra la API real | Adaptador SOAP según la [doc pública de OCA Developers](https://developers.oca.com.ar/epak.html) (ADR-323): tarifa corporativa, centros por CP, orden de retiro, etiqueta PDF, tracking por pieza y anulación. La doc no muestra las respuestas: se leen con la forma del DataSet que registran los clientes comunitarios (`oca-epak`); fixtures en `tests/fixtures/shipping/oca.ts`. Se valida con una cuenta real (o el QA de OCA) en LOG-H01 |

## 5. Próximas fases

Ver [`02-roadmap.md`](./02-roadmap.md) F19: Correo Argentino, OCA y un agregador con webhooks (fase 2); puntos de retiro y Mercado Libre ME1 y Flex (fase 3); retiros programados (fase 4; la impresión ZPL local sin diálogo, el manifiesto diario y el reporte de costo de envío ya están: ADR-317, ADR-325, ADR-326).
