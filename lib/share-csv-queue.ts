import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";

const OCR_SHARED_CSV_QUEUE_KEY = "ocr_shared_csv_queue";

export type PendingSharedCsv = {
  uri: string;
  name: string;
  createdAt: number;
  // Huella del contenido: en caliente el mismo ACTION_SEND puede
  // emitirse 2-3 veces (OnNewIntent + refresh de AppState de
  // expo-share-intent). Sin esto, cada emisión borraba el pendiente
  // anterior, creaba otro temporal y el diálogo reaparecía
  // duplicado tras importar. Entradas antiguas no lo traen.
  contentKey?: string;
};

function makeTemporaryUri(): string {
  const cacheDirectory = FileSystem.cacheDirectory;

  if (!cacheDirectory) {
    throw new Error("No está disponible el almacenamiento temporal de la aplicación.");
  }

  const suffix = Math.random().toString(36).slice(2, 10);
  return `${cacheDirectory}ocr-shared-${Date.now()}-${suffix}.csv`;
}

/** Huella no criptográfica para deduplicar emisiones del mismo CSV. */
export function sharedCsvContentKey(name: string, csvText: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < csvText.length; index += 1) {
    hash ^= csvText.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${name}|${csvText.length}|${(hash >>> 0).toString(16)}`;
}

async function contentKeyForFile(
  name: string,
  uri: string
): Promise<string | null> {
  try {
    const csvText = await FileSystem.readAsStringAsync(uri);
    return sharedCsvContentKey(name, csvText);
  } catch {
    return null;
  }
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

  const name = file.name?.trim() || "compartido.csv";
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

  const contentKey = await contentKeyForFile(name, localUri);
  const previous = await loadPendingSharedCsv();

  // Mismo CSV ya pendiente (re-emisión en caliente): se conserva el
  // pendiente original y se descarta la copia recién hecha, en vez
  // de borrar el original y mostrar el diálogo otra vez.
  if (previous && contentKey) {
    const previousKey =
      previous.contentKey ??
      (await contentKeyForFile(previous.name, previous.uri));
    if (previousKey === contentKey) {
      await removeTemporaryFile(localUri);
      console.log(
        "[OCR][CSV-DIAG] Intent duplicado ignorado: el mismo CSV ya estaba en cola"
      );
      return previous;
    }
  }

  if (previous) {
    await removeTemporaryFile(previous.uri);
  }

  const pending: PendingSharedCsv = {
    uri: localUri,
    name,
    createdAt: Date.now(),
    ...(contentKey ? { contentKey } : {}),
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
