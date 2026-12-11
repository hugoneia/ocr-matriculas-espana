/**
 * Reglas de notificación personalizada (AsyncStorage
 * `notification_rules`).
 *
 * Antes el tipo `NotificationRule` estaba redefinido en Cámara y en
 * Ajustes, y cada pantalla hacía `JSON.parse` sin validar la forma
 * antes de guardarlo en estado. `normalizeNotificationRules` acepta
 * tanto el formato objeto (`{ PLATE: regla }`, el que se persiste)
 * como el formato array (el de la importación de alertas JSON) y
 * descarta entradas sin matrícula española válida. Una regla sin
 * `active` se considera activa (`active !== false`), que es la
 * semántica que ya usaba la importación; todos los escritores
 * actuales guardan `active` explícito, así que la carga de datos
 * reales no cambia.
 */

import { isValidSpanishPlate } from '@/lib/license-plate';

export interface NotificationRule {
  plate: string;
  message: string;
  active: boolean;
}

function normalizeNotificationRuleEntry(
  key: string,
  rawRule: unknown,
): NotificationRule | null {
  if (!rawRule || typeof rawRule !== 'object') return null;

  const candidate = rawRule as Partial<NotificationRule>;
  const plate = (
    typeof candidate.plate === 'string' ? candidate.plate : key
  )
    .trim()
    .toUpperCase();

  if (!isValidSpanishPlate(plate)) return null;

  const message =
    typeof candidate.message === 'string' ? candidate.message.trim() : '';

  return { plate, message, active: candidate.active !== false };
}

export function normalizeNotificationRules(
  value: unknown,
): Record<string, NotificationRule> {
  const rules: Record<string, NotificationRule> = {};

  if (Array.isArray(value)) {
    for (const entry of value) {
      const rule = normalizeNotificationRuleEntry('', entry);
      if (rule) rules[rule.plate] = rule;
    }
    return rules;
  }

  if (value && typeof value === 'object') {
    for (const [key, rawRule] of Object.entries(
      value as Record<string, unknown>,
    )) {
      const rule = normalizeNotificationRuleEntry(key, rawRule);
      if (rule) rules[rule.plate] = rule;
    }
  }

  return rules;
}

/** El interruptor global de notificaciones: `true` por defecto. */
export function normalizeGlobalNotifications(value: unknown): boolean {
  return typeof value === 'boolean' ? value : true;
}
