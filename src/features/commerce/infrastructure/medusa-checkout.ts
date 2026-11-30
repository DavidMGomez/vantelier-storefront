import type { CheckoutGateway } from "../application/ports/checkout-gateway";
import type { CheckoutSummary, PaymentStatus } from "../domain/checkout";
import { medusaBaseUrl, type MedusaConfig } from "./medusa-config";

type MedusaCart = {
  id?: string;
  currency_code?: string;
  item_total?: unknown;
  shipping_total?: unknown;
  tax_total?: unknown;
  total?: unknown;
};
type MedusaShippingOption = {
  id?: string;
  name?: string;
  amount?: unknown;
  /** Medusa lo marca cuando la ubicación de la opción no tiene stock suficiente. */
  insufficient_inventory?: boolean;
};
type MedusaPaymentSession = {
  provider_id?: string;
  status?: string;
  data?: {
    checkout_url?: unknown;
    /** Vencimiento del enlace de pago (Wompi, Mercado Pago). */
    expires_at?: unknown;
    /** Último estado notificado por la pasarela (p. ej. "pending" en PSE). */
    gateway_status?: unknown;
  };
};
type MedusaPaymentCollection = {
  id?: string;
  payment_sessions?: MedusaPaymentSession[];
};

// Por ahora un solo medio de pago; Mercado Pago y ePayco llegan en sus propias ramas.
const PAYMENT_PROVIDER = "pp_wompi_wompi";
const CHECKOUT_HOSTS = ["checkout.wompi.co"];

/** Error con un mensaje apto para el comprador. */
export class CheckoutError extends Error {}

export function createMedusaCheckout(
  config: MedusaConfig,
  now: () => Date = () => new Date(),
): CheckoutGateway {
  const base = medusaBaseUrl(config);
  async function call(path: string, init?: { method: string; body: unknown }) {
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method: init?.method ?? "GET",
        headers: {
          "x-publishable-api-key": config.publishableKey,
          ...(init ? { "Content-Type": "application/json" } : {}),
        },
        ...(init ? { body: JSON.stringify(init.body) } : {}),
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new CheckoutError(
        "No pudimos conectar con la tienda. Intenta de nuevo en unos minutos.",
      );
    }
    return response;
  }
  return {
    async prepare(lines, address) {
      const created = await call("/store/carts", {
        method: "POST",
        body: {
          region_id: config.regionId,
          email: address.email,
          items: lines.map((line) => ({
            variant_id: line.variantId,
            quantity: line.quantity,
          })),
          shipping_address: {
            first_name: address.firstName,
            last_name: address.lastName,
            phone: address.phone,
            address_1: address.address1,
            address_2: address.address2,
            city: address.city,
            province: address.province,
            postal_code: address.postalCode,
            country_code: "co",
          },
        },
      });
      if (!created.ok)
        throw new CheckoutError(
          created.status < 500
            ? "Revisa la disponibilidad de tus artículos e intenta de nuevo."
            : "No pudimos preparar tu compra. Intenta de nuevo.",
        );
      const cartId = ((await created.json()).cart as MedusaCart | undefined)
        ?.id;
      if (!cartId) throw new CheckoutError("No pudimos preparar tu compra.");

      // Una falla al consultar el envío es reintentable; solo una lista vacía
      // válida significa que no hay envío para la dirección.
      const unavailableShipping = new CheckoutError(
        "No pudimos consultar el envío. Intenta de nuevo.",
      );
      let options: MedusaShippingOption[];
      try {
        const listed = await call(
          `/store/shipping-options?${new URLSearchParams({ cart_id: cartId })}`,
        );
        if (!listed.ok) throw unavailableShipping;
        const body = await listed.json();
        if (!Array.isArray(body?.shipping_options)) throw unavailableShipping;
        options = body.shipping_options;
      } catch {
        throw unavailableShipping;
      }
      const option = options
        .filter(
          (o): o is MedusaShippingOption & { id: string } =>
            typeof o?.id === "string" &&
            Number.isFinite(Number(o.amount)) &&
            o.insufficient_inventory !== true,
        )
        .sort((a, b) => Number(a.amount) - Number(b.amount))[0];
      if (!option)
        throw new CheckoutError("No hay envío disponible para esta dirección.");

      const shipped = await call(
        `/store/carts/${encodeURIComponent(cartId)}/shipping-methods`,
        {
          method: "POST",
          body: { option_id: option.id },
        },
      );
      if (!shipped.ok)
        throw new CheckoutError(
          "No pudimos asignar el envío. Intenta de nuevo.",
        );
      return {
        ...summary((await shipped.json()).cart, option.name),
        // El resumen describe la dirección enviada a Medusa, no el formulario.
        destination: `${address.city}, ${address.province}`,
      };
    },

    async startPayment(cartId) {
      const cartPath = `/store/carts/${encodeURIComponent(cartId)}`;
      const current = await call(
        `${cartPath}?${new URLSearchParams({ fields: "id,payment_collection.id" })}`,
      );
      if (!current.ok)
        throw new CheckoutError("No encontramos tu compra. Empieza de nuevo.");
      let collectionId = (
        (await current.json()).cart?.payment_collection as
          | MedusaPaymentCollection
          | undefined
      )?.id;
      if (!collectionId) {
        const created = await call("/store/payment-collections", {
          method: "POST",
          body: { cart_id: cartId },
        });
        collectionId = created.ok
          ? ((await created.json()).payment_collection?.id as
              | string
              | undefined)
          : undefined;
        if (!collectionId)
          throw new CheckoutError(
            "No pudimos iniciar el pago. Intenta de nuevo.",
          );
      }
      const opened = await call(
        `/store/payment-collections/${encodeURIComponent(collectionId)}/payment-sessions`,
        { method: "POST", body: { provider_id: PAYMENT_PROVIDER } },
      );
      if (opened.status === 503)
        throw new CheckoutError(
          "La tienda está en preparación. Los pagos aún no están habilitados.",
        );
      if (!opened.ok)
        throw new CheckoutError(
          "No pudimos iniciar el pago. Intenta de nuevo.",
        );
      const collection = (await opened.json()).payment_collection as
        | MedusaPaymentCollection
        | undefined;
      const session = collection?.payment_sessions?.find(
        (s) => s.provider_id === PAYMENT_PROVIDER,
      );
      return { redirectUrl: checkoutUrl(session?.data?.checkout_url) };
    },

    async paymentStatus(cartId) {
      const response = await call(
        `/store/carts/${encodeURIComponent(cartId)}?${new URLSearchParams({
          fields:
            "id,completed_at,payment_collection.payment_sessions.status,payment_collection.payment_sessions.provider_id,payment_collection.payment_sessions.data",
        })}`,
      );
      if (!response.ok)
        throw new CheckoutError(
          "No pudimos consultar tu pago. Intenta de nuevo.",
        );
      return status((await response.json()).cart, now);
    },
  };
}

