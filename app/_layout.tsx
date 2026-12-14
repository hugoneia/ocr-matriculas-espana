import "@/global.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Stack, useNavigationContainerRef, usePathname } from "expo-router";
import { BackHandler, DeviceEventEmitter, Text, View } from "react-native";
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
  claimSharedCsv,
  finishClaimedSharedCsv,
  offerSharedCsv,
  recoverPendingSharedCsv,
  resolveSharedCsv,
  sharedCsvFileExists,
  type PendingSharedCsv,
} from "@/lib/share-csv-queue";
import {
  AppDialogProvider,
  useAppDialog,
  type AppDialogConfig,
} from "@/hooks/use-app-dialog";
import { AppDialogOverlay } from "@/components/app-dialog-overlay";
import {
  DEFAULT_SCANNER_SETTINGS,
  loadScannerSettings,
} from "@/lib/scanner-settings";

const DEFAULT_WEB_INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const DEFAULT_WEB_FRAME: Rect = { x: 0, y: 0, width: 0, height: 0 };

export const unstable_settings = {
  anchor: "(tabs)",
};

let rootLayoutInstanceCounter = 0;

function RootLayoutContent({ instanceId }: { instanceId: number }) {
  const pathname = usePathname();
  const rootNavigationRef = useNavigationContainerRef();
  const pathnameForReadyLogRef = useRef(pathname);
  pathnameForReadyLogRef.current = pathname;

  // Log discriminante para logcat release: confirma que el navegador
  // raíz quedó listo (isReady() en vivo sobre el ref del contenedor,
  // la misma señal que usa assertIsReady de expo-router) y con qué
  // ruta. useRootNavigationState() no sirve aquí: es una foto sin
  // suscripción y puede no reflejar el momento en que la raíz queda
  // lista. Si el crash "Attempted to navigate before mounting the
  // Root Layout" volviera, la ausencia de esta línea tras
  // "RootLayout montado" señalaría navegación antes de montar el
  // Stack, y los logs de lib/safe-navigation.ts dirían su origen.
  useEffect(() => {
    let logged = false;
    const logIfReady = () => {
      if (logged || !rootNavigationRef.isReady()) return;
      logged = true;
      console.log("[OCR][NAV-DIAG] Navegador raíz listo", {
        instanceId,
        pathname: pathnameForReadyLogRef.current,
        routes:
          rootNavigationRef
            .getRootState()
            ?.routes?.map((route) => route.name) ?? null,
      });
    };
    logIfReady();
    if (logged) return;
    const unsubscribe = rootNavigationRef.addListener("state", logIfReady);
    return unsubscribe;
  }, [instanceId, rootNavigationRef]);

  const { isReady, hasShareIntent, shareIntent, error: shareIntentError, resetShareIntent } = useShareIntentContext();
  const { dialog, closeDialog } = useAppDialog();
  // CSV compartido: un hueco (lib/share-csv-queue.ts) y un diálogo
  // derivado de este estado. Sin claves anti-duplicado en la UI ni
  // showDialog imperativo para importar: si el hueco está vacío no
  // hay diálogo, y mostrarlo dos veces es imposible por construcción.
  // La deduplicación (pendiente/importando/busy) vive en la cola,
  // por huella de contenido sin nombre. Sin memoria de resueltos:
  // reexportar el mismo CSV vuelve a ofrecer diálogo, y toda
  // supresión que quede se explica con toast, nunca en silencio.
  const [pendingCsv, setPendingCsv] = useState<PendingSharedCsv | null>(null);
  // Datos del diálogo de confirmación para el pendiente actual; el
  // diálogo solo se deriva cuando corresponden al mismo id.
  const [sharePrompt, setSharePrompt] = useState<{
    id: string;
    hasExistingPlates: boolean;
  } | null>(null);
  // Resultado de la importación (+0 nuevas / éxito / error), también
  // derivado de estado con el id del CSV: un segundo resultado para
  // el mismo id sustituye, nunca se encola detrás.
  const [shareResult, setShareResult] = useState<{
    id: string;
    title: string;
    message: string;
    type: "success" | "warning" | "error";
  } | null>(null);
  const shareBusyRef = useRef(false);
  // Toast explicativo cuando un CSV compartido no ofrece diálogo
  // (duplicado pendiente/importando, hueco ocupado, ilegible): el
  // usuario debe saber qué ocurre y que no parezca que no funciona.
  // Mismo estilo que el toast estándar de Cámara (naranja warning
  // #FF9500, nunca rojo: el rojo es solo para matrículas con
  // registro) y misma duración configurada del toast estándar.
  const [shareToast, setShareToast] = useState<{
    id: number;
    message: string;
  } | null>(null);
  const shareToastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const showShareToast = useCallback((message: string) => {
    if (shareToastTimeoutRef.current) {
      clearTimeout(shareToastTimeoutRef.current);
    }
    const toastId = Date.now();
    setShareToast({ id: toastId, message });
    void loadScannerSettings()
      .catch(() => DEFAULT_SCANNER_SETTINGS)
      .then((settings) => {
        const duration = Math.round(
          settings.standardToastDurationSeconds * 1_000
        );
        shareToastTimeoutRef.current = setTimeout(() => {
          setShareToast((current) =>
            current?.id === toastId ? null : current
          );
        }, duration);
      });
  }, []);
  const shareResultRef = useRef(shareResult);
  shareResultRef.current = shareResult;
  // Retorno en un atras tras importar por share (espejo de LPD):
  // con singleTask, OCR vive en su propia tarea y atras recorria
  // la pila JS interna sin llegar a la app anterior. Al resolverse
  // el CSV se arma con la ruta actual (pathnameRef, no un cierre
  // obsoleto); atras en otra ruta navega dentro de la app sin
  // desarmar, y al volver a la ruta armada el siguiente atras mueve
  // la tarea al fondo y revela la app anterior conservando la
  // tarea en Recientes y su estado, tambien en frio. El nativo
  // nunca hace finish(): siempre moveTaskToBack(true).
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
        if (dialogRef.current || pendingCsvRef.current || shareResultRef.current || shareBusyRef.current) return false;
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
          console.log(
            `[OCR][NAV-DIAG] moveTaskToBack resultado=${moved}`
          );
          shareReturnArmedRef.current = null;
          // Consumir siempre este atras: si la tarea ya se movio
          // pero el nativo devolviera otro valor, devolver false
          // haria que React Native invocara el atras por defecto
          // y pudiera terminar la actividad en vez de dejarla en
          // Recientes. Si no se movio, el siguiente atras ya es
          // el natural, sin retorno armado.
          return true;
        } catch (error) {
          console.error("[OCR][NAV-DIAG] moveTaskToBack fallo", error);
          shareReturnArmedRef.current = null;
          return true;
        }
      }
    );
    return () => subscription.remove();
  }, []);

  // Única vía de entrada: el intent se ofrece a la cola, que copia
  // el CSV a caché propia y decide (offered / duplicate-pending /
  // duplicate-importing / busy / missing). Este efecto no espera a
  // navegación ni a ningún otro estado, y no muestra diálogos: el
  // diálogo se deriva de pendingCsv más abajo. Si no se ofrece
  // diálogo, un toast explica por qué; nunca silencio.
  useEffect(() => {
    if (!hasShareIntent || !isReady) return;

    const sharedFile = shareIntent.files?.find((file) =>
      file.fileName?.toLowerCase().endsWith(".csv") ||
      file.mimeType?.toLowerCase().includes("csv")
    );

    // Limpiar el intent ya, antes de cualquier await, para cerrar la
    // ventana en la que un refresh de AppState lo re-emitía. El
    // plugin además consume el intent nativo tras emitirlo.
    resetShareIntent();

    if (!sharedFile?.path) {
      console.log(
        `[OCR][SHARE] id=- inst=${instanceId} src=intent decision=no-csv`
      );
      showShareToast("El archivo compartido no es un CSV");
      return;
    }

    void (async () => {
      try {
        const result = await offerSharedCsv(
          { uri: sharedFile.path, name: sharedFile.fileName },
          { src: "intent", inst: instanceId }
        );
        if (
          (result.decision === "offered" ||
            result.decision === "duplicate-pending") &&
          result.pending
        ) {
          const offered = result.pending;
          // Mismo id ya en pantalla: se conserva el estado actual
          // para no re-derivar el diálogo ni recargar el prompt.
          setPendingCsv((current) =>
            current?.id === offered.id ? current : offered
          );
        }
        // Toda supresión se explica con toast, nunca silencio, y
        // sin tocar el pendiente que ya hubiera en pantalla ni
        // rearmar el retorno.
        if (result.decision === "duplicate-pending") {
          showShareToast("Este CSV ya está pendiente de importar");
        } else if (result.decision === "duplicate-importing") {
          showShareToast("Este CSV ya se está importando");
        } else if (result.decision === "busy") {
          showShareToast("Ya hay otro CSV pendiente de importar");
        } else if (result.decision === "missing") {
          showShareToast("No se pudo leer el CSV compartido");
        }
      } catch (error) {
        console.error(
          `[OCR][SHARE] id=- inst=${instanceId} src=intent decision=error`,
          error
        );
        showShareToast("No se pudo procesar el CSV compartido");
      }
    })();
  }, [
    isReady,
    hasShareIntent,
    shareIntent.files,
    shareIntentError,
    resetShareIntent,
    instanceId,
    showShareToast,
  ]);

  // Recuperación solo al montar: si la app se cerró tras encolar el
  // CSV, el diálogo aparece al volver. En foreground no se recupera
  // ni se re-presenta nada.
  useEffect(() => {
    void recoverPendingSharedCsv({ src: "mount", inst: instanceId })
      .then((result) => {
        if (result.pending) {
          const recovered = result.pending;
          setPendingCsv((current) => current ?? recovered);
        }
      })
      .catch((error) => {
        console.error(
          `[OCR][SHARE] id=- inst=${instanceId} src=mount decision=error`,
          error
        );
      });
    // Solo al montar, a propósito.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Datos del prompt para el pendiente actual (¿reemplazar o
  // importar?). Si la comprobación falla, se resuelve el hueco y el
  // error se muestra como resultado derivado, una sola vez.
  useEffect(() => {
    if (!pendingCsv || !isReady) return;
    if (sharePrompt?.id === pendingCsv.id) return;
    const target = pendingCsv;
    let cancelled = false;
    void (async () => {
      try {
        const currentPlates = await getImportedPlates();
        if (cancelled) return;
        setSharePrompt({
          id: target.id,
          hasExistingPlates: Object.keys(currentPlates).length > 0,
        });
      } catch (error) {
        if (cancelled) return;
        console.error(
          `[OCR][SHARE] id=${target.id.split("-").pop()} inst=${instanceId} src=dialog decision=prompt-error`,
          error
        );
        setPendingCsv((current) =>
          current?.id === target.id ? null : current
        );
        setShareResult({
          id: target.id,
          title: "Error",
          message: "No se pudo comprobar la lista de matrículas.",
          type: "error",
        });
        await resolveSharedCsv(target, { src: "dialog", inst: instanceId });
        resetShareIntent();
        armShareReturn();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pendingCsv, isReady, sharePrompt, instanceId, resetShareIntent]);

  const handleCancelSharedCsv = (target: PendingSharedCsv) => {
    // Limpiar el espejo ya: el diálogo derivado desaparece al
    // instante y un doble toque no puede resolver dos veces (la
    // segunda resolución es not-found en la cola).
    setPendingCsv((current) => (current?.id === target.id ? null : current));
    setSharePrompt((current) => (current?.id === target.id ? null : current));
    void (async () => {
      await resolveSharedCsv(target, { src: "dialog", inst: instanceId });
      resetShareIntent();
      armShareReturn();
    })();
  };

  const handleImportSharedCsv = async (target: PendingSharedCsv) => {
    setPendingCsv((current) => (current?.id === target.id ? null : current));
    setSharePrompt((current) => (current?.id === target.id ? null : current));
    shareBusyRef.current = true;
    try {
      // Reclamar vacía el hueco y marca la importación en curso:
      // mostrar e importar son idempotentes aunque el intent se
      // re-emita o el layout se remonte durante el proceso.
      const claim = await claimSharedCsv(target, {
        src: "dialog",
        inst: instanceId,
      });
      if (claim.status !== "claimed") {
        // missing: el fichero ya no está; toast explicativo, sin
        // diálogo de error. busy/not-found: otra importación manda
        // o un doble toque; el resultado de la primera ya avisa.
        if (claim.status === "missing") {
          showShareToast("No se pudo leer el CSV compartido");
          resetShareIntent();
          armShareReturn();
        }
        return;
      }
      try {
        const result = await importPlatesCSV({
          uri: claim.pending.uri,
          name: claim.pending.name,
        });
        if (result) {
          DeviceEventEmitter.emit("imported-plates-updated");
          setShareResult(
            result.newCount === 0
              ? {
                  id: target.id,
                  title: "Aviso",
                  message: "No se han importado matrículas nuevas.",
                  type: "warning",
                }
              : {
                  id: target.id,
                  title: "Éxito",
                  message: `Se importaron ${Object.keys(result.newImportedPlates).length} matrículas correctamente (+${result.newCount} nuevas).`,
                  type: "success",
                }
          );
        }
      } catch (error) {
        // Fichero borrado entre el claim y la importación: toast.
        if (await sharedCsvFileExists(claim.pending.uri)) {
          console.error(
            `[OCR][SHARE] id=${target.id.split("-").pop()} inst=${instanceId} src=dialog decision=import-error`,
            error
          );
          setShareResult({
            id: target.id,
            title: "Error",
            message: "No se pudo importar el archivo CSV.",
            type: "error",
          });
        } else {
          console.log(
            `[OCR][SHARE] id=${target.id.split("-").pop()} inst=${instanceId} src=dialog decision=missing`
          );
          showShareToast("No se pudo leer el CSV compartido");
        }
      } finally {
        await finishClaimedSharedCsv(claim.pending, {
          src: "dialog",
          inst: instanceId,
        });
        resetShareIntent();
        armShareReturn();
      }
    } finally {
      shareBusyRef.current = false;
    }
  };

  // Diálogo de importación derivado del estado: existe si y solo si
  // hay un resultado sin cerrar o un pendiente con prompt listo. Un
  // diálogo genérico visible tiene prioridad y el de CSV espera
  // derivado, sin encolarse; al cerrarse el genérico, este aparece.
  const shareDialog: AppDialogConfig | null = shareResult
    ? {
        id: `shared-csv-result:${shareResult.id}`,
        title: shareResult.title,
        message: shareResult.message,
        type: shareResult.type,
        buttons: [
          { text: "Aceptar", onPress: () => setShareResult(null) },
        ],
        cancelable: false,
      }
    : pendingCsv && isReady && sharePrompt?.id === pendingCsv.id
      ? {
          id: `shared-csv:${pendingCsv.id}`,
          title: "CSV recibido",
          message: sharePrompt.hasExistingPlates
            ? "El archivo contiene una lista de matrículas. Si continúas, sustituirá la lista de cotejo actual. ¿Deseas reemplazarla?"
            : "Se ha recibido una lista de matrículas. ¿Deseas importarla?",
          type: "confirm",
          buttons: [
            {
              text: "Cancelar",
              style: "cancel",
              onPress: () => handleCancelSharedCsv(pendingCsv),
            },
            {
              text: sharePrompt.hasExistingPlates ? "Reemplazar" : "Importar",
              onPress: () => handleImportSharedCsv(pendingCsv),
            },
          ],
          cancelable: false,
        }
      : null;

  // Puertas del diálogo visibles en logcat release (sin __DEV__):
  // cada cambio de las señales que derivan el diálogo deja una
  // línea, así un bugreport distingue "intent no llegó" de
  // "llegó pero isReady/prompt/diálogo genérico lo retuvo" y de
  // "diálogo derivado y visible". Solo registra; no altera estado
  // ni el estilo de toasts.
  const shareDialogId = shareDialog?.id ?? null;
  const pendingCsvId = pendingCsv?.id ?? null;
  const sharePromptId = sharePrompt?.id ?? null;
  const shareResultId = shareResult?.id ?? null;
  const genericDialogId = dialog?.id ?? null;
  useEffect(() => {
    console.log(
      `[OCR][SHARE][GATE] inst=${instanceId} isReady=${isReady} hasShareIntent=${hasShareIntent} pending=${pendingCsvId ? pendingCsvId.split("-").pop() : "-"} prompt=${sharePromptId ? sharePromptId.split("-").pop() : "-"} result=${shareResultId ? shareResultId.split("-").pop() : "-"} genericDialog=${genericDialogId ?? "-"} shareDialog=${shareDialogId ?? "-"}`
    );
  }, [
    instanceId,
    isReady,
    hasShareIntent,
    pendingCsvId,
    sharePromptId,
    shareResultId,
    genericDialogId,
    shareDialogId,
  ]);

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
          <AppDialogOverlay
            dialog={dialog ?? shareDialog}
            onClose={
              dialog
                ? closeDialog
                : () => {
                    // El overlay llama onClose antes que al botón: en
                    // el diálogo derivado solo cierra el resultado;
                    // la confirmación la resuelven sus botones.
                    if (shareResult) setShareResult(null);
                  }
            }
          />
          {shareToast && (
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                top: 58,
                alignSelf: "center",
                maxWidth: "86%",
                paddingVertical: 10,
                paddingHorizontal: 20,
                borderRadius: 20,
                zIndex: 100,
                backgroundColor: "#FF9500",
              }}
            >
              <Text
                style={{
                  color: "white",
                  fontSize: 16,
                  fontWeight: "bold",
                  textAlign: "center",
                }}
              >
                {shareToast.message}
              </Text>
            </View>
          )}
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
        <RootLayoutContent instanceId={instanceId} />
      </AppDialogProvider>
    </ShareIntentProvider>
  );
}
