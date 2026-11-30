import { afterEach, describe, expect, it, vi } from "vitest";
import { validateShippingAddress } from "../src/features/commerce/domain/checkout";
import { createMedusaCheckout } from "../src/features/commerce/infrastructure/medusa-checkout";
import { POST } from "../src/app/api/checkout/cart/route";
import { loadPaymentMethods } from "../src/features/commerce/infrastructure/browser-checkout";
import { GET as listPaymentMethods } from "../src/app/api/checkout/payment-methods/route";

const config = {
  backendUrl: "http://127.0.0.1:9000",
  publishableKey: "pk_test",
  regionId: "reg_colombia",
};
const address = {
  email: "  ana@example.com ",
  firstName: "Ana",
  lastName: "Gómez",
  phone: "+57 300 123 4567",
  address1: "Calle 5 # 10-20",
  address2: "Apto 301",
  city: "Popayán",
  province: "Cauca",
  postalCode: "190001",
};
const lines = [{ variantId: "variant_s", quantity: 2 }];
const cartTotals = {
  id: "cart_1",
  currency_code: "cop",
  item_total: 298000,
  shipping_total: 0,
  tax_total: 47580,
  total: 298000,
};
function medusaFlow(
  overrides: {
    options?: unknown[];
    cartStatus?: number;
    providers?: Response | Error;
  } = {},
) {
  return vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        overrides.cartStatus
          ? { message: "Variant out of stock" }
          : { cart: { ...cartTotals, shipping_total: 0 } },
        { status: overrides.cartStatus || 200 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({
        shipping_options: overrides.options ?? [
          { id: "so_express", name: "Express", amount: 12000 },
          { id: "so_included", name: "Envío incluido", amount: 0 },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json({ cart: cartTotals }))
    .mockImplementationOnce(async () => {
      if (overrides.providers instanceof Error) throw overrides.providers;
      return (
        overrides.providers ??
        Response.json({
          payment_providers: [
            { id: "pp_system_default" },
            { id: "pp_mercadopago_mercadopago" },
            { id: "pp_wompi_wompi" },
            { id: "pp_epayco_epayco" },
          ],
        })
      );
    });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("datos de envío", () => {
  it("normaliza espacios y conserva solo los campos esperados", () => {
    expect(
      validateShippingAddress({ ...address, injected: "<script>" }),
    ).toEqual({ ...address, email: "ana@example.com" });
  });
  it.each([
    ["email", "sin-arroba"],
    ["firstName", ""],
    ["phone", "12"],
    ["address1", "x"],
    ["city", ""],
    ["province", ""],
    ["postalCode", "ABC"],
  ])("rechaza %s inválido con un mensaje para el comprador", (field, value) => {
    expect(() =>
      validateShippingAddress({ ...address, [field]: value }),
    ).toThrow(/Revisa/);
  });
  it("acepta dirección complementaria y código postal vacíos", () => {
    expect(
      validateShippingAddress({ ...address, address2: "", postalCode: "" }),
    ).toMatchObject({ address2: "", postalCode: "" });
  });
});

describe("checkout Medusa", () => {
  it("crea el carrito con dirección colombiana, elige el envío más económico y devuelve los totales de Medusa", async () => {
    const fetchMock = medusaFlow();
    vi.stubGlobal("fetch", fetchMock);
    const summary = await createMedusaCheckout(config).prepare(
      lines,
      validateShippingAddress(address),
    );
    expect(summary).toEqual({
      cartId: "cart_1",
      currency: "COP",
      itemTotal: 298000,
      shippingTotal: 0,
      taxTotal: 47580,
      total: 298000,
      shippingLabel: "Envío incluido",
      destination: "Popayán, Cauca",
      // solo medios integrados, en orden fijo; nunca el proveedor de sistema
      paymentMethods: [
        { id: "pp_wompi_wompi", label: "Wompi" },
        { id: "pp_mercadopago_mercadopago", label: "Mercado Pago" },
        { id: "pp_epayco_epayco", label: "ePayco" },
      ],
    });
    expect(fetchMock.mock.calls[3][0]).toBe(
      "http://127.0.0.1:9000/store/payment-providers?region_id=reg_colombia",
    );
    const [createUrl, createInit] = fetchMock.mock.calls[0];
    expect(createUrl).toBe("http://127.0.0.1:9000/store/carts");
    expect(createInit.headers["x-publishable-api-key"]).toBe("pk_test");
    expect(JSON.parse(createInit.body)).toEqual({
      region_id: "reg_colombia",
      email: "ana@example.com",
      items: [{ variant_id: "variant_s", quantity: 2 }],
      shipping_address: {
        first_name: "Ana",
        last_name: "Gómez",
        phone: "+57 300 123 4567",
        address_1: "Calle 5 # 10-20",
        address_2: "Apto 301",
        city: "Popayán",
        province: "Cauca",
        postal_code: "190001",
        country_code: "co",
      },
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "http://127.0.0.1:9000/store/shipping-options?cart_id=cart_1",
    );
    expect(fetchMock.mock.calls[2][0]).toBe(
      "http://127.0.0.1:9000/store/carts/cart_1/shipping-methods",
    );
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({
      option_id: "so_included",
    });
  });
  it("ofrece solo los medios de pago habilitados en Medusa", async () => {
    vi.stubGlobal(
      "fetch",
      medusaFlow({
        providers: Response.json({
          payment_providers: [
            { id: "pp_wompi_wompi", is_enabled: false },
            { id: "pp_mercadopago_mercadopago", is_enabled: true },
          ],
        }),
      }),
    );
    const summary = await createMedusaCheckout(config).prepare(
      lines,
      validateShippingAddress(address),
    );
    expect(summary.paymentMethods).toEqual([
      { id: "pp_mercadopago_mercadopago", label: "Mercado Pago" },
    ]);
  });
  it.each([
    ["un 503", Response.json({ message: "Unavailable" }, { status: 503 })],
    ["un error de red", new TypeError("fetch failed")],
  ])(
    "si los medios de pago fallan por %s, el resumen queda listo para reintentar",
    async (_, providers) => {
      vi.stubGlobal("fetch", medusaFlow({ providers }));
      const summary = await createMedusaCheckout(config).prepare(
        lines,
        validateShippingAddress(address),
      );
      // null = no se pudieron consultar; [] = la tienda no tiene medios.
      expect(summary.paymentMethods).toBeNull();
      expect(summary.total).toBe(298000);
    },
  );
  it("vuelve a consultar los medios de pago del mismo carrito sin recrearlo", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ cart: { id: "cart_1", region_id: "reg_colombia" } }),
      )
      .mockResolvedValueOnce(
        Response.json({ payment_providers: [{ id: "pp_wompi_wompi" }] }),
      );
    vi.stubGlobal("fetch", fetchMock);
    expect(await createMedusaCheckout(config).paymentMethods("cart_1")).toEqual(
      [{ id: "pp_wompi_wompi", label: "Wompi" }],
    );
    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://127.0.0.1:9000/store/carts/cart_1?fields=id%2Cregion_id",
    );
    expect(fetchMock.mock.calls[1][0]).toBe(
      "http://127.0.0.1:9000/store/payment-providers?region_id=reg_colombia",
    );
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === "POST"),
    ).toBe(false);
  });
  it("informa la falla al reintentar los medios de pago", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ cart: { id: "cart_1", region_id: "reg_colombia" } }),
        )
        .mockResolvedValueOnce(Response.json({}, { status: 503 })),
    );
    await expect(
      createMedusaCheckout(config).paymentMethods("cart_1"),
    ).rejects.toThrow("No pudimos cargar los medios de pago");
  });
  it("el resumen muestra la dirección que se envió a Medusa", async () => {
    const fetchMock = medusaFlow();
    vi.stubGlobal("fetch", fetchMock);
    const sent = validateShippingAddress({ ...address, city: "Cali" });
    const summary = await createMedusaCheckout(config).prepare(lines, sent);
    // Aunque el formulario cambie después, el resumen describe el carrito creado.
    sent.city = "Bogotá";
    const { shipping_address } = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(summary.destination).toBe(
      `${shipping_address.city}, ${shipping_address.province}`,
    );
    expect(summary.destination).toBe("Cali, Cauca");
  });
  it("descarta opciones de envío sin inventario suficiente", async () => {
    const fetchMock = medusaFlow({
      options: [
        {
          id: "so_cheap",
          name: "Económico",
          amount: 0,
          insufficient_inventory: true,
        },
        {
          id: "so_express",
          name: "Express",
          amount: 12000,
          insufficient_inventory: false,
        },
      ],
    });
    vi.stubGlobal("fetch", fetchMock);
    const summary = await createMedusaCheckout(config).prepare(
      lines,
      validateShippingAddress(address),
    );
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({
      option_id: "so_express",
    });
    expect(summary.shippingLabel).toBe("Express");
  });
  it("pide reintentar cuando Medusa no responde las opciones de envío", async () => {
    const failing = medusaFlow();
    failing.mockReset();
    failing
      .mockResolvedValueOnce(Response.json({ cart: cartTotals }))
      .mockResolvedValueOnce(
        Response.json({ message: "Unavailable" }, { status: 503 }),
      );
    vi.stubGlobal("fetch", failing);
    const result = createMedusaCheckout(config).prepare(
      lines,
      validateShippingAddress(address),
    );
    await expect(result).rejects.toThrow(
      "No pudimos consultar el envío. Intenta de nuevo.",
    );
    await expect(result).rejects.not.toThrow("No hay envío disponible");
  });
  it("pide reintentar cuando falla la red al consultar el envío", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ cart: cartTotals }))
        .mockRejectedValueOnce(new TypeError("fetch failed")),
    );
    await expect(
      createMedusaCheckout(config).prepare(
        lines,
        validateShippingAddress(address),
      ),
    ).rejects.toThrow("No pudimos consultar el envío. Intenta de nuevo.");
  });
  it("explica cuando Medusa no ofrece envío para la dirección", async () => {
    vi.stubGlobal("fetch", medusaFlow({ options: [] }));
    await expect(
      createMedusaCheckout(config).prepare(
        lines,
        validateShippingAddress(address),
      ),
    ).rejects.toThrow("No hay envío disponible");
  });
  it("informa disponibilidad cuando Medusa rechaza los artículos", async () => {
    vi.stubGlobal("fetch", medusaFlow({ cartStatus: 400 }));
    await expect(
      createMedusaCheckout(config).prepare(
        lines,
        validateShippingAddress(address),
      ),
    ).rejects.toThrow("disponibilidad");
  });
  it("rechaza totales que no estén en COP o no sean números válidos", async () => {
    const fetchMock = medusaFlow();
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(Response.json({ cart: cartTotals }))
      .mockResolvedValueOnce(
        Response.json({ shipping_options: [{ id: "so", amount: 0 }] }),
      )
      .mockResolvedValueOnce(
        Response.json({ cart: { ...cartTotals, currency_code: "usd" } }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      createMedusaCheckout(config).prepare(
        lines,
        validateShippingAddress(address),
      ),
    ).rejects.toThrow("totales");
  });
});

