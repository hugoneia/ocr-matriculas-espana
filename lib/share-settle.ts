import * as Sharing from "expo-sharing";
import { AppState } from "react-native";

/**
 * Rodeo de la promesa de Sharing.shareAsync, espejo del de LPD
 * (lib/share-csv.ts): el chooser lanza el destino con
 * FORWARD_RESULT, así que la promesa no se resuelve hasta que la
 * actividad destino termina. Si el destino es la otra app y el
 * usuario vuelve con atrás (moveTaskToBack, sin terminarla) o
 * comparte a la propia OCR, la promesa puede quedar colgada y la
 * siguiente exportación lanzaría SharingInProgressException.
 *
 * No se espera solo a esa promesa: si la app salió a segundo plano
 * (selector/destino) y volvió a primer plano, breve gracia y la
 * exportación se da por terminada; límite absoluto de seguridad.
 */
const SHARE_RETURN_GRACE_MS = 1000;
const SHARE_ABSOLUTE_TIMEOUT_MS = 45 * 1000;

type AppStateSubscribe = (
  listener: (state: string) => void
) => { remove: () => void };

export function waitForShareToSettle(
  sharePromise: Promise<void>,
  subscribeAppState: AppStateSubscribe,
  options?: {
    returnGraceMs?: number;
    absoluteTimeoutMs?: number;
  }
): Promise<void> {
  const returnGraceMs = options?.returnGraceMs ?? SHARE_RETURN_GRACE_MS;
  const absoluteTimeoutMs =
    options?.absoluteTimeoutMs ?? SHARE_ABSOLUTE_TIMEOUT_MS;

  return new Promise<void>((resolve, reject) => {
    let finished = false;
    let leftForeground = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const subscription = subscribeAppState((state) => {
      if (finished) {
        return;
      }
      if (state !== "active") {
        leftForeground = true;
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        return;
      }
      if (leftForeground && !graceTimer) {
        graceTimer = setTimeout(finish, returnGraceMs);
      }
    });

    const absoluteTimer = setTimeout(finish, absoluteTimeoutMs);

    function cleanup() {
      subscription.remove();
      clearTimeout(absoluteTimer);
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    }

    function finish() {
      if (finished) {
        return;
      }
      finished = true;
      cleanup();
      resolve();
    }

    sharePromise.then(
      () => finish(),
      (error) => {
        if (finished) {
          return;
        }
        finished = true;
        cleanup();
        reject(error);
      }
    );
  });
}

/** Sharing.shareAsync sin quedar colgado si el destino no termina. */
export async function shareFileSettled(
  uri: string,
  options?: Sharing.SharingOptions
): Promise<void> {
  await waitForShareToSettle(Sharing.shareAsync(uri, options), (listener) =>
    AppState.addEventListener("change", listener)
  );
}
