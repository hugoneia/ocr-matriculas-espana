/**
 * Historial interno de detecciones (AsyncStorage
 * `all_scanned_plate_detections`).
 *
 * Antes este tipo y su parser estaban copiados verbatim en Cámara
 * (app/(tabs)/index.tsx) y en Registros (app/(tabs)/registros.tsx).
 * Un único punto de verdad: cualquier cambio de forma se hace aquí.
 */

export interface StoredDetection {
  plate: string;
  timestamp?: number;
  manual?: boolean;
}

export function parseStoredDetections(rawValue: string | null): StoredDetection[] {
  if (!rawValue) return [];

  try {
    const parsed = JSON.parse(rawValue);
    if (!Array.isArray(parsed)) return [];

    return parsed.reduce<StoredDetection[]>((entries, entry) => {
      const plate = typeof entry === 'string' ? entry : entry?.plate;
      const timestamp =
        typeof entry === 'object' && typeof entry?.timestamp === 'number'
          ? entry.timestamp
          : undefined;
      const manual = typeof entry === 'object' && entry?.manual === true;

      if (typeof plate === 'string' && plate.trim()) {
        entries.push({
          plate: plate.trim().toUpperCase(),
          timestamp,
          ...(manual ? { manual: true } : {}),
        });
      }

      return entries;
    }, []);
  } catch (error) {
    console.error('Error parsing stored detections:', error);
    return [];
  }
}
