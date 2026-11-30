# Backend vigente: Medusa

El frontend usa Medusa como proveedor predeterminado. Productos, precios COP, fotos, colecciones, categorías, opciones e inventario proceden de su Store API. Next consulta el catálogo desde el servidor; Medusa resuelve búsqueda, filtros, orden y paginación. La bolsa continúa en el navegador.

- [Arranque local](local-setup.md)
- [Administración del catálogo](catalogo.md)
- [Contrato de integración](https://github.com/DavidMGomez/vantelier-backend/blob/main/docs/frontend-medusa.md)

Los adaptadores demo y Shopify se conservan como alternativas explícitas. Un fallo de Medusa no cambia de proveedor.

## Checkout

`/api/checkout/cart` (servidor Next) recibe las líneas de la bolsa y la dirección, valida ambas y usa el puerto `CheckoutGateway` (`application/ports/checkout-gateway.ts`). El adaptador `infrastructure/medusa-checkout.ts` crea el carrito en la región configurada, añade la opción de envío más económica que Medusa ofrece para la dirección (hoy «Envío incluido», $0) y devuelve los totales de Medusa. La clave publicable no sale del servidor. Los montos los calcula siempre el backend; la validación del formulario es solo ayuda rápida.

### Pago (Wompi, Mercado Pago y ePayco)

1. Al preparar el carrito, el adaptador consulta `/store/payment-providers` de la región y devuelve en `paymentMethods` solo los medios integrados y habilitados (`pp_wompi_wompi`, `pp_mercadopago_mercadopago`, `pp_epayco_epayco`), en orden fijo. Nunca incluye `pp_system_default`. Si la consulta falla, `paymentMethods` es `null` y el formulario ofrece «Reintentar» (`GET /api/checkout/payment-methods?cartId=`) con el mismo carrito. Sin medios, «Pagar» queda deshabilitado.
2. El comprador elige el medio. «Pagar» llama a `/api/checkout/payment` con `cartId` y `providerId`; esa ruta crea o reutiliza la colección de pago, abre la sesión y devuelve una acción de pago:
   - `redirect` (Wompi y Mercado Pago): cada medio solo redirige a sus dominios oficiales, `checkout.wompi.co`, `www.mercadopago.com.co` y `sandbox.mercadopago.com.co`. Durante el despliegue la respuesta también incluye `redirectUrl`, para pestañas con la versión anterior;
   - `epayco`: `infrastructure/epayco-checkout.ts` carga `https://checkout.epayco.co/checkout-v2.js` y abre Smart Checkout en modo `standard` con el `sessionId` creado por el backend. Si el script falla, se elimina y se puede reintentar. El navegador nunca recibe llaves.
3. Antes de salir, el intento queda asociado a la pestaña (`infrastructure/checkout-attempt.ts`: `sessionStorage`, con `localStorage` como respaldo). Así varias pestañas con compras distintas no se mezclan.
4. Al volver, `/checkout/resultado` consulta `/api/checkout/status` cada 3 s, hasta 2 min (`awaitPaymentResult`). El estado sale siempre de Medusa:

   | Estado    | Cuándo                                                                                                          | Qué ve el comprador                                                             |
   | --------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
   | `paid`    | El carrito está completado: el webhook verificado creó el pedido                                                | Confirmación; se vacía la bolsa                                                 |
   | `failed`  | Todos los intentos quedaron en `error` o `canceled` (rechazo o anulación notificados por la pasarela)           | «El pago no se completó»; la bolsa se recupera                                  |
   | `expired` | Ningún intento sigue en curso y los enlaces vencieron (`data.expires_at` + 5 min de margen) sin pago en proceso | «El enlace de pago venció»; la bolsa se recupera                                |
   | `pending` | Cualquier otro caso, incluido un pago en proceso (`data.gateway_status = "pending"`, p. ej. PSE)                | «Tu pago sigue en proceso»; no se recupera la bolsa para evitar un segundo pago |

   Si se agota el tiempo, nunca se muestra como pagado.

5. La bolsa se recupera una sola vez por intento, solo con artículos de esa pestaña que sigan disponibles en el catálogo, y solo con `failed` o `expired`. Si no se puede consultar el estado, se espera.

El retorno del navegador nunca confirma un pago.

### Lo que hace el backend

- Los avisos de las pasarelas llegan a `/hooks/wompi`, `/hooks/mercadopago` y `/hooks/epayco`: firma verificada, reconsulta a la pasarela y procesamiento idempotente. Si algo falla, responde 500 y la pasarela reintenta. Un aviso repetido no crea otro pedido.
- Cada intento de pago queda en la tabla `payment_attempt`. Un cobro tardío de una pestaña reemplazada completa el pedido si el carrito sigue sin pagar; si ya se pagó, queda en `needs_review` para reembolso manual.
- Los enlaces de Wompi y Mercado Pago vencen a los 30 minutos.
- Detalle por pasarela: [Wompi](https://github.com/DavidMGomez/vantelier-backend/blob/main/docs/pagos-wompi.md), [Mercado Pago](https://github.com/DavidMGomez/vantelier-backend/blob/main/docs/pagos-mercadopago.md), [ePayco](https://github.com/DavidMGomez/vantelier-backend/blob/main/docs/pagos-epayco.md).
