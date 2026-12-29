import { describe, expect, it } from "vitest";

import {
  buildLpdHistoryUrl,
  hasValidRecordCoordinates,
  normalizePlateForLpdHistory,
} from "./lpd-history-link";

describe("enlace OCR -> HISTORIAL de LPD", () => {
  it("normaliza una matrícula válida y construye el deep-link", () => {
    expect(normalizePlateForLpdHistory(" 1234 bcd ")).toBe("1234BCD");
    expect(buildLpdHistoryUrl("1234 BCD", "req-1")).toBe(
      "licenseplatedetector://history?plate=1234BCD&request=req-1"
    );
  });

  it("cada request distingue dos pulsaciones de la misma matrícula", () => {
    expect(buildLpdHistoryUrl("1234BCD", "req-1")).not.toBe(
      buildLpdHistoryUrl("1234BCD", "req-2")
    );
  });

  it("rechaza matrículas o requests no válidos", () => {
    expect(normalizePlateForLpdHistory("1234ABC")).toBeNull();
    expect(buildLpdHistoryUrl("1234ABC", "req-1")).toBeNull();
    expect(buildLpdHistoryUrl("1234BCD", "  ")).toBeNull();
  });

  it("solo considera ubicables coordenadas completas y en rango", () => {
    expect(hasValidRecordCoordinates("40.4168", "-3.7038")).toBe(true);
    expect(hasValidRecordCoordinates("0", "0")).toBe(true);
    expect(hasValidRecordCoordinates("", "-3.7038")).toBe(false);
    expect(hasValidRecordCoordinates("91", "0")).toBe(false);
    expect(hasValidRecordCoordinates("40.4", "sin-dato")).toBe(false);
  });
});
