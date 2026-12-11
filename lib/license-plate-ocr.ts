import type { TextRecognitionResult } from "@react-native-ml-kit/text-recognition";
import { isValidSpanishPlate, normalizeSpanishPlate } from "./license-plate";

export type PlateCandidateSource =
  | "full-text"
  | "block"
  | "line"
  | "element";

export interface SpanishPlateCandidate {
  plate: string;
  source: PlateCandidateSource;
  sourceText: string;
  corrections: number;
  exact: boolean;
}

const OCR_DIGIT_CORRECTIONS: Record<string, string> = {
  O: "0",
  Q: "0",
};

// Prioridad de fuente: los mismos puntos que candidateScore da a cada
// fuente (línea 30 > elemento 25 > bloque 20 > texto completo 10). Para un
// mismo texto, solo la ocurrencia de mayor prioridad puede ganar el sort
// final; las demás son trabajo repetido.
const SOURCE_PRIORITY: Record<PlateCandidateSource, number> = {
  line: 30,
  element: 25,
  block: 20,
  "full-text": 10,
};

// Longitud máxima procesada por texto OCR. Una foto de matrícula genera
// textos de unos cientos de caracteres; recortar evita recorrer ventanas
// sobre textos enormes sin perder precisión real (una matrícula son 7
// caracteres y el texto completo de una foto rara vez pasa de unos miles).
const MAX_TEXT_LENGTH = 10000;

/**
 * Compacta el texto OCR dejando únicamente letras y números.
 */
function compactAlphaNumeric(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Genera variantes de una ventana de 7 caracteres.
 *
 * Solo corregimos posiciones que deben ser numéricas.
 * Las posiciones de letras NO se corrigen.
 */
function normalizeOcrWindow(window: string): Array<{
  plate: string;
  corrections: number;
}> {
  if (window.length !== 7) {
    return [];
  }

  const chars = window.toUpperCase().split("");
  let corrections = 0;

  for (let i = 0; i < 4; i++) {
    const corrected = OCR_DIGIT_CORRECTIONS[chars[i]];

    if (corrected) {
      chars[i] = corrected;
      corrections++;
    }
  }

  const plate = normalizeSpanishPlate(chars.join(""));

  if (!isValidSpanishPlate(plate)) {
    return [];
  }

  return [
    {
      plate,
      corrections,
    },
  ];
}

function findCandidatesInText(
  text: string,
  source: PlateCandidateSource
): SpanishPlateCandidate[] {
  const compact = compactAlphaNumeric(text.slice(0, MAX_TEXT_LENGTH));

  if (compact.length < 7) {
    return [];
  }

  const candidates: SpanishPlateCandidate[] = [];

  for (let i = 0; i <= compact.length - 7; i++) {
    const window = compact.slice(i, i + 7);

    // Primero comprobamos coincidencia exacta.
    if (isValidSpanishPlate(window)) {
      candidates.push({
        plate: window,
        source,
        sourceText: text,
        corrections: 0,
        exact: true,
      });

      continue;
    }

    // Después probamos correcciones OCR conservadoras.
    for (const normalized of normalizeOcrWindow(window)) {
      candidates.push({
        plate: normalized.plate,
        source,
        sourceText: text,
        corrections: normalized.corrections,
        exact: normalized.corrections === 0,
      });
    }
  }

  return candidates;
}

function collectOcrTexts(result: TextRecognitionResult): Array<{
  text: string;
  source: PlateCandidateSource;
}> {
  const texts: Array<{
    text: string;
    source: PlateCandidateSource;
  }> = [];

  if (result.text) {
    texts.push({
      text: result.text,
      source: "full-text",
    });
  }

  for (const block of result.blocks ?? []) {
    if (block.text) {
      texts.push({
        text: block.text,
        source: "block",
      });
    }

    for (const line of block.lines ?? []) {
      if (line.text) {
        texts.push({
          text: line.text,
          source: "line",
        });
      }

      for (const element of line.elements ?? []) {
        if (element.text) {
          texts.push({
            text: element.text,
            source: "element",
          });
        }
      }
    }
  }

  return texts;
}

/**
 * Deduplica textos OCR idénticos antes de buscar: el mismo texto aparece
 * hasta 4 veces (texto completo, bloque, línea y elemento) y buscar en
 * cada copia es trabajo repetido. De cada texto idéntico se conserva solo
 * la ocurrencia de mayor prioridad de fuente, que es la única que puede
 * ganar el sort final (mismo texto => mismos candidatos salvo la fuente).
 *
 * Devuelve los textos ordenados por prioridad de fuente (línea, elemento,
 * bloque, texto completo), de forma estable: dentro de cada fuente se
 * mantiene el orden del documento, así el desempate del sort no cambia.
 */
function dedupeOcrTexts(
  texts: Array<{ text: string; source: PlateCandidateSource }>
): Array<{ text: string; source: PlateCandidateSource }> {
  // position: índice de la primera ocurrencia con la fuente conservada
  // (la de mayor prioridad). Ordenar por ella dentro de cada fuente
  // reproduce el orden del documento original, así el desempate del sort
  // —y el sourceText del candidato devuelto— no cambia.
  const byText = new Map<
    string,
    { text: string; source: PlateCandidateSource; position: number }
  >();

  texts.forEach((entry, index) => {
    const seen = byText.get(entry.text);
    if (!seen) {
      byText.set(entry.text, { ...entry, position: index });
      return;
    }
    if (SOURCE_PRIORITY[entry.source] > SOURCE_PRIORITY[seen.source]) {
      byText.set(entry.text, { ...entry, position: index });
    }
  });

  return [...byText.values()]
    .sort(
      (a, b) =>
        SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source] ||
        a.position - b.position
    )
    .map(({ text, source }) => ({ text, source }));
}

function candidateScore(candidate: SpanishPlateCandidate): number {
  let score = 0;

  if (candidate.exact) {
    score += 100;
  }

  if (candidate.source === "line") {
    score += 30;
  } else if (candidate.source === "element") {
    score += 25;
  } else if (candidate.source === "block") {
    score += 20;
  } else {
    score += 10;
  }

  score -= candidate.corrections * 20;

  return score;
}

/**
 * Extrae la mejor matrícula española candidata del resultado de ML Kit.
 *
 * Devuelve null cuando no existe ningún candidato que cumpla
 * estrictamente el formato español.
 */
export function extractSpanishPlateFromOcr(
  result: TextRecognitionResult
): SpanishPlateCandidate | null {
  const candidates: SpanishPlateCandidate[] = [];

  for (const { text, source } of dedupeOcrTexts(collectOcrTexts(result))) {
    const found = findCandidatesInText(text, source);

    // Salida anticipada: un candidato exacto de línea (130 puntos, el
    // máximo posible: 100 exacto + 30 línea) o de elemento (125; las
    // líneas ya se procesaron antes por el orden de prioridad y ningún
    // bloque —120— ni texto completo —110— llega a 125) no puede ser
    // superado por ningún candidato posterior. Se devuelve el primero en
    // orden de ventana, igual que haría el sort entre empatados.
    const unbeatable = found.find(
      (candidate) =>
        candidate.exact &&
        candidate.corrections === 0 &&
        (source === "line" || source === "element")
    );
    if (unbeatable) {
      return unbeatable;
    }

    candidates.push(...found);
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => {
    const scoreDifference = candidateScore(b) - candidateScore(a);

    if (scoreDifference !== 0) {
      return scoreDifference;
    }

    return a.corrections - b.corrections;
  });

  return candidates[0];
}
