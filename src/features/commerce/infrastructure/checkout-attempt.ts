import { validateLines, type CartLine } from "../domain/catalog";
import { validateCartId, type PaymentStatus } from "../domain/checkout";

export type KeyValueStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>;
export type CheckoutAttempt = { cartId: string; lines: CartLine[] };

// sessionStorage es por pestaña y sobrevive a la redirección de la pasarela y
// a las recargas; localStorage solo es respaldo si la pestaña no tiene intento.
const ATTEMPT_KEY = "vantelier:checkout-attempt";
const PREPARED_KEY = "vantelier:checkout-prepared";
/** Clave usada antes de asociar el intento a la pestaña. */
const LEGACY_CART_KEY = "vantelier:checkout-cart";

type Stored = CheckoutAttempt & { restored?: boolean };

function read(storage: KeyValueStorage | null, key: string): Stored | null {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return null;
    const value = JSON.parse(raw);
    const lines =
      Array.isArray(value?.lines) && value.lines.length
        ? validateLines(value.lines)
        : [];
    return {
      cartId: validateCartId(value?.cartId),
      lines,
      ...(value?.restored === true ? { restored: true } : {}),
    };
  } catch {
    return null;
  }
}
function write(storage: KeyValueStorage | null, key: string, value: Stored) {
  try {
    storage?.setItem(key, JSON.stringify(value));
  } catch {
    // Sin almacenamiento disponible el pago sigue; solo no se podrá recuperar.
  }
}
function remove(storage: KeyValueStorage | null, key: string) {
  try {
    storage?.removeItem(key);
  } catch {
    // Igual que arriba: no bloquea el flujo.
  }
}
function legacy(storage: KeyValueStorage | null): Stored | null {
  try {
    const cartId = storage?.getItem(LEGACY_CART_KEY);
    return cartId ? { cartId: validateCartId(cartId), lines: [] } : null;
  } catch {
    return null;
  }
}
const pick = ({ cartId, lines }: Stored): CheckoutAttempt => ({
  cartId,
  lines,
});

export function createCheckoutAttempts({
  session,
  local,
}: {
  session: KeyValueStorage | null;
  local: KeyValueStorage | null;
}) {
  return {
    /** Guarda los artículos del carrito recién preparado en esta pestaña. */
    prepared(cartId: string, lines: CartLine[]) {
      write(session, PREPARED_KEY, { cartId, lines });
    },
    /** Marca el carrito como el intento de pago de esta pestaña, antes de redirigir. */
    begin(cartId: string) {
      const prepared = read(session, PREPARED_KEY);
      const attempt = {
        cartId,
        lines: prepared?.cartId === cartId ? prepared.lines : [],
      };
      write(session, ATTEMPT_KEY, attempt);
      write(local, ATTEMPT_KEY, attempt);
      remove(session, PREPARED_KEY);
      remove(local, LEGACY_CART_KEY);
    },
    /** Intento de esta pestaña; si no hay, el último del navegador queda asociado a ella. */
    current(): CheckoutAttempt | null {
      const own = read(session, ATTEMPT_KEY);
      if (own) return pick(own);
      const fallback = read(local, ATTEMPT_KEY) ?? legacy(local);
      if (!fallback) return null;
      // Se asocia para consultar el estado, pero sus artículos no se traen a
      // esta bolsa: podrían ser de la compra de otra pestaña.
      write(session, ATTEMPT_KEY, { ...fallback, restored: true });
      return pick(fallback);
    },
    /** Artículos que podrían volver a la bolsa, sin marcarlos como recuperados. */
    peekLines(): CheckoutAttempt | null {
      const own = read(session, ATTEMPT_KEY);
      return !own || own.restored || !own.lines.length ? null : pick(own);
    },
    /** Artículos pendientes de volver a la bolsa, solo de esta pestaña y una vez. */
    takeLines(): CheckoutAttempt | null {
      const own = read(session, ATTEMPT_KEY);
      if (!own || own.restored || !own.lines.length) return null;
      write(session, ATTEMPT_KEY, { ...own, restored: true });
      return pick(own);
    },
    /** Pago confirmado: borra ese intento sin tocar el de otras pestañas. */
    finish(cartId: string) {
      if (read(session, ATTEMPT_KEY)?.cartId === cartId)
        remove(session, ATTEMPT_KEY);
      if (read(local, ATTEMPT_KEY)?.cartId === cartId)
        remove(local, ATTEMPT_KEY);
      if (legacy(local)?.cartId === cartId) remove(local, LEGACY_CART_KEY);
    },
  };
}
export type CheckoutAttempts = ReturnType<typeof createCheckoutAttempts>;

/**
 * Artículos para devolver a la bolsa, solo cuando el backend confirma que el pago no siguió:
 * rechazado/cancelado o enlace vencido sin pago en curso. Pendiente o sin respuesta: se espera,
 * para no habilitar un segundo pago. Pago confirmado: se limpia el intento.
 */
export async function restorableLines(
  attempts: CheckoutAttempts,
  status: (cartId: string) => Promise<PaymentStatus | null>,
): Promise<CartLine[] | null> {
  const own = attempts.peekLines();
  if (!own) return null;
  let current: PaymentStatus | null = null;
  try {
    current = await status(own.cartId);
  } catch {
    current = null;
  }
  if (current === "paid") {
    attempts.finish(own.cartId);
    return null;
  }
  if (current !== "failed" && current !== "expired") return null;
  return attempts.takeLines()?.lines ?? null;
}
