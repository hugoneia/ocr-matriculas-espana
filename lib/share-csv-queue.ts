import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";

/**
 * Entrada única del CSV compartido por intent (simplificación espejo
 * de LPD): un solo hueco persistente y un solo diálogo derivado de
 * ese estado en app/_layout.tsx. Nada de colas de diálogos ni de
 * claves anti-duplicado repartidas por la UI.
 *
 * Un único registro en AsyncStorage guarda el hueco y el último id
 * resuelto:
 *
 *   { pending: PendingSharedCsv | null,
 *     lastResolved: { id: string; at: number } | null }
 *
 * - `pending` es el único CSV esperando confirmación. Si el hueco
 *   está ocupado (o hay una importación en curso: busy), un CSV
 *   distinto no se encola: se descarta y habrá que compartirlo de
 *   nuevo cuando el hueco quede libre.
 * - `lastResolved` (TTL 5 min) hace idempotentes mostrar e importar:
 *   una re-emisión tardía del mismo intent (recreación de actividad,
 *   refresh de AppState, remount) con el mismo contenido se reconoce
 *   como ya resuelta y no reabre el diálogo, aunque cambie el nombre
 *   del archivo o la URI de origen.
 *
 * El id es la huella del contenido, sin nombre: en caliente el mismo
 * ACTION_SEND puede emitirse 2-3 veces y alguna emisión puede traer
 * fileName nulo o distinto; con el nombre en la huella esa copia
 * escapaba a la deduplicación y el diálogo salía dos veces.
 */

export const SHARE_CSV_SLOT_STORAGE_KEY = "ocr_shared_csv_queue";
// Clave antigua de la lista de tombstones: se migra a lastResolved
// del registro único la primera vez que se lee y se borra.
const LEGACY_RESOLVED_STORAGE_KEY = "ocr_shared_csv_resolved_keys";
const LAST_RESOLVED_TTL_MS = 5 * 60_000;

export type PendingSharedCsv = {
  /** Huella del contenido (sin nombre): `<longitud>-<hash8>`. */
  id: string;
  uri: string;
  name: string;
  createdAt: number;
};

type ShareCsvSlotRecord = {
  pending: PendingSharedCsv | null;
  lastResolved: { id: string; at: number } | null;
};

export type ShareCsvLogContext = {
  /** Origen de la llamada: intent | mount | dialog | ... */
  src?: string;
  /** Instancia de RootLayout que llama, para discriminar remounts. */
  inst?: number;
};

export type OfferSharedCsvResult = {
  decision:
    | "offered"
    | "duplicate-pending"
    | "already-resolved"
    | "busy"
    | "missing";
  id: string | null;
  /** Pendiente que debe reflejar la UI; null si no hay que mostrar nada nuevo. */
  pending: PendingSharedCsv | null;
};

export type RecoverSharedCsvResult = {
  decision: "recovered" | "empty" | "missing";
  pending: PendingSharedCsv | null;
};

export type ClaimSharedCsvResult =
  | { status: "claimed"; id: string; pending: PendingSharedCsv }
  | {
      status: "already-resolved" | "busy" | "missing" | "not-found";
      id: string;
      pending: null;
    };

export type ResolveSharedCsvResult = {
  status: "resolved" | "already-resolved" | "not-found";
  id: string;
};

/** Huella no criptográfica del contenido, sin nombre de archivo. */
export function sharedCsvContentId(csvText: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < csvText.length; index += 1) {
    hash ^= csvText.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const hash8 = (hash >>> 0).toString(16).padStart(8, "0");
  return `${csvText.length}-${hash8}`;
}

function hash8Of(id: string | null): string {
  if (!id) return "-";
  const hash = id.split("-").pop() ?? "";
  return hash.slice(0, 8) || "-";
}

function logShare(
  context: ShareCsvLogContext | undefined,
  id: string | null,
  decision: string
): void {
  console.log(
    `[OCR][SHARE] id=${hash8Of(id)} inst=${context?.inst ?? 0} ` +
      `src=${context?.src ?? "queue"} decision=${decision}`
  );
}

/**
 * Normaliza huellas antiguas `nombre|longitud|hash` al id actual
 * `longitud-hash`, para que un pendiente o un tombstone guardados
 * por la versión anterior sigan deduplicando tras actualizar.
 */
