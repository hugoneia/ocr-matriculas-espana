import { describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn() },
}));
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-file-system/legacy", () => ({}));

import {
  normalizeImportedPlates,
  parseImportedPlatesCsvLines,
} from "./import-plates-csv";

describe("parseImportedPlatesCsvLines", () => {
  it("CSV antiguo sin IS_HOME: cuenta filas, sin domicilio", () => {
    const { plates, invalidCount } = parseImportedPlatesCsvLines([
      "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR",
      '1234BCD,28/12/2026,09:00:00,"40.4,-3.7",PM',
      '1234BCD,29/12/2026,10:00:00,"40.4,-3.7",AC',
      "5678FGH,29/12/2026,11:00:00,NO GPS,SD",
    ]);
    expect(invalidCount).toBe(0);
    expect(plates["1234BCD"]).toEqual({
      fecha: "29/12/2026",
      hora: "10:00:00",
      detections: 2,
    });
    expect(plates["5678FGH"].detections).toBe(1);
    expect(plates["1234BCD"].isHome).toBeUndefined();
  });

  it("CSV nuevo con IS_HOME: comillas, sin comillas y NO GPS", () => {
    const { plates } = parseImportedPlatesCsvLines([
      "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR,IS_HOME",
      '1234BCD,29/12/2026,10:00:00,"40.4,-3.7",PM,SI',
      "1234BCD,28/12/2026,09:00:00,40.4,-3.7,AC,SI",
      "5678FGH,29/12/2026,11:00:00,NO GPS,SD,NO",
    ]);
    expect(plates["1234BCD"]).toMatchObject({ detections: 2, isHome: true });
    expect(plates["5678FGH"]).toMatchObject({ detections: 1, isHome: false });
  });

  it("IS_HOME contradictorio: basta un SI", () => {
    const { plates } = parseImportedPlatesCsvLines([
      "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR,IS_HOME",
      "1234BCD,29/12/2026,10:00:00,NO GPS,PM,NO",
      "1234BCD,28/12/2026,09:00:00,NO GPS,PM,SI",
    ]);
    expect(plates["1234BCD"].isHome).toBe(true);
  });

  it("inválidas y cifradas se descartan y cuentan", () => {
    const { plates, invalidCount } = parseImportedPlatesCsvLines([
      "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR,IS_HOME",
      "U2FsdGVkX1abc,29/12/2026,10:00:00,NO GPS,PM,SI",
      "1234BCD,29/12/2026,10:00:00,NO GPS,PM,NO",
    ]);
    expect(invalidCount).toBe(1);
    expect(Object.keys(plates)).toEqual(["1234BCD"]);
  });
});

describe("normalizeImportedPlates", () => {
  it("registro antiguo sin conteo ni domicilio queda como estaba", () => {
    expect(
      normalizeImportedPlates(
        JSON.stringify({ "1234BCD": { fecha: "01/01/2026", hora: "10:00" } }),
      ),
    ).toEqual({ "1234BCD": { fecha: "01/01/2026", hora: "10:00" } });
  });

  it("conserva conteo y domicilio válidos, descarta basura", () => {
    expect(
      normalizeImportedPlates(
        JSON.stringify({
          "1234BCD": { fecha: "", hora: "", detections: 7, isHome: true },
          "5678FGH": { fecha: "", hora: "", detections: -1, isHome: "SI" },
        }),
      ),
    ).toEqual({
      "1234BCD": { fecha: "", hora: "", detections: 7, isHome: true },
      "5678FGH": { fecha: "", hora: "" },
    });
  });
});