/** Solo se redirige al checkout oficial del proveedor, por HTTPS. */
function checkoutUrl(value: unknown): string {
  let url: URL | null = null;
  try {
    url = typeof value === "string" ? new URL(value) : null;
  } catch {
    url = null;
  }
  if (
    !url ||
    url.protocol !== "https:" ||
    !CHECKOUT_HOSTS.includes(url.hostname)
  )
    throw new CheckoutError("No pudimos iniciar el pago. Intenta de nuevo.");
  return url.toString();
}

const EXPIRY_GRACE_MS = 5 * 60_000;

function status(
  cart:
    | { completed_at?: unknown; payment_collection?: MedusaPaymentCollection }
    | undefined,
  now: () => Date,
): PaymentStatus {
  // El pedido existe solo cuando el webhook verificado completó el carrito.
  if (cart?.completed_at) return "paid";
  const session = cart?.payment_collection?.payment_sessions?.find(
    (s) => s.provider_id === PAYMENT_PROVIDER,
  );
  if (session?.status === "error" || session?.status === "canceled")
    return "failed";
  // Enlace vencido sin pago en curso: el comprador no pagó y ya no puede pagar con él. El margen cubre
  // un pago iniciado justo antes del vencimiento cuyo aviso aún no llega.
  const expiresAt =
    Date.parse(String(session?.data?.expires_at ?? "")) + EXPIRY_GRACE_MS;
  if (
    session &&
    session.data?.gateway_status !== "pending" &&
    Number.isFinite(expiresAt) &&
    expiresAt <= now().getTime()
  )
    return "expired";
  return "pending";
}

function summary(
  cart: MedusaCart | undefined,
  label?: string,
): Omit<CheckoutSummary, "destination"> {
  const amounts = [
    cart?.item_total,
    cart?.shipping_total,
    cart?.tax_total,
    cart?.total,
  ].map(Number);
  if (
    !cart?.id ||
    cart.currency_code?.toLowerCase() !== "cop" ||
    amounts.some((amount) => !Number.isFinite(amount) || amount < 0)
  )
    throw new CheckoutError(
      "La tienda devolvió totales inválidos. Intenta de nuevo.",
    );
  const [itemTotal, shippingTotal, taxTotal, total] = amounts;
  return {
    cartId: cart.id,
    currency: "COP",
    itemTotal,
    shippingTotal,
    taxTotal,
    total,
    shippingLabel: label || "Envío",
  };
}