function normalizeLegacyContentKey(key: unknown): string | null {
  if (typeof key !== "string" || !key) return null;
  if (/^\d+-[0-9a-f]{8}$/.test(key)) return key;
  const parts = key.split("|");
  if (parts.length >= 3) {
    const length = parts[parts.length - 2];
    const hash = parts[parts.length - 1];
    if (/^\d+$/.test(length) && /^[0-9a-f]+$/.test(hash)) {
      return `${length}-${hash.padStart(8, "0")}`;
    }
  }
  return null;
}

// Todas las operaciones se serializan en la misma cadena: ofrecer,
// recuperar, reclamar y resolver nunca se pisan entre sí (p. ej. la
// recuperación al montar y la oferta del intent en frío, o un
// resolver y una re-emisión concurrente).
let slotChain: Promise<unknown> = Promise.resolve();

function serializeSlotOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = slotChain.then(operation, operation);
  slotChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

// Importación en curso (entre claim y finish): mientras tanto el
// hueco ya está vacío en disco, pero no se acepta un segundo CSV.
let busyShareId: string | null = null;

function makeTemporaryUri(): string {
  const cacheDirectory = FileSystem.cacheDirectory;
  if (!cacheDirectory) {
    throw new Error("No está disponible el almacenamiento temporal.");
  }
  const suffix = Math.random().toString(36).slice(2, 10);
  return `${cacheDirectory}ocr-shared-${Date.now()}-${suffix}.csv`;
}

async function removeTemporaryFile(uri: string): Promise<void> {
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch (error) {
    console.warn("[OCR][SHARE] no se pudo borrar el temporal:", error);
  }
}

export async function sharedCsvFileExists(uri: string): Promise<boolean> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    return info.exists;
  } catch {
    return false;
  }
}

async function contentIdForFile(uri: string): Promise<string | null> {
  try {
    const csvText = await FileSystem.readAsStringAsync(uri);
    return sharedCsvContentId(csvText);
  } catch {
    return null;
  }
}

function freshLastResolved(
  lastResolved: ShareCsvSlotRecord["lastResolved"]
): ShareCsvSlotRecord["lastResolved"] {
  if (!lastResolved) return null;
  return Date.now() - lastResolved.at <= LAST_RESOLVED_TTL_MS
    ? lastResolved
    : null;
}

async function loadSlotRecord(): Promise<ShareCsvSlotRecord> {
  let record: ShareCsvSlotRecord = { pending: null, lastResolved: null };
  let needsMigrationWrite = false;

  try {
    const stored = await AsyncStorage.getItem(SHARE_CSV_SLOT_STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored) as Record<string, unknown>;
      if (parsed && typeof parsed.uri === "string") {
        // Registro antiguo: el pendiente suelto, sin lastResolved.
        const legacy = parsed as {
          uri: string;
          name?: string;
          createdAt?: number;
          contentKey?: string;
        };
        record.pending = {
          id: normalizeLegacyContentKey(legacy.contentKey) ?? "",
          uri: legacy.uri,
          name: legacy.name?.trim() || "compartido.csv",
          createdAt:
            typeof legacy.createdAt === "number"
              ? legacy.createdAt
              : Date.now(),
        };
        needsMigrationWrite = true;
      } else if (parsed && typeof parsed === "object") {
        const pending = parsed.pending as PendingSharedCsv | null;
        if (pending?.uri) {
          record.pending = {
            id: normalizeLegacyContentKey(pending.id) ?? pending.id ?? "",
            uri: pending.uri,
            name: pending.name?.trim() || "compartido.csv",
            createdAt:
              typeof pending.createdAt === "number"
                ? pending.createdAt
                : Date.now(),
          };
        }
        const lastResolved = parsed.lastResolved as {
          id?: string;
          at?: number;
        } | null;
        const normalizedId = normalizeLegacyContentKey(lastResolved?.id);
        if (normalizedId && typeof lastResolved?.at === "number") {
          record.lastResolved = { id: normalizedId, at: lastResolved.at };
        }
      }
    }
  } catch (error) {
    console.warn("[OCR][SHARE] registro ilegible; se parte de vacío:", error);
    record = { pending: null, lastResolved: null };
  }

  // Migración de la lista antigua de tombstones: solo sobrevive el
  // más reciente como lastResolved del registro único.
  try {
    const legacyResolved = await AsyncStorage.getItem(
      LEGACY_RESOLVED_STORAGE_KEY
    );
    if (legacyResolved) {
      needsMigrationWrite = true;
      const parsed = JSON.parse(legacyResolved) as {
        key?: string;
        at?: number;
      }[];
      if (Array.isArray(parsed) && !record.lastResolved) {
        const newest = parsed
          .map((entry) => ({
            id: normalizeLegacyContentKey(entry?.key),
            at: typeof entry?.at === "number" ? entry.at : 0,
          }))
          .filter((entry) => entry.id)
          .sort((a, b) => b.at - a.at)[0];
        if (newest?.id) {
          record.lastResolved = { id: newest.id, at: newest.at };
        }
      }
    }
  } catch {
    // Una lista antigua ilegible no debe bloquear la importación.
  }

  record.lastResolved = freshLastResolved(record.lastResolved);

  // Pendiente antiguo sin huella: se calcula del archivo si sigue ahí.
  if (record.pending && !record.pending.id) {
    const id = await contentIdForFile(record.pending.uri);
    if (id) {
      record.pending = { ...record.pending, id };
      needsMigrationWrite = true;
    }
  }

  if (needsMigrationWrite) {
    await saveSlotRecord(record);
    await AsyncStorage.removeItem(LEGACY_RESOLVED_STORAGE_KEY).catch(
      () => undefined
    );
  }

  return record;
}

