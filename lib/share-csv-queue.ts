import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";

const OCR_SHARED_CSV_QUEUE_KEY = "ocr_shared_csv_queue";
const OCR_SHARED_CSV_RESOLVED_KEY = "ocr_shared_csv_resolved_keys";
// Tombstone anti-resurrección: tras importar/cancelar, una re-emisión
// tardía del mismo intent (recreación de actividad, refresh) no debe
// volver a encolar el mismo CSV ni reabrir el diálogo. La huella
// incluye el nombre: una exportación nueva lleva timestamp en el
// nombre, así que compartir de verdad un CSV nuevo no queda bloqueado.
const RESOLVED_CONTENT_KEY_TTL_MS = 5 * 60_000;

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

export type EnqueueSharedCsvResult = {
  pending: PendingSharedCsv | null;
  // true si el CSV ya se resolvió (importado/cancelado) hace menos
  // del TTL del tombstone: es una re-emisión resucitada y no debe
  // mostrarse diálogo.
  alreadyResolved: boolean;
};

// Mutex: encolados concurrentes (OnNewIntent + refresh casi a la vez)
// leían el mismo "previous" y creaban dos pendientes con URIs
// distintas; el segundo diálogo salía tras resolver el primero.
// enqueue y clear se serializan en la misma cadena para que el
// tombstone registrado al resolver se vea antes de re-encolar.
let queueChain: Promise<unknown> = Promise.resolve();

function serializeQueueOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = queueChain.then(operation, operation);
  queueChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

type ResolvedContentKey = { key: string; at: number };

async function loadResolvedContentKeys(): Promise<ResolvedContentKey[]> {
  try {
    const stored = await AsyncStorage.getItem(OCR_SHARED_CSV_RESOLVED_KEY);
    if (!stored) return [];
    const parsed = JSON.parse(stored) as ResolvedContentKey[];
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed.filter(
      (entry) =>
        entry &&
        typeof entry.key === "string" &&
        typeof entry.at === "number" &&
        now - entry.at <= RESOLVED_CONTENT_KEY_TTL_MS
    );
  } catch {
    return [];
  }
}

async function rememberResolvedContentKey(contentKey: string): Promise<void> {
  try {
    const resolved = await loadResolvedContentKeys();
    const next = [
      ...resolved.filter((entry) => entry.key !== contentKey),
      { key: contentKey, at: Date.now() },
    ];
    await AsyncStorage.setItem(
      OCR_SHARED_CSV_RESOLVED_KEY,
      JSON.stringify(next)
    );
  } catch (error) {
    console.warn(
      "[OCR][CSV-DIAG] No se pudo registrar el tombstone del CSV resuelto:",
      error
    );
  }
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
export function enqueueSharedCsv(file: {
  uri: string;
  name?: string | null;
}): Promise<EnqueueSharedCsvResult> {
  return serializeQueueOperation(() => enqueueSharedCsvInternal(file));
}

async function enqueueSharedCsvInternal(file: {
  uri: string;
  name?: string | null;
}): Promise<EnqueueSharedCsvResult> {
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
  const previous = await loadPendingSharedCsvInternal();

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
      return { pending: previous, alreadyResolved: false };
    }
  }

  // Sin pendiente igual pero resuelto hace poco: re-emisión
  // resucitada del intent ya importado/cancelado. Se descarta la
  // copia y se avisa con alreadyResolved para no mostrar diálogo.
  if (contentKey) {
    const resolved = await loadResolvedContentKeys();
    if (resolved.some((entry) => entry.key === contentKey)) {
      await removeTemporaryFile(localUri);
      console.log(
        "[OCR][CSV-DIAG] Intent resucitado ignorado: el CSV ya se resolvió (tombstone)"
      );
      return { pending: null, alreadyResolved: true };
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

  return { pending, alreadyResolved: false };
}

export function loadPendingSharedCsv(): Promise<PendingSharedCsv | null> {
  return loadPendingSharedCsvInternal();
}

async function loadPendingSharedCsvInternal(): Promise<PendingSharedCsv | null> {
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

export function clearPendingSharedCsv(): Promise<void> {
  // Serializado con enqueue: el tombstone debe quedar registrado
  // antes de que una re-emisión concurrente intente re-encolar.
  return serializeQueueOperation(clearPendingSharedCsvInternal);
}

async function clearPendingSharedCsvInternal(): Promise<void> {
  // Huella desde el JSON crudo: si el temporal ya no existe,
  // loadPendingSharedCsvInternal devuelve null y se perdería el
  // tombstone justo cuando más falta hace.
  let storedContentKey: string | null = null;
  try {
    const stored = await AsyncStorage.getItem(OCR_SHARED_CSV_QUEUE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored) as PendingSharedCsv;
      storedContentKey = parsed?.contentKey ?? null;
    }
  } catch {
    storedContentKey = null;
  }
  const pending = await loadPendingSharedCsvInternal();
  await AsyncStorage.removeItem(OCR_SHARED_CSV_QUEUE_KEY);

  if (pending) {
    // Tombstone antes de borrar el temporal: la huella puede
    // necesitar leerse del archivo si la entrada es antigua y no
    // trae contentKey.
    const contentKey =
      pending.contentKey ??
      storedContentKey ??
      (await contentKeyForFile(pending.name, pending.uri));
    if (contentKey) {
      await rememberResolvedContentKey(contentKey);
    }
    await removeTemporaryFile(pending.uri);
  } else if (storedContentKey) {
    await rememberResolvedContentKey(storedContentKey);
  }
}

async function removeTemporaryFile(uri: string): Promise<void> {
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch (error) {
    console.warn("[OCR][CSV-DIAG] No se pudo eliminar el CSV temporal compartido:", error);
  }
}
