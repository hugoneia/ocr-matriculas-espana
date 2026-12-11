import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_SCANNER_SETTINGS,
  SCANNER_SETTINGS_STORAGE_KEY,
  loadScannerSettings,
  normalizeScannerSettings,
  saveScannerSettings,
  type ScannerSettings,
} from "./scanner-settings";

// AsyncStorage real importa react-native: se sustituye por un almacén
// en memoria para poder probar load/save en entorno node.
const asyncStorageStore = vi.hoisted(() => new Map<string, string>());

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => asyncStorageStore.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      asyncStorageStore.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      asyncStorageStore.delete(key);
    }),
  },
}));

beforeEach(() => {
  asyncStorageStore.clear();
});

describe("normalizeScannerSettings", () => {
  it("devuelve los valores por defecto con entrada vacía o inválida", () => {
    expect(normalizeScannerSettings({})).toEqual(DEFAULT_SCANNER_SETTINGS);
    expect(normalizeScannerSettings(null)).toEqual(DEFAULT_SCANNER_SETTINGS);
    expect(normalizeScannerSettings(undefined)).toEqual(
      DEFAULT_SCANNER_SETTINGS,
    );
    expect(normalizeScannerSettings("nope")).toEqual(
      DEFAULT_SCANNER_SETTINGS,
    );
  });

  it("acepta la coma decimal española: '0,5' son 0,5 segundos", () => {
    expect(
      normalizeScannerSettings({ videoIntervalSeconds: "0,5" })
        .videoIntervalSeconds,
    ).toBe(0.5);
    expect(
      normalizeScannerSettings({ videoIntervalSeconds: "0.5" })
        .videoIntervalSeconds,
    ).toBe(0.5);
    expect(
      normalizeScannerSettings({ videoIntervalSeconds: 2 })
        .videoIntervalSeconds,
    ).toBe(2);
  });

  it("usa el fallback con valores fuera de rango o no numéricos", () => {
    for (const bad of [0, -3, Number.NaN, "abc", 3601]) {
      expect(
        normalizeScannerSettings({ videoIntervalSeconds: bad })
          .videoIntervalSeconds,
      ).toBe(DEFAULT_SCANNER_SETTINGS.videoIntervalSeconds);
    }
  });

  it("respeta la clave antigua toastDurationSeconds como alerta personalizada", () => {
    expect(
      normalizeScannerSettings({ toastDurationSeconds: 4 })
        .customToastDurationSeconds,
    ).toBe(4);
    // La clave nueva tiene prioridad sobre la antigua.
    expect(
      normalizeScannerSettings({
        customToastDurationSeconds: 3,
        toastDurationSeconds: 4,
      }).customToastDurationSeconds,
    ).toBe(3);
  });
});

describe("loadScannerSettings / saveScannerSettings", () => {
  it("guarda y recarga los ajustes normalizados", async () => {
    const settings: ScannerSettings = {
      ...DEFAULT_SCANNER_SETTINGS,
      videoIntervalSeconds: 0.5,
    };

    await expect(saveScannerSettings(settings)).resolves.toEqual(settings);
    await expect(loadScannerSettings()).resolves.toEqual(settings);
  });

  it("devuelve los valores por defecto si el JSON guardado está corrupto", async () => {
    asyncStorageStore.set(SCANNER_SETTINGS_STORAGE_KEY, "{no-json");

    await expect(loadScannerSettings()).resolves.toEqual(
      DEFAULT_SCANNER_SETTINGS,
    );
  });
});
