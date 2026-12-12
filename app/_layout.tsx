import "@/global.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Stack, usePathname, useRootNavigationState } from "expo-router";
import { BackHandler, DeviceEventEmitter } from "react-native";
import { ShareIntentModule, useShareIntentContext } from "expo-share-intent";

import { ShareIntentProvider } from "expo-share-intent";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import "react-native-reanimated";
import { Platform } from "react-native";
import "@/lib/_core/nativewind-pressable";
import { ThemeProvider } from "@/lib/theme-provider";
import {
  SafeAreaFrameContext,
  SafeAreaInsetsContext,
  SafeAreaProvider,
  initialWindowMetrics,
} from "react-native-safe-area-context";
import type { EdgeInsets, Metrics, Rect } from "react-native-safe-area-context";

import { trpc, createTRPCClient } from "@/lib/trpc";
import { initManusRuntime, subscribeSafeAreaInsets } from "@/lib/_core/manus-runtime";
import { getImportedPlates, importPlatesCSV } from "@/utils/import-plates-csv";
import {
  clearPendingSharedCsv,
  enqueueSharedCsv,
  loadPendingSharedCsv,
  type PendingSharedCsv,
} from "@/lib/share-csv-queue";
import { AppDialogProvider, useAppDialog } from "@/hooks/use-app-dialog";
import { AppDialogOverlay } from "@/components/app-dialog-overlay";

const DEFAULT_WEB_INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const DEFAULT_WEB_FRAME: Rect = { x: 0, y: 0, width: 0, height: 0 };

export const unstable_settings = {
  anchor: "(tabs)",
};

let rootLayoutInstanceCounter = 0;

