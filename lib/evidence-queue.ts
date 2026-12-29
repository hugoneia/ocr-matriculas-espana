// Cola persistente de evidencias de detección (solo detecciones CON
// registro y con el interruptor "Guardar capturas" activo).
//
// Antes la cola vivía solo en un useRef de la pantalla de Cámara: salir
// de la pestaña, pasar a segundo plano o cerrar la app perdía las
// evidencias pendientes, y el drenaje en serie (~1 img/s) no seguía el
// ritmo del modo vídeo (una detección cada 0,5 s), así que de 25
// registros solo llegaban ~10 imágenes a la galería.
//
// Ahora cada evidencia es una entrada serializable: la foto se mueve de
// forma síncrona (renombrado, sin copiar bytes) a un directorio de
// documentos y los metadatos se persisten en AsyncStorage. Un trabajador
// independiente de la captura/detección drena la cola en serie; la foto
// solo se borra tras confirmar el alta en la galería. Este módulo es
// lógica pura (sin react-native/expo) para poder testearla con vitest;
// la pantalla de Cámara aporta el almacenamiento y el renderizado.

export interface EvidenceQueueEntry {
  /** Id único: milisegundos + contador, sin colisión en el mismo segundo. */
  id: string;
  /** Nombre del archivo de la foto dentro del directorio de evidencias. */
  photoFileName: string;
  photoWidth: number;
  photoHeight: number;
  standardMessage: string;
  /** Conteo importado de LPD para pintar el toast de registro igual
   * que en pantalla. Ausente en evidencias encoladas antes. */
  standardDetections?: number;
  /** Domicilio HOME: icono casa verde junto al conteo. */
  standardIsHome?: boolean;
  customMessage: string | null;
  plate: string;
  date: string;
  time: string;
  /** Nombre final único en la galería (milisegundos + contador). */
  fileName: string;
  coordinates: string | null;
  /** Intentos fallidos de guardado en galería. */
  attempts: number;
  /** Epoch ms a partir del cual se puede reintentar. */
  nextRetryAt: number;
  createdAt: number;
}

export const EVIDENCE_QUEUE_STORAGE_KEY = 'pending_detection_evidence_queue_v1';
export const EVIDENCE_DIRECTORY_NAME = 'evidence-queue';

// Reintentos: espera creciente con tope. Tras MAX_ATTEMPTS fallos la
// entrada se retira SOLO con aviso al usuario (toast + log), nunca en
// silencio; hasta entonces permanece persistida y se reanuda al enfocar
// Cámara o al arrancar la app.
export const EVIDENCE_MAX_ATTEMPTS = 8;
const EVIDENCE_RETRY_BASE_MS = 2_000;
const EVIDENCE_RETRY_MAX_MS = 60_000;

export function evidenceRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(EVIDENCE_RETRY_MAX_MS, EVIDENCE_RETRY_BASE_MS * 2 ** exponent);
}

function pad(value: number, length: number): string {
  return String(value).padStart(length, '0');
}

/**
 * Nombre final de la evidencia en la galería. Antes tenía resolución de
 * 1 segundo: la misma matrícula detectada dos veces en el mismo segundo
 * colisionaba y la copia con overwrite:false rechazaba sin guardar.
 * Ahora incluye milisegundos y un contador monótono de sesión.
 */
