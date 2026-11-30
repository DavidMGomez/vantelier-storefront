import { getCheckoutGateway } from "@/composition/storefront/checkout";
import { validateCartId } from "@/features/commerce/domain/checkout";
import { CheckoutError } from "@/features/commerce/infrastructure/medusa-checkout";

const noStore = { "Cache-Control": "no-store" };

// Reintento de los medios de pago para el mismo carrito, sin volver a crearlo.
export async function GET(request: Request) {
  let cartId: string;
  try {
    cartId = validateCartId(new URL(request.url).searchParams.get("cartId"));
  } catch {
    return Response.json(
      { error: "Revisa la compra que intentas pagar." },
      { status: 400, headers: noStore },
    );
  }
  let gateway;
  try {
    gateway = getCheckoutGateway();
  } catch {
    gateway = null;
  }
  if (!gateway)
    return Response.json(
      { error: "La tienda está en preparación." },
      { status: 503, headers: noStore },
    );
  try {
    return Response.json(
      { paymentMethods: await gateway.paymentMethods(cartId) },
      { headers: noStore },
    );
  } catch (error) {
    return Response.json(
      {
        error:
          error instanceof CheckoutError
            ? error.message
            : "No pudimos cargar los medios de pago. Intenta de nuevo.",
      },
      { status: 502, headers: noStore },
    );
  }
}
