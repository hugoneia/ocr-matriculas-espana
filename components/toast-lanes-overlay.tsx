import React, { useState, useSyncExternalStore } from "react";
import {
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";

import {
  computeToastTops,
  toastLanesStore,
  type AnchoredToast,
  type SecondaryToastType,
} from "@/lib/toast-lanes";

// Overlay único de toasts (Cámara + CSV compartido). Estilo intacto:
// mismos colores, radio, padding, ancho y textos que antes; solo
// cambian carriles, posiciones dinámicas y colas (lib/toast-lanes.ts).

function secondaryBackgroundColor(type: SecondaryToastType): string {
  switch (type) {
    case "csv":
      return "#FF9500";
    case "error":
      return "#000000";
    default:
      return "#808080";
  }
}

function RegistryToastContent({ toast }: { toast: AnchoredToast }) {
  const registry = toast.registry;
  if (!registry || (registry.detections === undefined && !registry.isHome)) {
    return <Text style={styles.toastText}>{toast.message}</Text>;
  }
  return (
    <View style={styles.registryToastRow}>
      <Text style={styles.toastText}>
        {registry.detections !== undefined
          ? toast.message.replace(
              ` - ${registry.detections} det.`,
              " - ",
            )
          : toast.message}
        {registry.detections !== undefined && (
          <Text style={styles.registryToastCount}>
            {registry.detections} det.
          </Text>
        )}
      </Text>
      {registry.isHome && (
        <MaterialIcons name="home" size={20} color="#22C55E" />
      )}
    </View>
  );
}

export function ToastLanesOverlay() {
  const state = useSyncExternalStore(
    toastLanesStore.subscribe,
    toastLanesStore.getState,
    toastLanesStore.getState,
  );
  const [registryHeight, setRegistryHeight] = useState<{
    id: string;
    height: number;
  } | null>(null);
  const [customHeight, setCustomHeight] = useState<{
    id: string;
    height: number;
  } | null>(null);

  const tops = computeToastTops(state, {
    registry:
      registryHeight && registryHeight.id === state.registryActive?.id
        ? registryHeight.height
        : undefined,
    custom:
      customHeight && customHeight.id === state.customActive?.id
        ? customHeight.height
        : undefined,
  });

  const measure =
    (
      id: string,
      set: (value: { id: string; height: number }) => void,
    ) =>
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      set({ id, height });
    };

  return (
    <>
      {state.registryActive && (
        <View
          style={[
            styles.toast,
            { top: tops.registryTop, zIndex: 101, backgroundColor: "#FF9500" },
          ]}
          pointerEvents="none"
          onLayout={measure(state.registryActive.id, setRegistryHeight)}
        >
          <RegistryToastContent toast={state.registryActive} />
        </View>
      )}
      {state.customActive && (
        <View
          style={[
            styles.toast,
            { top: tops.customTop, zIndex: 102, backgroundColor: "#FF3B30" },
          ]}
          pointerEvents="none"
          onLayout={measure(state.customActive.id, setCustomHeight)}
        >
          <Text style={styles.toastText}>{state.customActive.message}</Text>
        </View>
      )}
      {state.secondary && (
        <View
          style={[
            styles.toast,
            {
              top: tops.secondaryTop,
              zIndex: 100,
              backgroundColor: secondaryBackgroundColor(state.secondary.type),
            },
          ]}
          pointerEvents="none"
        >
          <Text style={styles.toastText}>{state.secondary.message}</Text>
        </View>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  toast: {
    position: "absolute",
    alignSelf: "center",
    maxWidth: "86%",
    paddingVertical: 10,
    paddingHorizontal: 20,
    borderRadius: 20,
  },
  toastText: {
    color: "white",
    fontSize: 16,
    fontWeight: "bold",
    textAlign: "center",
  },
  registryToastRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  registryToastCount: { color: "#000000" },
});