function RootLayoutContent() {
  const pathname = usePathname();
  const rootNavigationState = useRootNavigationState();

  // Log discriminante para logcat release: confirma que el navegador
  // raíz llegó a tener clave y con qué ruta. Si el crash "Attempted
  // to navigate before mounting the Root Layout" volviera, la
  // ausencia de esta línea tras "RootLayout montado" señalaría que
  // Router intentó navegar antes de montar el Stack.
  const rootReadyLoggedRef = useRef(false);
  useEffect(() => {
    if (rootReadyLoggedRef.current || !rootNavigationState?.key) return;
    rootReadyLoggedRef.current = true;
    console.log("[OCR][NAV-DIAG] Navegador raíz listo", {
      pathname,
      routes: rootNavigationState.routes?.map((route) => route.name) ?? null,
    });
  }, [pathname, rootNavigationState]);

  const { isReady, hasShareIntent, shareIntent, error: shareIntentError, resetShareIntent } = useShareIntentContext();
  const { dialog, showDialog, closeDialog } = useAppDialog();
  const [pendingCsv, setPendingCsv] = useState<PendingSharedCsv | null>(null);
  // Claves ya encoladas con caducidad: en caliente el mismo intent
  // puede emitirse varias veces y antes la clave se limpiaba en
  // cuanto hasShareIntent pasaba a false (tras resetShareIntent),
  // así que la re-emisión volvía a encolar y el diálogo salía
  // duplicado. La deduplicación de fondo es por contenido en
  // lib/share-csv-queue.ts.
  const queuedShareKeysRef = useRef<Map<string, number>>(new Map());
  const shownShareRef = useRef<string | null>(null);
  // URIs de pendientes ya resueltos (importado/cancelado): si una
  // re-emisión resucitada vuelve a poner el mismo pendiente, su
  // diálogo no se reabre. La defensa de fondo es el tombstone por
  // contenido en lib/share-csv-queue.ts; esto cubre la misma URI.
  const resolvedShareUrisRef = useRef<Map<string, number>>(new Map());
  const markShareResolved = (uri: string) => {
    const now = Date.now();
    for (const [seenUri, seenAt] of resolvedShareUrisRef.current) {
      if (now - seenAt > 300_000) resolvedShareUrisRef.current.delete(seenUri);
    }
    resolvedShareUrisRef.current.set(uri, now);
  };
  // Retorno en un atras tras importar por share (espejo de LPD):
  // con singleTask, OCR vive en su propia tarea y atras recorria
  // la pila JS interna sin llegar a la app anterior. Al resolverse
  // el CSV se arma con la ruta actual (pathnameRef, no un cierre
  // obsoleto); atras en otra ruta navega dentro de la app sin
  // desarmar, y al volver a la ruta armada el siguiente atras mueve
  // la tarea al fondo y revela la app anterior conservando el
  // estado. Solo se desarma si moveTaskToBack devuelve true: antes
  // se desarmaba al cambiar de ruta, a los 120 s o antes de llamar,
  // y si el movimiento fallaba el retorno se perdía.
  const shareReturnArmedRef = useRef<{
    pathname: string | null;
    at: number;
  } | null>(null);
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  const pendingCsvRef = useRef(pendingCsv);
  pendingCsvRef.current = pendingCsv;
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const armShareReturn = () => {
    shareReturnArmedRef.current = {
      pathname: pathnameRef.current,
      at: Date.now(),
    };
  };

  useEffect(() => {
    const subscription = BackHandler.addEventListener(
      "hardwareBackPress",
      () => {
        const armed = shareReturnArmedRef.current;
        if (!armed) return false;
        if (dialogRef.current || pendingCsvRef.current) return false;
        // Otra ruta: atras navega dentro de la app y el retorno
        // sigue armado para cuando se vuelva a la ruta de llegada.
        if (pathnameRef.current !== armed.pathname) return false;
        const moveTaskToBack = (
          ShareIntentModule as unknown as {
            moveTaskToBack?: () => boolean;
          } | null
        )?.moveTaskToBack;
        if (typeof moveTaskToBack !== "function") return false;
        try {
          console.log("[OCR][NAV-DIAG] Atras tras importar: moveTaskToBack");
          const moved = moveTaskToBack() === true;
          // Desarmar solo si el movimiento funcionó; si no, el
          // siguiente atras lo reintenta en vez de perderse.
          if (moved) shareReturnArmedRef.current = null;
          return moved;
        } catch (error) {
          console.error("[OCR][NAV-DIAG] moveTaskToBack fallo", error);
          return false;
        }
      }
    );
    return () => subscription.remove();
  }, []);

  // El Intent se materializa en almacenamiento temporal inmediatamente.
  // Este efecto no espera a navegación ni a ningún otro estado: copia el
  // CSV a caché propia, guarda {uri, name} en AsyncStorage y limpia el
  // Intent. El diálogo se muestra en un efecto aparte, solo con la app
  // lista. Patrón de lib/parking-ok-share-queue.ts de
  // license-plate-detector, adaptado a OCR.
  useEffect(() => {
    console.log("[OCR][CSV-DIAG] intent:", {
      isReady,
      hasShareIntent,
      files: shareIntent.files?.map((file) => ({
        fileName: file.fileName,
        mimeType: file.mimeType,
        path: file.path,
      })) ?? null,
      error: shareIntentError ?? null,
    });

    if (!hasShareIntent) {
      return;
    }

    if (!isReady) return;

    const sharedFile = shareIntent.files?.find((file) =>
      file.fileName?.toLowerCase().endsWith(".csv") ||
      file.mimeType?.toLowerCase().includes("csv")
    );

    if (!sharedFile?.path) {
      console.log("[OCR][CSV-DIAG] intent sin archivo CSV; se limpia");
      resetShareIntent();
      return;
    }

    const key = `${sharedFile.path}:${sharedFile.fileName ?? ""}`;
    const now = Date.now();
    for (const [seenKey, seenAt] of queuedShareKeysRef.current) {
      if (now - seenAt > 30_000) queuedShareKeysRef.current.delete(seenKey);
    }
    // Limpiar el intent ya, antes de cualquier await, para cerrar la
    // ventana en la que un refresh de AppState lo re-emitía.
    resetShareIntent();
    if (queuedShareKeysRef.current.has(key)) {
      console.log("[OCR][CSV-DIAG] emisión repetida del intent ignorada");
      return;
    }
    queuedShareKeysRef.current.set(key, now);

    void (async () => {
      try {
        console.log("[OCR][CSV-DIAG] copiando CSV compartido a caché propia:", sharedFile.fileName);
        const { pending, alreadyResolved } = await enqueueSharedCsv({
          uri: sharedFile.path,
          name: sharedFile.fileName,
        });
        if (alreadyResolved || !pending) {
          // Re-emisión resucitada de un CSV ya importado/cancelado
          // (tombstone en la cola): sin diálogo y sin rearmar el
          // retorno, que ya quedó armado al resolverse.
          console.log(
            "[OCR][CSV-DIAG] CSV ya resuelto; no se muestra diálogo"
          );
          return;
        }
        console.log("[OCR][CSV-DIAG] CSV en cola:", pending.uri);
        setPendingCsv((current) =>
          current && current.uri === pending.uri ? current : pending
        );
      } catch (error) {
        queuedShareKeysRef.current.delete(key);
        console.error("[OCR][CSV-DIAG] no se pudo preparar el CSV compartido:", error);
        showDialog({
          title: "Error",
          message: "No se pudo recibir el archivo CSV compartido.",
          type: "error",
        });
      }
    })();
  }, [
    isReady,
    hasShareIntent,
    shareIntent.files,
    shareIntentError,
    resetShareIntent,
    showDialog,
  ]);

  // Recuperar una cola creada antes de un cierre o de un arranque en frío:
  // si la app se cerró tras encolar el CSV, el diálogo aparece al volver.
  useEffect(() => {
    void loadPendingSharedCsv().then((pending) => {
      console.log(
        "[OCR][CSV-DIAG] cola pendiente al montar:",
        pending ? `${pending.name} (${pending.uri})` : "vacía",
      );
      // No sobrescribir un CSV ya en curso: el efecto del intent puede
      // haber encolado uno nuevo mientras se leía la cola (arranque en
      // frío); un setPendingCsv(null) borraría el diálogo pendiente.
      if (queuedShareKeysRef.current.size > 0 || shownShareRef.current != null) {
        console.log("[OCR][CSV-DIAG] cola al montar ignorada: ya hay un CSV en curso");
        return;
      }
      setPendingCsv((prev) => pending ?? prev);
    }).catch((error) => {
      console.error("[OCR][CSV-DIAG] no se pudo recuperar la cola pendiente:", error);
    });
  }, []);

  // El diálogo solo se muestra con la app lista y con un CSV pendiente.
  useEffect(() => {
    if (!pendingCsv || !isReady) return;
    if (resolvedShareUrisRef.current.has(pendingCsv.uri)) {
      // Mismo pendiente resucitado tras resolverse: no reabrir el
      // diálogo y limpiar la cola por si volvió a persistirse.
      console.log(
        "[OCR][CSV-DIAG] pendiente ya resuelto; diálogo no reabierto:",
        pendingCsv.name
      );
      void clearPendingSharedCsv();
      setPendingCsv(null);
      return;
    }
    if (shownShareRef.current === pendingCsv.uri) return;
    shownShareRef.current = pendingCsv.uri;

    console.log("[OCR][CSV-DIAG] mostrando diálogo de CSV recibido:", pendingCsv.name);

    void (async () => {
      try {
        const currentPlates = await getImportedPlates();
        const hasExistingPlates = Object.keys(currentPlates).length > 0;

        showDialog({
          // id anti-duplicado: el proveedor descarta un segundo
          // diálogo con el mismo id visible o en cola.
          id: `shared-csv:${pendingCsv.contentKey ?? pendingCsv.uri}`,
          title: "CSV recibido",
          message: hasExistingPlates
            ? "El archivo contiene una lista de matrículas. Si continúas, sustituirá la lista de cotejo actual. ¿Deseas reemplazarla?"
            : "Se ha recibido una lista de matrículas. ¿Deseas importarla?",
          type: "confirm",
          buttons: [
            {
              text: "Cancelar",
              style: "cancel",
              onPress: () => {
                void clearPendingSharedCsv();
                setPendingCsv(null);
                markShareResolved(pendingCsv.uri);
                resetShareIntent();
                armShareReturn();
              },
            },
            {
              text: hasExistingPlates ? "Reemplazar" : "Importar",
              onPress: async () => {
                try {
                  const result = await importPlatesCSV({
                    uri: pendingCsv.uri,
                    name: pendingCsv.name,
                  });

                  if (result) {
                    DeviceEventEmitter.emit("imported-plates-updated");
                    showDialog(
                      result.newCount === 0
                        ? {
                            title: "Aviso",
                            message: "No se han importado matrículas nuevas.",
                            type: "warning",
                          }
                        : {
                            title: "Éxito",
                            message: `Se importaron ${Object.keys(result.newImportedPlates).length} matrículas correctamente (+${result.newCount} nuevas).`,
                            type: "success",
                          },
                    );
                  }
                } catch (error) {
                  console.error("Error importing CSV:", error);
                  showDialog({
                    title: "Error",
                    message: "No se pudo importar el archivo CSV.",
                    type: "error",
                  });
                } finally {
                  await clearPendingSharedCsv();
                  setPendingCsv(null);
                  markShareResolved(pendingCsv.uri);
                  resetShareIntent();
                  armShareReturn();
                }
              },
            },
          ],
          cancelable: false,
        });
      } catch (error) {
        console.error("Error checking imported plates:", error);
        showDialog({
          title: "Error",
          message: "No se pudo comprobar la lista de matrículas.",
          type: "error",
        });
        await clearPendingSharedCsv();
        setPendingCsv(null);
        markShareResolved(pendingCsv.uri);
        resetShareIntent();
        armShareReturn();
      }
    })();
  }, [pendingCsv, isReady, showDialog, resetShareIntent]);

  const initialInsets = initialWindowMetrics?.insets ?? DEFAULT_WEB_INSETS;
  const initialFrame = initialWindowMetrics?.frame ?? DEFAULT_WEB_FRAME;

  const [insets, setInsets] = useState<EdgeInsets>(initialInsets);
  const [frame, setFrame] = useState<Rect>(initialFrame);
  // Initialize Manus runtime for cookie injection from parent container
  useEffect(() => {
    initManusRuntime();
  }, []);

  const handleSafeAreaUpdate = useCallback((metrics: Metrics) => {
    setInsets(metrics.insets);
    setFrame(metrics.frame);
  }, []);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const unsubscribe = subscribeSafeAreaInsets(handleSafeAreaUpdate);
    return () => unsubscribe();
  }, [handleSafeAreaUpdate]);

  // Create clients once and reuse them
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            // Disable automatic refetching on window focus for mobile
            refetchOnWindowFocus: false,
            // Retry failed requests once
            retry: 1,
          },
        },
      }),
  );
  const [trpcClient] = useState(() => createTRPCClient());

  // Ensure minimum 8px padding for top and bottom on mobile
  const providerInitialMetrics = useMemo(() => {
    const metrics = initialWindowMetrics ?? { insets: initialInsets, frame: initialFrame };
    return {
      ...metrics,
      insets: {
        ...metrics.insets,
        top: Math.max(metrics.insets.top, 16),
        bottom: Math.max(metrics.insets.bottom, 12),
      },
    };
  }, [initialInsets, initialFrame]);

  const content = (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <trpc.Provider client={trpcClient} queryClient={queryClient}>
        <QueryClientProvider client={queryClient}>
          {/* Default to hiding native headers so raw route segments don't appear (e.g. "(tabs)", "products/[id]"). */}
          {/* If a screen needs the native header, explicitly enable it and set a human title via Stack.Screen options. */}
          {/* in order for ios apps tab switching to work properly, use presentation: "fullScreenModal" for login page, whenever you decide to use presentation: "modal*/}
          <Stack screenOptions={{ headerShown: false }}>
            <Stack.Screen name="(tabs)" />
            <Stack.Screen name="oauth/callback" />
          </Stack>
          <AppDialogOverlay dialog={dialog} onClose={closeDialog} />
          <StatusBar style="auto" />
        </QueryClientProvider>
      </trpc.Provider>
    </GestureHandlerRootView>
  );

  const shouldOverrideSafeArea = Platform.OS === "web";

  if (shouldOverrideSafeArea) {
    return (
      <ThemeProvider>
        <SafeAreaProvider initialMetrics={providerInitialMetrics}>
          <SafeAreaFrameContext.Provider value={frame}>
            <SafeAreaInsetsContext.Provider value={insets}>
              {content}
            </SafeAreaInsetsContext.Provider>
          </SafeAreaFrameContext.Provider>
        </SafeAreaProvider>
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider>
      <SafeAreaProvider initialMetrics={providerInitialMetrics}>{content}</SafeAreaProvider>
    </ThemeProvider>
  );
}


export default function RootLayout() {
  const instanceIdRef = useRef<number | null>(null);

  if (instanceIdRef.current === null) {
    rootLayoutInstanceCounter += 1;
    instanceIdRef.current = rootLayoutInstanceCounter;
  }

  const instanceId = instanceIdRef.current;

  // Sin __DEV__: en logcat release, dos "RootLayout montado" sin
  // desmontaje intermedio delatarían dos actividades apiladas
  // ("dos copias", el síntoma previo a singleTask), y un montado sin
  // "Navegador raíz listo" posterior señalaría navegación antes de
  // montar el Stack. El Stack de RootLayoutContent se renderiza
  // desde el primer render, sin puertas condicionales.
  useEffect(() => {
    console.log("[OCR][NAV-DIAG] RootLayout montado", { instanceId });

    return () => {
      console.log("[OCR][NAV-DIAG] RootLayout desmontado", { instanceId });
    };
  }, [instanceId]);

  return (
    <ShareIntentProvider options={{ resetOnBackground: false }}>
      <AppDialogProvider>
        <RootLayoutContent />
      </AppDialogProvider>
    </ShareIntentProvider>
  );
}
