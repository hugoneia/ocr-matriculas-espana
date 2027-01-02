// Carriles de toast de OCR.
//
// Naranja de registro y rojo personalizado son avisos anclados: cada
// uno cumple íntegra su duración y ninguno puede ser tapado ni
// cancelado por un aviso secundario. Si llega otro del mismo carril
// espera en cola FIFO (máximo 3 pendientes; al llenarse se descarta
// el pendiente más antiguo, nunca el activo).
//
// Gris (sin registro), negro (error) y el naranja explicativo de CSV
// comparten un único hueco secundario en cascada debajo de los
// anclados visibles y se sustituyen entre sí, como hasta ahora.

export interface ToastRegistryInfo {
  detections?: number;
  isHome: boolean;
}

export interface AnchoredToast {
  id: string;
  message: string;
  durationMs: number;
  registry?: ToastRegistryInfo;
}

export type SecondaryToastType = "success" | "error" | "csv";

export interface SecondaryToast {
  id: string;
  message: string;
  type: SecondaryToastType;
  durationMs: number;
}

export type AnchoredLane = "registry" | "custom";

export interface ToastLanesState {
  registryActive: AnchoredToast | null;
  registryQueue: AnchoredToast[];
  customActive: AnchoredToast | null;
  customQueue: AnchoredToast[];
  secondary: SecondaryToast | null;
}

export const MAX_PENDING_ANCHORED_TOASTS = 3;
export const REGISTRY_TOAST_TOP = 58;
export const CUSTOM_TOAST_TOP = 116;
export const TOAST_LANE_GAP = 8;
export const DEFAULT_TOAST_HEIGHT = 42;

export const EMPTY_TOAST_LANES: ToastLanesState = {
  registryActive: null,
  registryQueue: [],
  customActive: null,
  customQueue: [],
  secondary: null,
};

function activeKey(lane: AnchoredLane): "registryActive" | "customActive" {
  return lane === "registry" ? "registryActive" : "customActive";
}

function queueKey(lane: AnchoredLane): "registryQueue" | "customQueue" {
  return lane === "registry" ? "registryQueue" : "customQueue";
}

export function enqueueAnchoredToast(
  state: ToastLanesState,
  lane: AnchoredLane,
  toast: AnchoredToast,
): ToastLanesState {
  const active = state[activeKey(lane)];
  if (!active) {
    return { ...state, [activeKey(lane)]: toast };
  }
  const queue = [...state[queueKey(lane)], toast].slice(
    -MAX_PENDING_ANCHORED_TOASTS,
  );
  return { ...state, [queueKey(lane)]: queue };
}

export function expireAnchoredToast(
  state: ToastLanesState,
  lane: AnchoredLane,
  toastId: string,
): ToastLanesState {
  const active = state[activeKey(lane)];
  if (!active || active.id !== toastId) return state;
  const [next, ...rest] = state[queueKey(lane)];
  return {
    ...state,
    [activeKey(lane)]: next ?? null,
    [queueKey(lane)]: rest,
  };
}

export function showSecondaryToastInState(
  state: ToastLanesState,
  toast: SecondaryToast,
): ToastLanesState {
  return { ...state, secondary: toast };
}

export function expireSecondaryToast(
  state: ToastLanesState,
  toastId: string,
): ToastLanesState {
  if (!state.secondary || state.secondary.id !== toastId) return state;
  return { ...state, secondary: null };
}

export interface ToastTops {
  registryTop: number;
  customTop: number;
  secondaryTop: number;
}

/**
 * Posiciones verticales según alturas medidas. Sin medición aún se
 * usa la altura típica de una línea para no solapar en el primer
 * frame. El rojo conserva su top histórico (116) salvo que el
 * naranja crezca y lo empuje hacia abajo; el secundario va debajo
 * del último anclado visible, o arriba del todo si no hay ninguno.
 */
