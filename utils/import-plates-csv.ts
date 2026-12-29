import AsyncStorage from "@react-native-async-storage/async-storage";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";
import { isValidSpanishPlate } from "@/lib/license-plate";

export const IMPORTED_PLATES_STORAGE_KEY = "imported_plates";

export interface ImportedPlateData {
  fecha: string;
  hora: string;
  /** Filas válidas de esa matrícula en el CSV importado de LPD.
   * Ausente en registros guardados antes de esta versión. */
  detections?: number;
  /** Domicilio HOME en LPD (columna IS_HOME). Ausente si el CSV
   * era antiguo y no traía la columna. */
  isHome?: boolean;
}

export function normalizeImportedPlates(
  rawValue: string | null,
): Record<string, ImportedPlateData> {
  if (!rawValue) return {};

  try {
    const parsed = JSON.parse(rawValue);
    if (Array.isArray(parsed)) {
      return parsed.reduce<Record<string, ImportedPlateData>>((store, plate) => {
        if (typeof plate === "string" && plate.trim()) {
          store[plate.trim().toUpperCase()] = { fecha: "", hora: "" };
        }
        return store;
      }, {});
    }

    if (parsed && typeof parsed === "object") {
      return Object.keys(parsed).reduce<Record<string, ImportedPlateData>>((store, plate) => {
        const value = parsed[plate] ?? {};
        store[plate.toUpperCase()] = {
          fecha: typeof value.fecha === "string" ? value.fecha : "",
          hora: typeof value.hora === "string" ? value.hora : "",
          ...(typeof value.detections === "number" &&
          Number.isInteger(value.detections) &&
          value.detections > 0
            ? { detections: value.detections }
            : {}),
          ...(typeof value.isHome === "boolean"
            ? { isHome: value.isHome }
            : {}),
        };
        return store;
      }, {});
    }
  } catch (error) {
    console.error("Error parsing imported plates:", error);
  }

  return {};
}

/**
 * Parsea las líneas del CSV principal de LPD. Cuenta filas válidas
 * por matrícula (sin columna nueva: el conteo sale de las propias
 * filas, también con CSV antiguos) y lee IS_HOME solo si la
 * cabecera lo trae. IS_HOME es la última columna; se lee de la
 * última posición porque las coordenadas pueden llevar coma con o
 * sin comillas según se exporte desde HISTORIAL o AJUSTES, y eso
 * desplaza las posiciones intermedias. Si alguna fila dice SI,
 * la matrícula cuenta como domicilio.
 */
export function parseImportedPlatesCsvLines(lines: string[]): {
  plates: Record<string, ImportedPlateData>;
  invalidCount: number;
} {
  const plates: Record<string, ImportedPlateData> = {};
  const firstRowIsHeader = lines[0]?.toUpperCase().includes("MATR") ?? false;
  const hasIsHomeColumn =
    firstRowIsHeader &&
    lines[0]
      .split(",")
      .some((header) => header.replace(/"/g, "").trim().toUpperCase() === "IS_HOME");
  let invalidCount = 0;

  for (let i = firstRowIsHeader ? 1 : 0; i < lines.length; i += 1) {
    const columns = lines[i].split(",");
    const plate = columns[0]?.replace(/"/g, "").trim().toUpperCase();
    if (!plate) continue;

    // A1: solo se importan matrículas con formato español válido
    // (4 números + 3 consonantes, lib/license-plate.ts). Las inválidas
    // se descartan y se cuentan; no se importan ni se persisten.
    if (!isValidSpanishPlate(plate)) {
      invalidCount += 1;
      continue;
    }

    const previous = plates[plate];
    const isHomeValue = hasIsHomeColumn
      ? columns[columns.length - 1]?.replace(/"/g, "").trim().toUpperCase()
      : undefined;
    plates[plate] = {
      fecha: columns[1]?.replace(/"/g, "").trim() ?? "",
      hora: columns[2]?.replace(/"/g, "").trim() ?? "",
      detections: (previous?.detections ?? 0) + 1,
      ...(hasIsHomeColumn
        ? { isHome: previous?.isHome === true || isHomeValue === "SI" }
        : {}),
    };
  }

  return { plates, invalidCount };
}

export async function getImportedPlates(): Promise<Record<string, ImportedPlateData>> {
  return normalizeImportedPlates(
    await AsyncStorage.getItem(IMPORTED_PLATES_STORAGE_KEY),
  );
}

export async function importPlatesCSV(
  sharedFile?: { uri: string; name: string },
): Promise<{
  newImportedPlates: Record<string, ImportedPlateData>;
  newCount: number;
  invalidCount: number;
} | null> {
  let selectedUri: string;

  if (sharedFile) {
    selectedUri = sharedFile.uri;
  } else {
    const result = await DocumentPicker.getDocumentAsync({
      type: [
        "text/csv",
        "text/comma-separated-values",
        "application/csv",
        "application/vnd.ms-excel",
        "text/plain",
      ],
      copyToCacheDirectory: true,
    });

    if (result.canceled || !result.assets?.length) return null;
    selectedUri = result.assets[0].uri;
  }

  const tempUri = `${FileSystem.cacheDirectory}temp_import.csv`;
  await FileSystem.deleteAsync(tempUri, { idempotent: true });
  await FileSystem.copyAsync({ from: selectedUri, to: tempUri });

  const lines = (
    await FileSystem.readAsStringAsync(tempUri, {
      encoding: FileSystem.EncodingType.UTF8,
    })
  )
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim() !== "");

  const { plates: newImportedPlates, invalidCount } =
    parseImportedPlatesCsvLines(lines);

  const previousImportedPlates = await getImportedPlates();

  // A1: CSV sin matrículas válidas (vacío, solo cabecera o solo
  // inválidas) NO borra el registro anterior: no se persiste nada y se
  // devuelve el registro previo con newCount 0, de modo que ambos
  // llamadores muestran el aviso "+0 nuevas" sin tocar AsyncStorage.
  if (Object.keys(newImportedPlates).length === 0) {
    if (invalidCount > 0) {
      console.warn(
        `[OCR][CSV-DIAG] CSV sin matrículas válidas: ${invalidCount} inválida(s) descartada(s); registro anterior intacto.`,
      );
    }
    await FileSystem.deleteAsync(tempUri, { idempotent: true });
    return { newImportedPlates: previousImportedPlates, newCount: 0, invalidCount };
  }

  const newCount = Object.keys(newImportedPlates).filter(
    (plate) => !(plate in previousImportedPlates),
  ).length;

  await AsyncStorage.setItem(
    IMPORTED_PLATES_STORAGE_KEY,
    JSON.stringify(newImportedPlates),
  );

  await FileSystem.deleteAsync(tempUri, { idempotent: true });

  return { newImportedPlates, newCount, invalidCount };
}
