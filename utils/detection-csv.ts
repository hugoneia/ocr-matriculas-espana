export interface ParsedDetectionCsvRow {
  rawPlate: string;
  rawDate: string;
  rawTime: string;
  rawCoordinates: string;
  rawPlace: string;
  rawHome: string;
}

/**
 * Analiza filas CSV de cinco columnas y exportaciones con IS_HOME como
 * sexta columna. Si no existe la sexta columna, rawHome toma el valor NO.
 */
export function parseDetectionCsvRow(
  line: string,
): ParsedDetectionCsvRow | null {
  const match = line.match(
    /^([^,]*),([^,]*),([^,]*),"([^"]*)"(?:,([^,]*))?(?:,([^,]*))?$/,
  );

  if (!match) return null;

  const [
    ,
    rawPlate = '',
    rawDate = '',
    rawTime = '',
    rawCoordinates = '',
    rawPlace = 'OK',
    rawHome = 'NO',
  ] = match;

  return {
    rawPlate,
    rawDate,
    rawTime,
    rawCoordinates,
    rawPlace,
    rawHome,
  };
}

export interface DetectionCsvRow {
  plate: string;
  date: string;
  time: string;
  coordinates: string;
  place: string;
  /** Sexta columna IS_HOME (`SI`/`NO`). Si se omite, no se escribe. */
  home?: string;
}

/**
 * Serializa una fila de detección con el mismo formato que acepta
 * `parseDetectionCsvRow`, de modo que `parse(serialize(fila))` es la
 * fila original. Es el único sitio que construye líneas del CSV de
 * detecciones: Cámara, Registros, Mapa y la exportación usan esta
 * función en vez de interpolar la línea a mano.
 */
export function serializeDetectionCsvRow(row: DetectionCsvRow): string {
  const line = `${row.plate},${row.date},${row.time},"${row.coordinates}",${row.place}`;
  return row.home === undefined ? line : `${line},${row.home}`;
}
