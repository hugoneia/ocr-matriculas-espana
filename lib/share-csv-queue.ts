import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";

const OCR_SHARED_CSV_QUEUE_KEY = "ocr_shared_csv_queue";

export type PendingSharedCsv = {
  uri: string;
  name: string;
  createdAt: number;
};

function makeTemporaryUri(): string {
  const cacheDirectory = FileSystem.cacheDirectory;

  if (!cacheDirectory) {
    throw new Error("No está disponible el almacenamiento temporal de la aplicación.");
  }

  return `${cacheDirectory}ocr-shared-${Date.now()}.csv`;
}

/**
 * Copia el contenido recibido por Android a una URI local antes de limpiar
 * el Intent. Así la importación ya no depende de que siga viva la URI
 * content:// ni del estado de navegación de Expo Router.
 *
 * Adaptado de lib/parking-ok-share-queue.ts de license-plate-detector.
 */
export async function enqueueSharedCsv(file: {
  uri: string;
  name?: string | null;
}): Promise<PendingSharedCsv> {
  if (!file.uri) {
    throw new Error("El Intent compartido no contiene una URI válida.");
  }

  const previous = await loadPendingSharedCsv();
  if (previous) {
    await removeTemporaryFile(previous.uri);
  }

  const localUri = makeTemporaryUri();

  try {
    // copyAsync conserva mejor el acceso concedido por Android al proveedor
    // de documentos que una lectura posterior de la URI content://.
    await FileSystem.copyAsync({ from: file.uri, to: localUri });
  } catch (copyError) {
    console.warn(
      "[OCR][CSV-DIAG] No se pudo copiar directamente el URI compartido; se intenta leerlo:",
      copyError
    );
    const csvText = await FileSystem.readAsStringAsync(file.uri);
    await FileSystem.writeAsStringAsync(localUri, csvText);
  }

  const pending: PendingSharedCsv = {
    uri: localUri,
    name: file.name?.trim() || "compartido.csv",
    createdAt: Date.now(),
  };

  await AsyncStorage.setItem(
    OCR_SHARED_CSV_QUEUE_KEY,
    JSON.stringify(pending)
  );

  return pending;
}

export async function loadPendingSharedCsv(): Promise<PendingSharedCsv | null> {
  const stored = await AsyncStorage.getItem(OCR_SHARED_CSV_QUEUE_KEY);

  if (!stored) {
    return null;
  }

  try {
    const pending = JSON.parse(stored) as PendingSharedCsv;

    if (!pending?.uri || !pending?.name) {
      await AsyncStorage.removeItem(OCR_SHARED_CSV_QUEUE_KEY);
      return null;
    }

    const fileInfo = await FileSystem.getInfoAsync(pending.uri);
    if (!fileInfo.exists) {
      await AsyncStorage.removeItem(OCR_SHARED_CSV_QUEUE_KEY);
      return null;
    }

    return pending;
  } catch (error) {
    console.error("[OCR][CSV-DIAG] Error leyendo la cola temporal de CSV compartido:", error);
    await AsyncStorage.removeItem(OCR_SHARED_CSV_QUEUE_KEY);
    return null;
  }
}

export async function clearPendingSharedCsv(): Promise<void> {
  const pending = await loadPendingSharedCsv();
  await AsyncStorage.removeItem(OCR_SHARED_CSV_QUEUE_KEY);

  if (pending) {
    await removeTemporaryFile(pending.uri);
  }
}

async function removeTemporaryFile(uri: string): Promise<void> {
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch (error) {
    console.warn("[OCR][CSV-DIAG] No se pudo eliminar el CSV temporal compartido:", error);
  }
}
