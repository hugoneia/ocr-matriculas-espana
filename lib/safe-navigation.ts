/**
 * Guarda global para la navegación programática (router.push/replace/…).
 *
 * En expo-router 57 esas llamadas no navegan al instante: se encolan en
 * routingQueue y un efecto pasivo de NavigationContainerInner las ejecuta
 * con getNavigateAction(), que lanza "Attempted to navigate before
 * mounting the Root Layout component" si en ese momento
 * navigationRef.isReady() es false. isReady() solo es true cuando el
 * navegador raíz ha registrado su listener de foco, también en un efecto
 * pasivo; y en Android el primer render de NavigationContainerInner es
 * un fallback sin Root Layout mientras se resuelve la URL inicial
 * (getInitialURL es una promesa y redirectSystemPath también). En un
 * remount en caliente (actividad recreada, vuelta desde otra app) hay
 * por tanto una ventana real en la que encolar una navegación puede
 * tumbar la app, aunque el Root Layout renderice el Stack desde su
 * primer render.
 *
 * Señal fiable de "listo": navigationRef.isReady() consultado en vivo
 * sobre el ref de useNavigationContainerRef(). useRootNavigationState()
 * no sirve como guarda: devuelve una foto del estado sin suscripción,
 * así que puede seguir diciendo "sin clave" (o con clave vieja) cuando
 * el navegador ya está listo, y viceversa.
 *
 * Toda navegación programática de la app debe pasar por aquí: si la raíz
 * está lista se ejecuta al instante; si no, se encola (una por clave,
 * las repetidas se fusionan) y se ejecuta en cuanto isReady() pase a
 * true, sin perderla ni duplicarla. Cada ejecución/encolado se registra
 * con su origen para discriminar en logcat qué navegación era si el
 * crash volviera por otra vía.
 */

export type RootNavigationRefLike = {
  isReady?: () => boolean;
  addListener?: (event: "state", callback: () => void) => () => void;
};

type PendingNavigation = {
  key: string;
  origin: string;
  action: () => void;
  enqueuedAt: number;
};

const POLL_INTERVAL_MS = 50;
// Margen amplio para un remount en caliente con el JS ocupado
// (escaneo/OCR); pasado ese tiempo la navegación ya sería obsoleta y
// se descarta con log en vez de dispararse minutos después.
const MAX_WAIT_MS = 15_000;

const pending: PendingNavigation[] = [];
let pollTimer: ReturnType<typeof setInterval> | null = null;
let stateUnsubscribe: (() => void) | null = null;
let watchedRef: RootNavigationRefLike | null = null;

function isRootReady(ref: RootNavigationRefLike): boolean {
  try {
    return ref.isReady?.() === true;
  } catch {
    return false;
  }
}

function stopWatching() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (stateUnsubscribe) {
    try {
      stateUnsubscribe();
    } catch {
      // El contenedor ya se desmontó; nada que limpiar.
    }
    stateUnsubscribe = null;
  }
  watchedRef = null;
}

function flushPending(ref: RootNavigationRefLike) {
  if (!isRootReady(ref)) return;
  const ready = pending.splice(0, pending.length);
  stopWatching();
  for (const item of ready) {
    console.log("[OCR][NAV-DIAG] Navegación programática ejecutada", {
      origin: item.origin,
      waitedMs: Date.now() - item.enqueuedAt,
    });
    try {
      item.action();
    } catch (error) {
      console.error(
        "[OCR][NAV-DIAG] Navegación programática falló",
        { origin: item.origin },
        error
      );
    }
  }
}

function ensureWatching(ref: RootNavigationRefLike) {
  if (watchedRef === ref && pollTimer !== null) return;
  stopWatching();
  watchedRef = ref;
  // El evento "state" avisa en cuanto el navegador raíz emite estado;
  // el sondeo cubre el caso de que el listener se registrara sobre un
  // contenedor que luego se sustituye en un remount.
  try {
    stateUnsubscribe =
      ref.addListener?.("state", () => flushPending(ref)) ?? null;
  } catch {
    stateUnsubscribe = null;
  }
  pollTimer = setInterval(() => {
    const now = Date.now();
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      if (now - pending[i].enqueuedAt > MAX_WAIT_MS) {
        const [expired] = pending.splice(i, 1);
        console.error(
          "[OCR][NAV-DIAG] Navegación programática descartada: raíz no lista",
          { origin: expired.origin, waitedMs: now - expired.enqueuedAt }
        );
      }
    }
    if (pending.length === 0) {
      stopWatching();
      return;
    }
    flushPending(ref);
  }, POLL_INTERVAL_MS);
}

/**
 * Ejecuta `action` (la llamada router.*) solo cuando el navegador raíz
 * esté listo. Devuelve una función para cancelar la navegación si aún
 * estaba encolada (p. ej. al desmontarse la pantalla que la pidió).
 */
export function runWhenRootNavigationReady(
  ref: RootNavigationRefLike,
  origin: string,
  action: () => void,
  key: string = origin
): () => void {
  if (isRootReady(ref)) {
    console.log("[OCR][NAV-DIAG] Navegación programática ejecutada", {
      origin,
      waitedMs: 0,
    });
    action();
    return () => undefined;
  }

  const existing = pending.find((item) => item.key === key);
  if (existing) {
    // Misma navegación pedida dos veces antes de estar listo (timers
    // repetidos, efecto re-ejecutado): se conserva una sola.
    existing.action = action;
    existing.origin = origin;
    console.log("[OCR][NAV-DIAG] Navegación programática fusionada", {
      origin,
    });
  } else {
    pending.push({ key, origin, action, enqueuedAt: Date.now() });
    console.log(
      "[OCR][NAV-DIAG] Navegación programática encolada: raíz no lista",
      { origin }
    );
  }
  ensureWatching(ref);
  // Por si la raíz quedó lista entre la comprobación y el encolado.
  flushPending(ref);

  return () => {
    const index = pending.findIndex((item) => item.key === key);
    if (index >= 0) {
      pending.splice(index, 1);
      console.log("[OCR][NAV-DIAG] Navegación programática cancelada", {
        origin,
      });
      if (pending.length === 0) stopWatching();
    }
  };
}