async function saveSlotRecord(record: ShareCsvSlotRecord): Promise<void> {
  await AsyncStorage.setItem(
    SHARE_CSV_SLOT_STORAGE_KEY,
    JSON.stringify(record)
  );
}

/**
 * Única vía de entrada de un CSV compartido. Copia el contenido a
 * caché propia (la importación ya no depende de la URI content://),
 * calcula la huella y decide contra el hueco y lastResolved:
 *
 * - offered: hueco libre, queda pendiente de confirmación.
 * - duplicate-pending: mismo contenido ya pendiente; se conserva el
 *   pendiente original y se descarta la copia.
 * - already-resolved: mismo contenido resuelto hace <5 min;
 *   re-emisión resucitada, sin diálogo.
 * - busy: hueco ocupado por otro CSV o importación en curso; el
 *   nuevo no se encola.
 * - missing: la URI de origen ya no se puede leer; silencio, sin
 *   diálogo de error ni reintento.
 */
export function offerSharedCsv(
  file: { uri: string; name?: string | null },
  context?: ShareCsvLogContext
): Promise<OfferSharedCsvResult> {
  return serializeSlotOperation(async () => {
    if (!file.uri) {
      logShare(context, null, "missing");
      return { decision: "missing", id: null, pending: null };
    }

    const name = file.name?.trim() || "compartido.csv";
    let localUri: string;
    try {
      localUri = makeTemporaryUri();
      try {
        await FileSystem.copyAsync({ from: file.uri, to: localUri });
      } catch {
        const csvText = await FileSystem.readAsStringAsync(file.uri);
        await FileSystem.writeAsStringAsync(localUri, csvText);
      }
    } catch {
      // Fichero ausente o sin permiso: silencio. Antes esto abría un
      // diálogo de error y limpiaba la clave anti-duplicado, así que
      // la siguiente re-emisión lo reintentaba y volvía a fallar.
      logShare(context, null, "missing");
      return { decision: "missing", id: null, pending: null };
    }

    const id = await contentIdForFile(localUri);
    if (!id) {
      await removeTemporaryFile(localUri);
      logShare(context, null, "missing");
      return { decision: "missing", id: null, pending: null };
    }

    const record = await loadSlotRecord();

    // Hueco huérfano: el temporal pendiente ya no existe (caché
    // limpiada). No debe bloquear como busy ni como duplicado; se
    // resuelve en silencio y el CSV nuevo puede ocupar el hueco.
    if (
      record.pending &&
      !(await sharedCsvFileExists(record.pending.uri))
    ) {
      if (record.pending.id && record.pending.id !== id) {
        record.lastResolved = { id: record.pending.id, at: Date.now() };
      }
      record.pending = null;
      logShare(context, id, "stale-slot-cleared");
    }

    if (record.pending?.id === id) {
      await removeTemporaryFile(localUri);
      logShare(context, id, "duplicate-pending");
      return { decision: "duplicate-pending", id, pending: record.pending };
    }

    if (record.lastResolved?.id === id) {
      await removeTemporaryFile(localUri);
      logShare(context, id, "already-resolved");
      return { decision: "already-resolved", id, pending: null };
    }

    if (record.pending || busyShareId) {
      await removeTemporaryFile(localUri);
      logShare(context, id, "busy");
      return { decision: "busy", id, pending: null };
    }

    const pending: PendingSharedCsv = {
      id,
      uri: localUri,
      name,
      createdAt: Date.now(),
    };
    await saveSlotRecord({ pending, lastResolved: record.lastResolved });
    logShare(context, id, "offered");
    return { decision: "offered", id, pending };
  });
}

