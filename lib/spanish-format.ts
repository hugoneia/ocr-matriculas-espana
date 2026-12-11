/**
 * Formato numérico español: la coma como separador decimal.
 *
 * Antes esta normalización estaba copiada inline en tres sitios
 * (Ajustes, entrada manual de Registros y `toValidSeconds` de
 * lib/scanner-settings.ts), cada uno con su variante.
 */

/**
 * Convierte las comas decimales en puntos (`40,340719` → `40.340719`)
 * sin tocar la coma que separa latitud y longitud (`40,340719,-3,666870`
 * → `40.340719,-3.666870`).
 */
export function normalizeDecimalCommas(input: string): string {
  return input.replace(/(\d),(\d)/g, '$1.$2');
}

/**
 * Interpreta un valor como número aceptando la coma decimal española
 * (`"0,5"` → `0.5`). Es la misma conversión que usaba `toValidSeconds`;
 * no aplica rangos ni fallbacks, eso lo decide quien llama.
 */
export function parseSpanishDecimal(value: unknown): number {
  return typeof value === 'number'
    ? value
    : Number(typeof value === 'string' ? value.replace(',', '.') : value);
}
