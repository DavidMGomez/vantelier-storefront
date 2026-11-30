import type { CartLine } from "../domain/catalog";
import type {
  CheckoutSummary,
  PaymentAction,
  PaymentMethod,
  PaymentStatus,
  ShippingAddress,
} from "../domain/checkout";
import { publicPath } from "@/shared/config/public-path";
import { openEpaycoCheckout } from "./epayco-checkout";
import { createCheckoutAttempts, restorableLines } from "./checkout-attempt";

function storage(get: () => Storage): Storage | null {
  try {
    return get();
  } catch {
    return null;
  }
}
// Se guarda el carrito del intento (id y artículos) para consultar el resultado
// al volver de la pasarela y recuperar la bolsa si el pago no se completa.
const attempts = () =>
  createCheckoutAttempts({
    session: storage(() => window.sessionStorage),
    local: storage(() => window.localStorage),
  });

/** Valida la acción recibida del servidor y la ejecuta (redirigir o abrir ePayco). */
export async function runPaymentAction(
  action: unknown,
  browser: {
    assign: (url: string) => void;
    openEpayco: (sessionId: string, test: boolean) => Promise<void>;
  },
): Promise<void> {
  const a = action as Partial<PaymentAction> | null;
  if (a?.type === "redirect" && typeof a.url === "string") {
    const url = new URL(a.url);
    if (url.protocol !== "https:")
      throw new Error("No pudimos iniciar el pago.");
    return browser.assign(url.toString());
  }
  if (
    a?.type === "epayco" &&
    typeof a.sessionId === "string" &&
    /^[A-Za-z0-9_-]{1,64}$/.test(a.sessionId) &&
    typeof a.test === "boolean"
  )
    return browser.openEpayco(a.sessionId, a.test);
  throw new Error("No pudimos iniciar el pago.");
}

/** Abre la sesión de pago y envía al comprador al checkout de la pasarela. */
export async function payCheckout(
  cartId: string,
  providerId: string,
): Promise<void> {
  const response = await fetch(publicPath("/api/checkout/payment"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cartId, providerId }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(result.error || "No pudimos iniciar el pago.");
  attempts().begin(cartId);
  await runPaymentAction(result, {
    assign: (url) => window.location.assign(url),
    openEpayco: openEpaycoCheckout,
  });
}

/** Reintenta los medios de pago del mismo carrito, sin volver a crearlo. */
export async function loadPaymentMethods(
  cartId: string,
): Promise<PaymentMethod[]> {
  const response = await fetch(
    publicPath(
      `/api/checkout/payment-methods?${new URLSearchParams({ cartId })}`,
    ),
    { cache: "no-store" },
  );
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !Array.isArray(result?.paymentMethods))
    throw new Error(
      result?.error ||
        "No pudimos cargar los medios de pago. Intenta de nuevo.",
    );
  return result.paymentMethods;
}

/** Estado según el backend; null si este navegador no tiene una compra en curso. */
export async function checkPaymentStatus(): Promise<PaymentStatus | null> {
  const cartId = attempts().current()?.cartId;
  if (!cartId) return null;
  return statusFor(cartId);
}

async function statusFor(cartId: string): Promise<PaymentStatus | null> {
  const response = await fetch(
    publicPath(`/api/checkout/status?${new URLSearchParams({ cartId })}`),
    { cache: "no-store" },
  );
  if (response.status === 400) return null;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Consulta fallida.");
  return result.status;
}

export function clearPendingCheckout() {
  const store = attempts();
  const cartId = store.current()?.cartId;
  if (cartId) store.finish(cartId);
}

/** Artículos del intento de esta pestaña que no terminó en pago, para la bolsa. */
export function restoreCheckoutCart(): Promise<CartLine[] | null> {
  return restorableLines(attempts(), statusFor);
}
export async function prepareCheckout(
  lines: CartLine[],
  address: ShippingAddress,
): Promise<CheckoutSummary> {
  if (process.env.NEXT_PUBLIC_STATIC_EXPORT === "true")
    throw new Error(
      "La tienda está en preparación. Las compras aún no están habilitadas.",
    );
  const response = await fetch(publicPath("/api/checkout/cart"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lines, address }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(result.error || "No pudimos preparar tu compra.");
  if (typeof result?.cartId === "string")
    attempts().prepared(result.cartId, lines);
  return result;
}
export async function beginCheckout(lines: CartLine[]): Promise<string> {
  if (process.env.NEXT_PUBLIC_STATIC_EXPORT === "true") {
    throw new Error(
      "La tienda está en preparación. Los pagos aún no están habilitados.",
    );
  }
  const response = await fetch(publicPath("/api/checkout"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lines }),
  });
  const result = await response.json();
  if (!response.ok)
    throw new Error(result.error || "No se pudo iniciar el pago.");
  return result.url;
}
