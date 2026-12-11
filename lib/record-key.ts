/**
 * Clave estable de un registro de detección: matrícula + fecha + hora.
 *
 * Antes existían dos copias idénticas con distinto nombre:
 * `getManualRecordKey` en Registros y `getRecordKey` en Mapa. Unificar
 * evita que diverjan: la misma detección tiene la misma clave en el
 * historial, en las marcas de manuales y en las marcas de nuevos del
 * mapa.
 */

export interface DetectionRecordIdentity {
  plate: string;
  date: string;
  time: string;
}

export function getDetectionRecordKey(
  record: DetectionRecordIdentity,
): string {
  return [
    record.plate.trim().toUpperCase(),
    record.date.trim(),
    record.time.trim(),
  ].join('|');
}
