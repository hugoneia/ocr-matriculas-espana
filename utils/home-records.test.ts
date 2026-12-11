import { describe, expect, it } from "vitest";

import {
  mergeImportedHomeRecords,
  normalizeHomeRecordStates,
  toggleHomeRecord,
  type HomeRecordState,
} from "./home-records";

const ROW_A = '1234BCD,01/01/2026,10:00:00,"40.123456,-3.654321",Lugar A';
const ROW_B = '5678FGH,02/01/2026,11:00:00,"40.123456,-3.654321",Lugar B';
const ROW_A_LATER =
  '1234BCD,03/01/2026,12:00:00,"40.123456,-3.654321",Lugar A';

function homeStateRow(overrides: Partial<HomeRecordState> = {}): string {
  return JSON.stringify([
    {
      id: "home-0-1234BCD-01/01/2026-10:00:00-x",
      plate: "1234BCD",
      date: "01/01/2026",
      time: "10:00:00",
      isHome: true,
      ...overrides,
    },
  ]);
}

describe("mergeImportedHomeRecords", () => {
  it("importa filas nuevas y cuenta importadas y duplicadas", () => {
    const merged = mergeImportedHomeRecords(
      [ROW_A],
      [{ row: ROW_B, isHome: false, plate: "5678FGH" }],
      null,
    );

    expect(merged.rows).toEqual([ROW_A, ROW_B]);
    expect(merged.importedCount).toBe(1);
    expect(merged.duplicateCount).toBe(0);
    expect(merged.newlyImportedKeys).toEqual([
      "5678FGH|02/01/2026|11:00:00",
    ]);
    expect(merged.states).toHaveLength(2);
    expect(merged.states[1]?.isHome).toBe(false);
  });

  it("no duplica una fila que ya existe", () => {
    const merged = mergeImportedHomeRecords(
      [ROW_A],
      [{ row: ROW_A, isHome: false, plate: "1234BCD" }],
      null,
    );

    expect(merged.rows).toEqual([ROW_A]);
    expect(merged.importedCount).toBe(0);
    expect(merged.duplicateCount).toBe(1);
    expect(merged.newlyImportedKeys).toEqual([]);
  });

  it("una marca SI importada marca la fila nueva como domicilio", () => {
    const merged = mergeImportedHomeRecords(
      [],
      [{ row: ROW_A, isHome: true, plate: "1234BCD" }],
      null,
    );

    expect(merged.rows).toEqual([ROW_A]);
    expect(merged.states[0]?.isHome).toBe(true);
  });

  it("una marca SI importada marca un duplicado existente si la matrícula aún no tiene domicilio", () => {
    const merged = mergeImportedHomeRecords(
      [ROW_A],
      [{ row: ROW_A, isHome: true, plate: "1234BCD" }],
      null,
    );

    expect(merged.rows).toEqual([ROW_A]);
    expect(merged.duplicateCount).toBe(1);
    expect(merged.states[0]?.isHome).toBe(true);
  });

  it("nunca elimina una marca de domicilio existente", () => {
    const merged = mergeImportedHomeRecords(
      [ROW_A],
      [{ row: ROW_A, isHome: false, plate: "1234BCD" }],
      homeStateRow(),
    );

    expect(merged.states[0]?.isHome).toBe(true);
  });

  it("solo asigna un domicilio por matrícula aunque vengan dos marcas SI", () => {
    const merged = mergeImportedHomeRecords(
      [],
      [
        { row: ROW_A, isHome: true, plate: "1234BCD" },
        { row: ROW_A_LATER, isHome: true, plate: "1234BCD" },
      ],
      null,
    );

    expect(merged.rows).toHaveLength(2);
    expect(merged.states[0]?.isHome).toBe(true);
    expect(merged.states[1]?.isHome).toBe(false);
  });
});

describe("normalizeHomeRecordStates / toggleHomeRecord", () => {
  it("con JSON corrupto devuelve los estados sin domicilio", () => {
    const states = normalizeHomeRecordStates("{no-json", [ROW_A]);

    expect(states).toHaveLength(1);
    expect(states[0]?.plate).toBe("1234BCD");
    expect(states[0]?.isHome).toBe(false);
  });

  it("al marcar un domicilio desmarca el otro de la misma matrícula", () => {
    const states = normalizeHomeRecordStates(null, [ROW_A, ROW_A_LATER]);

    const toggled = toggleHomeRecord(states, 1);

    expect(toggled[1]?.isHome).toBe(true);
    expect(toggled[0]?.isHome).toBe(false);
  });
});