describe("ruta /api/checkout/cart", () => {
  function post(body: unknown, headers: Record<string, string> = {}) {
    return POST(
      new Request("http://localhost:3200/api/checkout/cart", {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  }
  it("bloquea solicitudes de otro origen", async () => {
    expect(
      (await post({ lines, address }, { origin: "https://evil.test" })).status,
    ).toBe(403);
  });
  it("valida artículos y dirección antes de contactar a Medusa", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("COMMERCE_PROVIDER", "medusa");
    expect(
      (await post({ lines, address: { ...address, email: "x" } })).status,
    ).toBe(400);
    expect((await post({ lines: [], address })).status).toBe(400);
    expect((await post("{")).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("responde 413 a un cuerpo enviado por partes que supera el límite", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("COMMERCE_PROVIDER", "medusa");
    const chunk = new TextEncoder().encode("x".repeat(4000));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 10) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const response = await POST(
      new Request("http://localhost:3200/api/checkout/cart", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(sent).toBeLessThan(10);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("no prepara checkout fuera de Medusa", async () => {
    vi.stubEnv("COMMERCE_PROVIDER", "local");
    expect((await post({ lines, address })).status).toBe(503);
  });
  it("devuelve el resumen calculado por Medusa", async () => {
    vi.stubEnv("GITHUB_PAGES", "false");
    vi.stubEnv("COMMERCE_PROVIDER", "medusa");
    vi.stubEnv("MEDUSA_PUBLISHABLE_KEY", "pk_test");
    vi.stubEnv("MEDUSA_REGION_ID", "reg_colombia");
    vi.stubGlobal("fetch", medusaFlow());
    const response = await post({ lines, address });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      cartId: "cart_1",
      total: 298000,
    });
  });
});

describe("ruta /api/checkout/payment-methods", () => {
  function medusaEnv() {
    vi.stubEnv("GITHUB_PAGES", "false");
    vi.stubEnv("COMMERCE_PROVIDER", "medusa");
    vi.stubEnv("MEDUSA_PUBLISHABLE_KEY", "pk_test");
    vi.stubEnv("MEDUSA_REGION_ID", "reg_colombia");
  }
  const get = (cartId: string) =>
    listPaymentMethods(
      new Request(
        `http://localhost:3200/api/checkout/payment-methods?${new URLSearchParams({ cartId })}`,
      ),
    );
  it("no consulta Medusa con un id de carrito inválido", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    medusaEnv();
    for (const cartId of ["", "../admin", "cart_1?x=1"])
      expect((await get(cartId)).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("devuelve los medios del carrito", async () => {
    medusaEnv();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ cart: { id: "cart_1", region_id: "reg_colombia" } }),
        )
        .mockResolvedValueOnce(
          Response.json({
            payment_providers: [{ id: "pp_mercadopago_mercadopago" }],
          }),
        ),
    );
    const response = await get("cart_1");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      paymentMethods: [
        { id: "pp_mercadopago_mercadopago", label: "Mercado Pago" },
      ],
    });
  });
  it("responde 502 con un mensaje reintentable si Medusa falla", async () => {
    medusaEnv();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ cart: { id: "cart_1", region_id: "reg_colombia" } }),
        )
        .mockResolvedValueOnce(Response.json({}, { status: 503 })),
    );
    const response = await get("cart_1");
    expect(response.status).toBe(502);
    expect((await response.json()).error).toContain(
      "No pudimos cargar los medios de pago",
    );
  });
});

describe("reintento de medios de pago en el navegador", () => {
  it("consulta el mismo carrito y devuelve los medios", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        paymentMethods: [{ id: "pp_wompi_wompi", label: "Wompi" }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await loadPaymentMethods("cart_1")).toEqual([
      { id: "pp_wompi_wompi", label: "Wompi" },
    ]);
    expect(fetchMock.mock.calls[0][0]).toContain(
      "/api/checkout/payment-methods?cartId=cart_1",
    );
  });
  it("propaga el mensaje reintentable del servidor", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json(
          {
            error: "No pudimos cargar los medios de pago. Intenta de nuevo.",
          },
          { status: 502 },
        ),
      ),
    );
    await expect(loadPaymentMethods("cart_1")).rejects.toThrow(
      "No pudimos cargar los medios de pago",
    );
  });
});