export function computeToastTops(
  state: ToastLanesState,
  heights: { registry?: number; custom?: number } = {},
): ToastTops {
  const registryHeight = state.registryActive
    ? (heights.registry ?? DEFAULT_TOAST_HEIGHT)
    : 0;
  const customHeight = state.customActive
    ? (heights.custom ?? DEFAULT_TOAST_HEIGHT)
    : 0;

  const registryTop = REGISTRY_TOAST_TOP;
  const customTop = state.registryActive
    ? Math.max(
        CUSTOM_TOAST_TOP,
        registryTop + registryHeight + TOAST_LANE_GAP,
      )
    : CUSTOM_TOAST_TOP;

  let secondaryTop = REGISTRY_TOAST_TOP;
  if (state.customActive) {
    secondaryTop = customTop + customHeight + TOAST_LANE_GAP;
  } else if (state.registryActive) {
    secondaryTop = registryTop + registryHeight + TOAST_LANE_GAP;
  }

  return { registryTop, customTop, secondaryTop };
}

type Listener = () => void;

export class ToastLanesStore {
  private state: ToastLanesState = EMPTY_TOAST_LANES;
  private listeners = new Set<Listener>();
  private counter = 0;
  private timers: Record<AnchoredLane, ReturnType<typeof setTimeout> | null> =
    { registry: null, custom: null };
  private secondaryTimer: ReturnType<typeof setTimeout> | null = null;

  getState = (): ToastLanesState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(next: ToastLanesState) {
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${Date.now()}-${this.counter}`;
  }

  private scheduleAnchored(lane: AnchoredLane, toast: AnchoredToast) {
    if (this.timers[lane]) clearTimeout(this.timers[lane]);
    this.timers[lane] = setTimeout(() => {
      this.timers[lane] = null;
      const before = this.state;
      const after = expireAnchoredToast(before, lane, toast.id);
      this.emit(after);
      const promoted = after[activeKey(lane)];
      if (promoted && promoted.id !== toast.id) {
        this.scheduleAnchored(lane, promoted);
      }
    }, toast.durationMs);
  }

  enqueueRegistry(
    message: string,
    durationMs: number,
    registry?: ToastRegistryInfo,
  ) {
    const toast: AnchoredToast = {
      id: this.nextId("registry"),
      message,
      durationMs,
      registry,
    };
    const wasActive = this.state.registryActive;
    this.emit(enqueueAnchoredToast(this.state, "registry", toast));
    if (!wasActive) this.scheduleAnchored("registry", toast);
  }

  enqueueCustom(message: string, durationMs: number) {
    const toast: AnchoredToast = {
      id: this.nextId("custom"),
      message,
      durationMs,
    };
    const wasActive = this.state.customActive;
    this.emit(enqueueAnchoredToast(this.state, "custom", toast));
    if (!wasActive) this.scheduleAnchored("custom", toast);
  }

  showSecondary(
    message: string,
    type: SecondaryToastType,
    durationMs: number,
  ) {
    const toast: SecondaryToast = {
      id: this.nextId("secondary"),
      message,
      type,
      durationMs,
    };
    if (this.secondaryTimer) clearTimeout(this.secondaryTimer);
    this.emit(showSecondaryToastInState(this.state, toast));
    this.secondaryTimer = setTimeout(() => {
      this.secondaryTimer = null;
      this.emit(expireSecondaryToast(this.state, toast.id));
    }, durationMs);
  }

  resetForTests() {
    for (const lane of ["registry", "custom"] as const) {
      if (this.timers[lane]) clearTimeout(this.timers[lane]);
      this.timers[lane] = null;
    }
    if (this.secondaryTimer) clearTimeout(this.secondaryTimer);
    this.secondaryTimer = null;
    this.emit(EMPTY_TOAST_LANES);
  }
}

export const toastLanesStore = new ToastLanesStore();

export function showRegistryToast(
  message: string,
  durationMs: number,
  registry?: ToastRegistryInfo,
) {
  toastLanesStore.enqueueRegistry(message, durationMs, registry);
}

export function showCustomAlertToast(message: string, durationMs: number) {
  toastLanesStore.enqueueCustom(message, durationMs);
}

export function showSecondaryToast(
  message: string,
  type: SecondaryToastType,
  durationMs: number,
) {
  toastLanesStore.showSecondary(message, type, durationMs);
}
