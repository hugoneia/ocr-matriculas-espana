import { isValidSpanishPlate } from "./license-plate";

/**
 * Enlace desde un registro de OCR al HISTORIAL de LPD.
 *
 * El request es único en cada pulsación para que LPD vuelva a aplicar
 * el filtro aunque se pulse dos veces seguidas la misma matrícula.
 * No contiene datos del registro, solo la matrícula elegida y un
 * identificador opaco de la petición.
 */
export function normalizePlateForLpdHistory(plate: string): string | null {
  const normalized = plate.replace(/\s+/g, "").toUpperCase();
  return isValidSpanishPlate(normalized) ? normalized : null;
}

export function buildLpdHistoryUrl(
  plate: string,
  requestId: string
): string | null {
  const normalizedPlate = normalizePlateForLpdHistory(plate);
  const normalizedRequestId = requestId.trim();
  if (!normalizedPlate || !normalizedRequestId) {
    return null;
  }

  return (
    "licenseplatedetector://history" +
    `?plate=${encodeURIComponent(normalizedPlate)}` +
    `&request=${encodeURIComponent(normalizedRequestId)}`
  );
}

export function hasValidRecordCoordinates(
  latitude: string,
  longitude: string
): boolean {
  if (!latitude.trim() || !longitude.trim()) {
    return false;
  }

  const parsedLatitude = Number(latitude);
  const parsedLongitude = Number(longitude);
  return (
    Number.isFinite(parsedLatitude) &&
    Number.isFinite(parsedLongitude) &&
    parsedLatitude >= -90 &&
    parsedLatitude <= 90 &&
    parsedLongitude >= -180 &&
    parsedLongitude <= 180
  );
}
