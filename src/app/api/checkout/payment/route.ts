import { getCheckoutGateway } from "@/composition/storefront/checkout";
import { validateCartId } from "@/features/commerce/domain/checkout";
import { CheckoutError } from "@/features/commerce/infrastructure/medusa-checkout";
import {
  BodyTooLargeError,
  readLimitedText,
} from "@/shared/http/read-limited-body";

const unavailable = () =>
  Response.json(
    {
      error:
        "La tienda está en preparación. Los pagos aún no están habilitados.",
    },
    { status: 503 },
  );

export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin)
    return Response.json({ error: "Origen no permitido." }, { status: 403 });
  let cartId: string;
  try {
    cartId = validateCartId(
      JSON.parse(await readLimitedText(request, 1000))?.cartId,
    );
  } catch (error) {
    if (error instanceof BodyTooLargeError)
      return Response.json({ error: error.message }, { status: 413 });
    return Response.json(
      { error: "Revisa la compra que intentas pagar." },
      { status: 400 },
    );
  }
  let gateway;
  try {
    gateway = getCheckoutGateway();
  } catch {
    gateway = null;
  }
  if (!gateway) return unavailable();
  try {
    return Response.json(await gateway.startPayment(cartId), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return Response.json(
      {
        error:
          error instanceof CheckoutError
            ? error.message
            : "No pudimos iniciar el pago. Intenta de nuevo.",
      },
      { status: 502 },
    );
  }
}
