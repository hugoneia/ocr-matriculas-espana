import { describe, expect, it, vi } from "vitest";

import {
  computeToastTops,
  EMPTY_TOAST_LANES,
  enqueueAnchoredToast,
  expireAnchoredToast,
  expireSecondaryToast,
  showSecondaryToastInState,
  ToastLanesStore,
  type AnchoredToast,
} from "./toast-lanes";

const toast = (id: string): AnchoredToast => ({
  id,
  message: id,
  durationMs: 1_500,
});

describe("toast lanes", () => {
  it("no sustituye el naranja activo: el siguiente espera en cola FIFO", () => {
    let state = enqueueAnchoredToast(EMPTY_TOAST_LANES, "registry", toast("a"));
    state = enqueueAnchoredToast(state, "registry", toast("b"));
    state = enqueueAnchoredToast(state, "registry", toast("c"));
    expect(state.registryActive?.id).toBe("a");
    expect(state.registryQueue.map((t) => t.id)).toEqual(["b", "c"]);

    state = expireAnchoredToast(state, "registry", "a");
    expect(state.registryActive?.id).toBe("b");
    expect(state.registryQueue.map((t) => t.id)).toEqual(["c"]);
  });

  it("descarta el pendiente más antiguo al pasar de 3, nunca el activo", () => {
    let state = enqueueAnchoredToast(EMPTY_TOAST_LANES, "custom", toast("a"));
    for (const id of ["b", "c", "d", "e"]) {
      state = enqueueAnchoredToast(state, "custom", toast(id));
    }
    expect(state.customActive?.id).toBe("a");
    expect(state.customQueue.map((t) => t.id)).toEqual(["c", "d", "e"]);
  });

  it("naranja y rojo son carriles independientes", () => {
    let state = enqueueAnchoredToast(EMPTY_TOAST_LANES, "registry", toast("n"));
    state = enqueueAnchoredToast(state, "custom", toast("r"));
    state = expireAnchoredToast(state, "registry", "n");
    expect(state.registryActive).toBeNull();
    expect(state.customActive?.id).toBe("r");
  });

  it("expirar con id ajeno no toca el activo", () => {
    const state = enqueueAnchoredToast(EMPTY_TOAST_LANES, "registry", toast("a"));
    expect(expireAnchoredToast(state, "registry", "otro")).toBe(state);
  });

  it("los secundarios se sustituyen entre sí sin tocar anclados", () => {
    let state = enqueueAnchoredToast(EMPTY_TOAST_LANES, "registry", toast("n"));
    state = showSecondaryToastInState(state, {
      id: "g",
      message: "sin registro",
      type: "success",
      durationMs: 1_500,
    });
    state = showSecondaryToastInState(state, {
      id: "e",
      message: "error",
      type: "error",
      durationMs: 1_500,
    });
    expect(state.secondary?.id).toBe("e");
    expect(state.registryActive?.id).toBe("n");
    state = expireSecondaryToast(state, "g");
    expect(state.secondary?.id).toBe("e");
    state = expireSecondaryToast(state, "e");
    expect(state.secondary).toBeNull();
    expect(state.registryActive?.id).toBe("n");
  });

  it("posiciones: secundario en cascada debajo de los anclados", () => {
    expect(computeToastTops(EMPTY_TOAST_LANES).secondaryTop).toBe(58);

    const onlyRegistry = enqueueAnchoredToast(
      EMPTY_TOAST_LANES,
      "registry",
      toast("n"),
    );
    expect(computeToastTops(onlyRegistry, { registry: 42 })).toEqual({
      registryTop: 58,
      customTop: 116,
      secondaryTop: 108,
    });

    const both = enqueueAnchoredToast(onlyRegistry, "custom", toast("r"));
    expect(
      computeToastTops(both, { registry: 42, custom: 42 }).secondaryTop,
    ).toBe(166);

    // Naranja multilínea empuja el rojo hacia abajo.
    const tall = computeToastTops(both, { registry: 90, custom: 42 });
    expect(tall.customTop).toBe(156);
    expect(tall.secondaryTop).toBe(206);

    const onlyCustom = enqueueAnchoredToast(
      EMPTY_TOAST_LANES,
      "custom",
      toast("r"),
    );
    expect(computeToastTops(onlyCustom, { custom: 42 }).secondaryTop).toBe(166);
  });

  it("store: cada anclado cumple su duración y el secundario no lo cancela", () => {
    vi.useFakeTimers();
    try {
      const store = new ToastLanesStore();
      store.enqueueRegistry("n1", 1_500);
      store.enqueueRegistry("n2", 1_500);
      store.enqueueCustom("r1", 2_500);
      store.showSecondary("sin registro", "success", 1_500);
      store.showSecondary("error", "error", 1_500);

      expect(store.getState().registryActive?.message).toBe("n1");
      expect(store.getState().secondary?.message).toBe("error");

      vi.advanceTimersByTime(1_500);
      // n1 cumplió su tiempo y entra n2; el secundario expiró solo.
      expect(store.getState().registryActive?.message).toBe("n2");
      expect(store.getState().secondary).toBeNull();
      expect(store.getState().customActive?.message).toBe("r1");

      vi.advanceTimersByTime(1_000);
      expect(store.getState().customActive).toBeNull();
      expect(store.getState().registryActive?.message).toBe("n2");

      vi.advanceTimersByTime(500);
      expect(store.getState().registryActive).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
