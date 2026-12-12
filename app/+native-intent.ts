import { getShareExtensionKey } from "expo-share-intent";

/**
 * Procesa únicamente URLs propias de la extensión de compartir y
 * deep-links conocidos de la app. Mismo patrón ya probado en
 * license-plate-detector (LPD).
 *
 * Antes se devolvía "/" para el intent compartido y el `path` tal cual
 * para todo lo demás, incluida la URI raíz genérica
 * (scheme://, scheme derivado en app.config.ts) que Expo Router
 * obtiene al abrir o reactivar la actividad. Devolver una ruta obliga a Router a navegar
 * justo cuando la actividad se está creando o recreando (arranque en
 * frío con CSV, o vuelta atrás desde LPD con la actividad de OCR
 * destruida en segundo plano); si en ese instante el navegador raíz
 * aún no está montado, expo-router lanza "Attempted to navigate
 * before mounting the Root Layout" y la app se cierra.
 *
 * El CSV compartido en Android se consume exclusivamente desde
 * ShareIntentProvider en el Root Layout (cola lib/share-csv-queue.ts),
 * nunca desde esta ruta, y el arranque en frío ya cae en `(tabs)` por
 * el anchor de `unstable_settings`. Por eso el intent compartido y la
 * URI raíz se ignoran devolviendo "" siempre, también con
 * `initial === true`. Cualquier URL desconocida también se ignora en
 * vez de devolverse tal cual, para que Router no reconstruya el
 * estado de navegación ni resuelva el anchor.
 */

// Rutas reales de la app (los grupos entre paréntesis no forman parte
// de la URL en Expo Router). Se aceptan con y sin el segmento `(tabs)`
// porque ambas formas resuelven a la misma pantalla. oauth/callback
// debe seguir navegando: es el retorno del inicio de sesión web.
const KNOWN_DEEP_LINK_PATHS = new Set([
  "(tabs)",
  "(tabs)/index",
  "(tabs)/mapa",
  "(tabs)/registro",
  "(tabs)/registros",
  "index",
  "mapa",
  "registro",
  "registros",
  "oauth/callback",
]);

function toKnownDeepLinkPath(path: string): string | null {
  // El scheme se deriva en app.config.ts (no es un literal en el
  // repo): se retira cualquier scheme propio en vez de fijar uno.
  const withoutScheme = path.replace(/^[a-z][a-z0-9+.-]*:\/+/i, "");
  const queryIndex = withoutScheme.search(/[?#]/);
  const routePart =
    queryIndex >= 0 ? withoutScheme.slice(0, queryIndex) : withoutScheme;
  const suffix = queryIndex >= 0 ? withoutScheme.slice(queryIndex) : "";
  const normalized = routePart.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!KNOWN_DEEP_LINK_PATHS.has(normalized)) return null;
  return `/${normalized}${suffix}`;
}

export async function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}) {
  // Sin la URL completa: puede llevar datos del intent compartido o
  // del callback OAuth. Log sin __DEV__ a propósito: debe verse en
  // logcat de la APK release para discriminar qué URL procesó Router
  // si vuelve el crash de navegación al montar.
  console.log("[OCR][NAV-DIAG] redirectSystemPath entrada", { initial });
  try {
    const traceResult = (reason: string, result: string | null) => {
      console.log("[OCR][NAV-DIAG] redirectSystemPath resultado", {
        reason,
        // El resultado de un deep-link conocido puede llevar query
        // (callback OAuth): solo se registra la ruta, sin sufijo.
        // result puede ser null (share/root/desconocida): split sobre
        // null lanzaba y el catch registraba un console.error espurio
        // en cada arranque/reactivación, aunque se devolvía null igual.
        result: result?.split(/[?#]/)[0] ?? null,
        initial,
      });
      return result;
    };

    const isGenericRootUri = /^[a-z][a-z0-9+.-]*:\/?\/?$/i.test(path);
    const isShareExtensionUri = path.includes(
      `dataUrl=${getShareExtensionKey()}`
    );
    const knownDeepLinkPath = isGenericRootUri
      ? null
      : toKnownDeepLinkPath(path);

    if (isShareExtensionUri) {
      // La extensión iOS está deshabilitada (disableIOS), pero se
      // conserva el caso sin navegar, como en LPD.
      return traceResult("share-extension", null);
    }

    if (isGenericRootUri) {
      return traceResult("generic-root-uri", null);
    }

    if (knownDeepLinkPath !== null) {
      return traceResult("deep-link", knownDeepLinkPath);
    }

    return traceResult("unknown-url", null);
  } catch (error) {
    console.error("[OCR][NAV-DIAG] Error procesando native-intent", error);
    return null;
  }
}
