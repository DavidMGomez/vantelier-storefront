import { afterEach, describe, expect, it, vi } from "vitest";
import { openEpaycoCheckout } from "../src/features/commerce/infrastructure/epayco-checkout";

type FakeScript = {
  src: string;
  async: boolean;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  removed: boolean;
  remove: () => void;
};

afterEach(() => vi.unstubAllGlobals());

describe("checkout de ePayco", () => {
  it("permite reintentar si el script carga sin inicializar ePayco", async () => {
    const scripts: FakeScript[] = [];
    const open = vi.fn();
    const configure = vi.fn(() => ({ open }));
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", {
      createElement: vi.fn(() => {
        const script: FakeScript = {
          src: "",
          async: false,
          onload: null,
          onerror: null,
          removed: false,
          remove() {
            script.removed = true;
          },
        };
        scripts.push(script);
        return script;
      }),
      head: {
        appendChild() {},
      },
    });

    const first = openEpaycoCheckout("session_1", true);
    scripts[0].onload?.();
    await expect(first).rejects.toThrow("ePayco");
    expect(scripts[0].removed).toBe(true);

    const retry = openEpaycoCheckout("session_2", false);
    (window as unknown as { ePayco: unknown }).ePayco = {
      checkout: { configure },
    };
    scripts[1].onload?.();
    await expect(retry).resolves.toBeUndefined();
    expect(scripts).toHaveLength(2);
    expect(configure).toHaveBeenCalledWith({
      sessionId: "session_2",
      type: "standard",
      test: false,
    });
    expect(open).toHaveBeenCalledOnce();
  });
});
