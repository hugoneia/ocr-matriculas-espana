import { describe, expect, it } from "vitest";

import type { TextRecognitionResult } from "@react-native-ml-kit/text-recognition";

import { extractSpanishPlateFromOcr } from "./license-plate-ocr";

type OcrBlock = {
  text: string;
  lines?: Array<{
    text: string;
    elements?: Array<{ text: string }>;
  }>;
};

function ocrResult(text: string, blocks: OcrBlock[] = []): TextRecognitionResult {
  return { text, blocks } as unknown as TextRecognitionResult;
}

describe("extractSpanishPlateFromOcr", () => {
  it("encuentra una matrícula exacta en el texto completo", () => {
    const found = extractSpanishPlateFromOcr(
      ocrResult("La matrícula 1234BCD está en el registro"),
    );

    expect(found).toMatchObject({
      plate: "1234BCD",
      source: "full-text",
      corrections: 0,
      exact: true,
    });
  });

  it("compacta separadores y pasa a mayúsculas", () => {
    expect(
      extractSpanishPlateFromOcr(ocrResult("1234-BCD"))?.plate,
    ).toBe("1234BCD");
    expect(
      extractSpanishPlateFromOcr(ocrResult("1234bcd"))?.plate,
    ).toBe("1234BCD");
  });

  it("corrige O por 0 en las posiciones numéricas (corrección OCR)", () => {
    const found = extractSpanishPlateFromOcr(ocrResult("123OBCD"));

    expect(found).toMatchObject({
      plate: "1230BCD",
      corrections: 1,
      exact: false,
    });
  });

  it("devuelve null cuando no hay ninguna matrícula válida", () => {
    expect(
      extractSpanishPlateFromOcr(ocrResult("Hola mundo sin matrícula")),
    ).toBeNull();
  });

  it("rechaza vocales en las letras: 1234ABC no es válida", () => {
    expect(extractSpanishPlateFromOcr(ocrResult("1234ABC"))).toBeNull();
  });

  it("prioriza la matrícula de línea sobre la del texto completo", () => {
    const found = extractSpanishPlateFromOcr(
      ocrResult("5678FGH", [
        {
          text: "1234BCD",
          lines: [{ text: "1234BCD", elements: [{ text: "1234BCD" }] }],
        },
      ]),
    );

    expect(found).toMatchObject({ plate: "1234BCD", source: "line" });
  });
});