/**
 * Recuperación al montar (solo al montar: en foreground no se
 * re-presenta nada; una re-emisión entra por offerSharedCsv y
 * deduplica contra el hueco/lastResolved). Si el temporal ya no
 * existe, el hueco se resuelve en silencio y no sale diálogo.
 */
export function recoverPendingSharedCsv(
  context?: ShareCsvLogContext
): Promise<RecoverSharedCsvResult> {
  return serializeSlotOperation(async () => {
    const record = await loadSlotRecord();
    if (!record.pending) {
      logShare(context, record.lastResolved?.id ?? null, "empty");
      return { decision: "empty", pending: null };
    }
    if (!(await sharedCsvFileExists(record.pending.uri))) {
      const id = record.pending.id || null;
      await saveSlotRecord({
        pending: null,
        lastResolved: id
          ? { id, at: Date.now() }
          : record.lastResolved,
      });
      logShare(context, id, "missing");
      return { decision: "missing", pending: null };
    }
    logShare(context, record.pending.id, "recovered");
    return { decision: "recovered", pending: record.pending };
  });
}

/**
 * Reclama el pendiente para importarlo: vacía el hueco y registra
 * lastResolved antes de importar, así ninguna re-emisión ni un
 * remount pueden volver a mostrarlo ni importarlo dos veces. El
 * temporal se conserva hasta finishClaimedSharedCsv.
 *
 * Idempotente: reclamar dos veces devuelve busy (importación en
 * curso) o already-resolved (ya terminada); si el fichero ya no
 * existe devuelve missing y la UI calla, sin diálogo de error.
 */
export function claimSharedCsv(
  target: Pick<PendingSharedCsv, "id">,
  context?: ShareCsvLogContext
): Promise<ClaimSharedCsvResult> {
  return serializeSlotOperation(async () => {
    const id = target.id;
    if (busyShareId === id) {
      logShare(context, id, "busy");
      return { status: "busy", id, pending: null };
    }
    const record = await loadSlotRecord();
    if (record.pending?.id !== id) {
      const status =
        record.lastResolved?.id === id ? "already-resolved" : "not-found";
      logShare(context, id, status);
      return { status, id, pending: null };
    }
    const pending = record.pending;
    if (!(await sharedCsvFileExists(pending.uri))) {
      await saveSlotRecord({
        pending: null,
        lastResolved: { id, at: Date.now() },
      });
      logShare(context, id, "missing");
      return { status: "missing", id, pending: null };
    }
    await saveSlotRecord({
      pending: null,
      lastResolved: { id, at: Date.now() },
    });
    busyShareId = id;
    logShare(context, id, "claimed");
    return { status: "claimed", id, pending };
  });
}

/**
 * Cierra una importación reclamada: borra el temporal y libera el
 * busy. Idempotente; lastResolved ya quedó registrado al reclamar.
 */
export function finishClaimedSharedCsv(
  claimed: Pick<PendingSharedCsv, "id" | "uri">,
  context?: ShareCsvLogContext
): Promise<void> {
  return serializeSlotOperation(async () => {
    if (busyShareId === claimed.id) busyShareId = null;
    await removeTemporaryFile(claimed.uri);
    logShare(context, claimed.id, "finished");
  });
}

/**
 * Resuelve el pendiente sin importar (Cancelar). Idempotente:
 * resolver dos veces devuelve already-resolved la segunda, sin
 * tocar un pendiente distinto que ocupe el hueco.
 */
export function resolveSharedCsv(
  target: Pick<PendingSharedCsv, "id" | "uri">,
  context?: ShareCsvLogContext
): Promise<ResolveSharedCsvResult> {
  return serializeSlotOperation(async () => {
    const id = target.id;
    const record = await loadSlotRecord();
    if (record.pending?.id === id) {
      await saveSlotRecord({
        pending: null,
        lastResolved: { id, at: Date.now() },
      });
      await removeTemporaryFile(record.pending.uri);
      logShare(context, id, "resolved");
      return { status: "resolved", id };
    }
    if (record.lastResolved?.id === id || busyShareId === id) {
      await removeTemporaryFile(target.uri);
      logShare(context, id, "already-resolved");
      return { status: "already-resolved", id };
    }
    logShare(context, id, "not-found");
    return { status: "not-found", id };
  });
}