export function buildEvidenceFileName(plate: string, now: Date, counter: number): string {
  const timestamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1, 2)}${pad(now.getDate(), 2)}` +
    `${pad(now.getHours(), 2)}${pad(now.getMinutes(), 2)}${pad(now.getSeconds(), 2)}` +
    pad(now.getMilliseconds(), 3);
  return `OCRMatriculas-${plate}-${timestamp}-${pad(counter % 100_000, 5)}.jpg`;
}

export function buildEvidenceId(nowMs: number, counter: number): string {
  return `${nowMs}-${pad(counter % 100_000, 5)}`;
}

function isValidEntry(value: unknown): value is EvidenceQueueEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === 'string' &&
    typeof entry.photoFileName === 'string' &&
    typeof entry.standardMessage === 'string' &&
    (typeof entry.customMessage === 'string' || entry.customMessage === null) &&
    typeof entry.plate === 'string' &&
    typeof entry.date === 'string' &&
    typeof entry.time === 'string' &&
    typeof entry.fileName === 'string' &&
    (typeof entry.coordinates === 'string' || entry.coordinates === null)
  );
}

/** Lee la cola persistida; cualquier contenido corrupto devuelve []. */
export function parseEvidenceQueue(raw: string | null): EvidenceQueueEntry[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidEntry).map((entry) => ({
      ...entry,
      standardDetections:
        typeof entry.standardDetections === "number" &&
        Number.isInteger(entry.standardDetections) &&
        entry.standardDetections > 0
          ? entry.standardDetections
          : undefined,
      standardIsHome:
        typeof entry.standardIsHome === "boolean"
          ? entry.standardIsHome
          : undefined,
      photoWidth: typeof entry.photoWidth === 'number' ? entry.photoWidth : 0,
      photoHeight: typeof entry.photoHeight === 'number' ? entry.photoHeight : 0,
      attempts: typeof entry.attempts === 'number' ? entry.attempts : 0,
      nextRetryAt: typeof entry.nextRetryAt === 'number' ? entry.nextRetryAt : 0,
      createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : 0,
    }));
  } catch {
    return [];
  }
}

export function serializeEvidenceQueue(entries: EvidenceQueueEntry[]): string {
  return JSON.stringify(entries);
}

/** Añade al final (FIFO); un id ya presente no se duplica. */
export function enqueueEvidence(
  entries: EvidenceQueueEntry[],
  entry: EvidenceQueueEntry,
): EvidenceQueueEntry[] {
  if (entries.some((existing) => existing.id === entry.id)) return entries;
  return [...entries, entry];
}

/**
 * Primera entrada lista para guardar: la más antigua cuyo reintento ya
 * venció. Una entrada en espera de reintento no bloquea a las demás.
 */
export function nextDueEvidence(
  entries: EvidenceQueueEntry[],
  nowMs: number,
): EvidenceQueueEntry | null {
  return entries.find((entry) => entry.nextRetryAt <= nowMs) ?? null;
}

/** Epoch ms del próximo reintento pendiente, o null si no hay espera. */
export function nextEvidenceRetryAt(
  entries: EvidenceQueueEntry[],
  nowMs: number,
): number | null {
  const future = entries
    .map((entry) => entry.nextRetryAt)
    .filter((retryAt) => retryAt > nowMs);
  return future.length === 0 ? null : Math.min(...future);
}

export function removeEvidence(
  entries: EvidenceQueueEntry[],
  id: string,
): EvidenceQueueEntry[] {
  return entries.filter((entry) => entry.id !== id);
}

export interface EvidenceFailureResult {
  entries: EvidenceQueueEntry[];
  attempts: number;
  retryDelayMs: number;
  /** true si se agotaron los intentos: retirar solo con aviso. */
  exhausted: boolean;
}

/** Registra un fallo: suma un intento y programa el reintento. */
export function markEvidenceFailed(
  entries: EvidenceQueueEntry[],
  id: string,
  nowMs: number,
): EvidenceFailureResult {
  let attempts = 0;
  const updated = entries.map((entry) => {
    if (entry.id !== id) return entry;
    attempts = entry.attempts + 1;
    return {
      ...entry,
      attempts,
      nextRetryAt: nowMs + evidenceRetryDelayMs(attempts),
    };
  });
  return {
    entries: updated,
    attempts,
    retryDelayMs: evidenceRetryDelayMs(Math.max(1, attempts)),
    exhausted: attempts >= EVIDENCE_MAX_ATTEMPTS,
  };
}
