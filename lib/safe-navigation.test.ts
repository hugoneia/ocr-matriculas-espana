import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function loadSafeNavigation() {
  vi.resetModules();
  return import("./safe-navigation");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("runWhenRootNavigationReady", () => {
  it("ejecuta al instante si la raíz ya está lista", async () => {
    const { runWhenRootNavigationReady } = await loadSafeNavigation();
    const action = vi.fn();
    runWhenRootNavigationReady({ isReady: () => true }, "test", action);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("encola y ejecuta una sola vez cuando la raíz queda lista", async () => {
    const { runWhenRootNavigationReady } = await loadSafeNavigation();
    let ready = false;
    const action = vi.fn();
    runWhenRootNavigationReady({ isReady: () => ready }, "test", action);
    expect(action).not.toHaveBeenCalled();

    ready = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(action).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("fusiona navegaciones repetidas con la misma clave", async () => {
    const { runWhenRootNavigationReady } = await loadSafeNavigation();
    let ready = false;
    const first = vi.fn();
    const second = vi.fn();
    runWhenRootNavigationReady({ isReady: () => ready }, "oauth", first);
    runWhenRootNavigationReady({ isReady: () => ready }, "oauth", second);

    ready = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("la cancelación evita ejecutar la navegación encolada", async () => {
    const { runWhenRootNavigationReady } = await loadSafeNavigation();
    let ready = false;
    const action = vi.fn();
    const cancel = runWhenRootNavigationReady(
      { isReady: () => ready },
      "test",
      action
    );
    cancel();

    ready = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(action).not.toHaveBeenCalled();
  });

  it("descarta con log si la raíz nunca queda lista", async () => {
    const { runWhenRootNavigationReady } = await loadSafeNavigation();
    const action = vi.fn();
    runWhenRootNavigationReady({ isReady: () => false }, "test", action);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(action).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });
});
