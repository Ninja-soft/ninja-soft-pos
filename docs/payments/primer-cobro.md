# Primer cobro por proveedor (PAY-10)

Procedimiento humano para dar por validado un medio de pago: un cobro real chico (o en sandbox), su conciliación y, si el proveedor lo permite, una devolución. El resultado se verifica con el script de sólo lectura `scripts/payments/first-charge-check.ts`, y su salida se pega en el PR o en la nota de la tarea `PAY-H0x`.

## 1. Cómo correr el script

```bash
# Desde la raíz del repo. Lee SUPABASE_URL (o NEXT_PUBLIC_SUPABASE_URL) y
# SUPABASE_SERVICE_ROLE_KEY de .env.local / .env.
npx -y tsx scripts/payments/first-charge-check.ts <intent_id>
```

- **Sólo lectura:** el cliente de Supabase usa un `fetch` que rechaza todo lo que no sea GET/HEAD. No tiene flags de escritura.
- **Nunca imprime secretos:** ni la clave, ni `after_data`, ni `raw`, ni payloads. Sólo ids, montos, estados y fechas. La service role se usa sólo en este script server-side, nunca en el front.
- **Código de salida:** `0` sin ✗, `1` con algún ✗, `2` si no pudo correr (faltan variables, uuid inválido, no se pudo leer el intent).
- El `intent_id` está en Ventas › Cobros QR (columna del cobro) o en `mp_payment_intents.id`.

### Qué verifica

| Punto | ✓ cuando | Aviso (!) / ✗ |
|---|---|---|
| Intent aprobado con monto | `status = approved` y `amount > 0` | ! si `paid_amount` difiere del monto · ✗ si no está aprobado |
| Venta con el pago | `sale_id` (o `payments.reference = intent`) apunta a una venta `completed` con su `payments.method` | ! venta no completada o monto distinto · ✗ aprobado sin venta |
| Aviso del proveedor | fila `ok` en `webhook_events` con `payload_ref` = intent, pago, orden o preferencia | ! sin webhook: se acreditó por polling · ✗ sólo webhooks con error |
| Conciliación | línea de `settlement_lines` `matched`, o el cobro aparece en Cobros QR con su venta | ! línea sin cerrar · ✗ en Cobros QR como cobro sin venta |
| Auditoría | filas en `audit_logs` del intent o de la venta | ✗ sin filas |
| Reintegro | devoluciones en `mp_refunds`, `talo_refunds`, `ualabis_refunds` o `dlocalgo_refunds` terminadas (`approved`, `refunded`, `fallback`) | ! en curso · ✗ fallida · – sin devoluciones |

Si alguna tabla no existe en ese entorno, el script lo dice al final ("no se pudieron leer") y sigue.

## 2. Procedimiento por proveedor

Monto: el más chico que acepte el proveedor. Los "sugeridos" son una referencia para no mover plata de más, no un límite del sistema.

| Proveedor (`provider_key`) | Medio a probar | Monto | Qué capturar | Cómo devolver |
|---|---|---|---|---|
| Mercado Pago (`mercadopago`) | QR de caja y link de pago | sugerido $100 | id del intent, `mp_payment_id`, salida del script, captura del comprobante en la app de MP | Ventas › devolución de la venta (wizard, reintegro a MP, `mp_refunds`); probar una parcial |
| Mercado Pago Point (`mercadopago_point`) | lector Point físico | sugerido $100 | id del intent, `mp_order_id`, ticket del lector | igual que MP (wizard, `mp_refunds`) |
| Mercado Pago cupón (`mp_cupon`) | cupón Rapipago / Pago Fácil | el mínimo que acepte MP para efectivo | id del intent, código del cupón, comprobante de pago | sin reintegro integrado: en efectivo o vale desde la devolución |
| MODO (`modo`) | QR | sugerido $100 | id del intent, respuesta de acreditación (webhook o polling) | desde el panel de MODO |
| Payway (`payway`) | link `/pagar/{intent}` con tarjeta | sugerido $100 | id del intent, id de la transacción Payway | desde el panel de Payway (PAY-21 suma la devolución integrada) |
| Getnet (`getnet`) | Web Checkout (QR y link) | sugerido $100 | id del intent, respuesta de `GET /api/v2/orders/{uuid}` sin datos personales (fixture de PAY-05) | desde el panel de Getnet |
| Pagos360 (`pagos360`) | solicitud de pago con API Key de sandbox | sugerido $100 | id del intent, id de la solicitud | desde el panel de Pagos360 |
| Nave (`nave`, `nave_point`) | QR y Point con `pos_id` de prueba | sugerido $100 | id del intent, `external_payment_id` | desde el panel de Nave |
| GO Cuotas (`gocuotas`) | link con API Key de prueba de una sucursal | mínimo $1.500 | id del intent, id de la orden | desde el panel de GO Cuotas |
| Directo (`directo`) | link en el ambiente de prueba | sugerido $100 | id del intent, id de la notificación | desde el panel de Directo |
| Viumi (`viumi`) | link en el ambiente de prueba | sugerido $100 | id del intent, uuid del pago | desde el panel de Viumi |
| Talo (`talo`) | transferencia a CVU | sugerido $100 | id del intent, `payment_id` de Talo | Ventas › Cobros QR › Devolver (`talo_refunds`) |
| dLocal Go (`dlocalgo`) | link en el ambiente de prueba | sugerido $100 | id del intent, `payment_id` de dLocal | Ventas › Cobros QR › Devolver, sólo total (`dlocalgo_refunds`) |
| Ualá Bis (`ualabis`) | link | sugerido $100 | id del intent, uuid de la orden | Ventas › Cobros QR › Devolver (`ualabis_refunds`) |

### Pasos comunes

1. Cobrar desde el POS con el medio indicado, en el tenant QA si el proveedor tiene sandbox.
2. Cerrar la venta y anotar el `intent_id`.
3. Correr el script y guardar la salida.
4. Si el proveedor tiene reintegro integrado, hacer una devolución (parcial si se puede) y volver a correr el script: el punto "Reintegro" tiene que quedar en ✓.
5. Pegar las dos salidas en el PR o en la nota de la tarea `PAY-H0x`. No pegar capturas con datos personales del pagador ni números de tarjeta.

El punto "Conciliación" puede quedar en ✓ por Cobros QR antes de que llegue la liquidación. Para validar el cruce con la liquidación, volver a correrlo cuando el proveedor la publique (MP por API; el resto por archivo en Conciliación).
