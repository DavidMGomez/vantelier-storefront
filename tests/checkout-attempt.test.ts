import { describe, expect, it, vi } from "vitest";
import { availableLines } from "../src/features/commerce/domain/catalog";
import {
  createCheckoutAttempts,
  restorableLines,
  type KeyValueStorage,
} from "../src/features/commerce/infrastructure/checkout-attempt";

function memory(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}
const linesA = [{ variantId: "variant_a", quantity: 1 }];
const linesB = [{ variantId: "variant_b", quantity: 2 }];

describe("intento de pago por pestaña", () => {
  it("cada pestaña vuelve a su propio carrito aunque compartan localStorage", () => {
    const local = memory();
    const tabA = createCheckoutAttempts({ session: memory(), local });
    const tabB = createCheckoutAttempts({ session: memory(), local });
    tabA.prepared("cart_A", linesA);
    tabA.begin("cart_A");
    tabB.prepared("cart_B", linesB);
    tabB.begin("cart_B");
    expect(tabA.current()).toEqual({ cartId: "cart_A", lines: linesA });
    expect(tabB.current()).toEqual({ cartId: "cart_B", lines: linesB });
  });
  it("conserva el intento al recargar la pestaña", () => {
    const session = memory();
    const local = memory();
    const tab = createCheckoutAttempts({ session, local });
    tab.prepared("cart_A", linesA);
    tab.begin("cart_A");
    expect(createCheckoutAttempts({ session, local }).current()?.cartId).toBe(
      "cart_A",
    );
  });
  it("usa localStorage solo si la pestaña no tiene intento y lo asocia a ella", () => {
    const local = memory();
    const origin = createCheckoutAttempts({ session: memory(), local });
    origin.prepared("cart_A", linesA);
    origin.begin("cart_A");
    const session = memory();
    const returned = createCheckoutAttempts({ session, local });
    expect(returned.current()).toEqual({ cartId: "cart_A", lines: linesA });
    // Otra compra posterior en otra pestaña ya no cambia lo que ve esta.
    const other = createCheckoutAttempts({ session: memory(), local });
    other.begin("cart_B");
    expect(returned.current()?.cartId).toBe("cart_A");
  });
  it("entiende la clave anterior para pagos iniciados antes del cambio", () => {
    const local = memory();
    local.setItem("vantelier:checkout-cart", "cart_old");
    expect(
      createCheckoutAttempts({ session: memory(), local }).current(),
    ).toEqual({ cartId: "cart_old", lines: [] });
  });
  it("solo asocia los artículos preparados para el mismo carrito", () => {
    const tab = createCheckoutAttempts({ session: memory(), local: memory() });
    tab.prepared("cart_A", linesA);
    tab.begin("cart_B");
    expect(tab.current()).toEqual({ cartId: "cart_B", lines: [] });
  });
  it("al confirmarse el pago borra solo ese intento", () => {
    const local = memory();
    const tabA = createCheckoutAttempts({ session: memory(), local });
    const tabB = createCheckoutAttempts({ session: memory(), local });
    tabA.prepared("cart_A", linesA);
    tabA.begin("cart_A");
    tabB.prepared("cart_B", linesB);
    tabB.begin("cart_B");
    tabA.finish("cart_A");
    expect(tabA.current()?.cartId).not.toBe("cart_A");
    expect(tabB.current()).toEqual({ cartId: "cart_B", lines: linesB });
  });
  it("ignora datos dañados y almacenamiento no disponible", () => {
    const session = memory();
    session.setItem("vantelier:checkout-attempt", "{no-json");
    expect(
      createCheckoutAttempts({ session, local: memory() }).current(),
    ).toBeNull();
    const broken: KeyValueStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceeded");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    const tab = createCheckoutAttempts({ session: broken, local: null });
    expect(() => tab.begin("cart_A")).not.toThrow();
    expect(tab.current()).toBeNull();
  });
});

describe("recuperar la bolsa tras un pago no completado", () => {
  it("devuelve los artículos del intento de esta pestaña una sola vez", async () => {
    const tab = createCheckoutAttempts({ session: memory(), local: memory() });
    tab.prepared("cart_A", linesA);
    tab.begin("cart_A");
    const status = vi.fn().mockResolvedValue("failed");
    expect(await restorableLines(tab, status)).toEqual(linesA);
    expect(status).toHaveBeenCalledWith("cart_A");
    expect(await restorableLines(tab, status)).toBeNull();
    // El id sigue disponible para la página de resultado.
    expect(tab.current()?.cartId).toBe("cart_A");
  });
  it("recupera cuando el enlace venció sin pago en curso (el comprador volvió sin pagar)", async () => {
    const tab = createCheckoutAttempts({ session: memory(), local: memory() });
    tab.prepared("cart_A", linesA);
    tab.begin("cart_A");
    expect(
      await restorableLines(tab, vi.fn().mockResolvedValue("expired")),
    ).toEqual(linesA);
  });
  it("no recupera mientras el pago siga pendiente (p. ej. PSE), pero sí después si se rechaza", async () => {
    const tab = createCheckoutAttempts({ session: memory(), local: memory() });
    tab.prepared("cart_A", linesA);
    tab.begin("cart_A");
    expect(
      await restorableLines(tab, vi.fn().mockResolvedValue("pending")),
    ).toBeNull();
    expect(
      await restorableLines(tab, vi.fn().mockResolvedValue("failed")),
    ).toEqual(linesA);
  });
  it("si no se puede consultar el estado, no recupera todavía (evita un segundo pago)", async () => {
    const tab = createCheckoutAttempts({ session: memory(), local: memory() });
    tab.prepared("cart_A", linesA);
    tab.begin("cart_A");
    expect(
      await restorableLines(tab, vi.fn().mockRejectedValue(new Error("red"))),
    ).toBeNull();
    expect(
      await restorableLines(tab, vi.fn().mockResolvedValue("expired")),
    ).toEqual(linesA);
  });
  it("no recupera ni conserva nada si el pago ya se confirmó", async () => {
    const tab = createCheckoutAttempts({ session: memory(), local: memory() });
    tab.prepared("cart_A", linesA);
    tab.begin("cart_A");
    expect(
      await restorableLines(tab, vi.fn().mockResolvedValue("paid")),
    ).toBeNull();
    expect(tab.current()).toBeNull();
  });
  it("no trae a esta pestaña la bolsa de otra", async () => {
    const local = memory();
    const other = createCheckoutAttempts({ session: memory(), local });
    other.prepared("cart_B", linesB);
    other.begin("cart_B");
    const fresh = createCheckoutAttempts({ session: memory(), local });
    const status = vi.fn();
    expect(await restorableLines(fresh, status)).toBeNull();
    // Ni siquiera después de asociar el intento de respaldo a la pestaña.
    expect(fresh.current()?.cartId).toBe("cart_B");
    expect(await restorableLines(fresh, status)).toBeNull();
    expect(status).not.toHaveBeenCalled();
  });
});

describe("líneas recuperables", () => {
  it("descarta variantes que no están en el catálogo cargado o se agotaron", () => {
    const product = {
      variants: [
        { id: "variant_a", available: true },
        { id: "variant_b", available: false },
      ],
    } as unknown as Parameters<typeof availableLines>[1][number];
    expect(
      availableLines(
        [
          { variantId: "variant_a", quantity: 1 },
          { variantId: "variant_b", quantity: 1 },
          { variantId: "variant_x", quantity: 3 },
        ],
        [product],
      ),
    ).toEqual([{ variantId: "variant_a", quantity: 1 }]);
  });
});
