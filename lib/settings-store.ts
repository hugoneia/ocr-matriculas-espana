/**
 * Carga centralizada de ajustes (C6).
 *
 * Antes Cámara (app/(tabs)/index.tsx) y Ajustes
 * (app/(tabs)/registro.tsx) cargaban cada uno por su lado las mismas
 * claves de AsyncStorage, con sus propios `try/catch` y sus propias
 * normalizaciones. Este módulo es el único sitio que conoce las
 * claves y cómo se valida cada valor; ambas pantallas usan
 * `loadAllSettings()` y aplican el resultado a su estado.
 *
 * Valores por defecto y comportamiento sin cambios: cada loader
 * devuelve el valor por defecto si la clave no existe o no se puede
 * leer, y nunca lanza (el error se registra con `console.error`).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  DEFAULT_SCANNER_SETTINGS,
  loadScannerSettings,
  type ScannerSettings,
} from '@/lib/scanner-settings';
import {
  normalizeGlobalNotifications,
  normalizeNotificationRules,
  type NotificationRule,
} from '@/lib/notification-rules';

export const NOTIFICATION_RULES_STORAGE_KEY = 'notification_rules';
export const GLOBAL_NOTIFICATIONS_KEY = 'global_notifications_active';
export const SAVE_DETECTION_IMAGE_STORAGE_KEY = 'save_detection_image';
export const BYPASS_REGISTRATIONS_STORAGE_KEY = 'bypass_registrations';
export const DETECTION_SOUND_STORAGE_KEY = 'detection_sound_enabled';
export const MANUAL_GPS_ENABLED_STORAGE_KEY = 'manual_gps_enabled';
export const MANUAL_GPS_COORDINATES_STORAGE_KEY = 'manual_gps_coordinates';

export interface ManualGpsSetting {
  /** Interruptor guardado, tal cual (sin exigir coordenadas válidas). */
  enabled: boolean;
  /** Coordenadas válidas dentro de rango, o `null` si no las hay. */
  coordinates: { latitude: number; longitude: number } | null;
  /** Texto guardado tal cual, para mostrarlo en Ajustes. */
  rawCoordinates: string;
}

export interface AllSettings {
  notificationRules: Record<string, NotificationRule>;
  globalNotificationsActive: boolean;
  scannerSettings: ScannerSettings;
  saveDetectionImageEnabled: boolean;
  bypassRegistrationsEnabled: boolean;
  detectionSoundEnabled: boolean;
  manualGps: ManualGpsSetting;
}

export const DEFAULT_ALL_SETTINGS: AllSettings = {
  notificationRules: {},
  globalNotificationsActive: true,
  scannerSettings: DEFAULT_SCANNER_SETTINGS,
  saveDetectionImageEnabled: false,
  bypassRegistrationsEnabled: false,
  detectionSoundEnabled: false,
  manualGps: { enabled: false, coordinates: null, rawCoordinates: '' },
};

export async function loadNotificationRules(): Promise<
  Record<string, NotificationRule>
> {
  try {
    const storedRules = await AsyncStorage.getItem(
      NOTIFICATION_RULES_STORAGE_KEY,
    );
    return storedRules ? normalizeNotificationRules(JSON.parse(storedRules)) : {};
  } catch (error) {
    console.error('Error loading notification settings:', error);
    return {};
  }
}

export async function loadGlobalNotifications(): Promise<boolean> {
  try {
    const storedGlobal = await AsyncStorage.getItem(GLOBAL_NOTIFICATIONS_KEY);
    return storedGlobal === null
      ? true
      : normalizeGlobalNotifications(JSON.parse(storedGlobal));
  } catch (error) {
    console.error('Error loading notification settings:', error);
    return true;
  }
}

export async function loadSaveDetectionImageEnabled(): Promise<boolean> {
  try {
    return (
      (await AsyncStorage.getItem(SAVE_DETECTION_IMAGE_STORAGE_KEY)) === 'true'
    );
  } catch (error) {
    console.error('Error loading image saving setting:', error);
    return false;
  }
}

export async function loadBypassRegistrationsEnabled(): Promise<boolean> {
  try {
    return (
      (await AsyncStorage.getItem(BYPASS_REGISTRATIONS_STORAGE_KEY)) === 'true'
    );
  } catch (error) {
    console.error('Error loading bypass registrations setting:', error);
    return false;
  }
}

export async function loadDetectionSoundEnabled(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(DETECTION_SOUND_STORAGE_KEY)) === 'true';
  } catch (error) {
    console.error('Error loading detection sound setting:', error);
    return false;
  }
}

export async function loadManualGps(): Promise<ManualGpsSetting> {
  try {
    const enabled =
      (await AsyncStorage.getItem(MANUAL_GPS_ENABLED_STORAGE_KEY)) === 'true';
    const storedCoordinates = await AsyncStorage.getItem(
      MANUAL_GPS_COORDINATES_STORAGE_KEY,
    );

    let coordinates: ManualGpsSetting['coordinates'] = null;

    if (storedCoordinates) {
      const parts = storedCoordinates.split(',');

      if (parts.length === 2) {
        const latitude = Number(parts[0].trim());
        const longitude = Number(parts[1].trim());

        if (
          Number.isFinite(latitude) &&
          Number.isFinite(longitude) &&
          latitude >= -90 &&
          latitude <= 90 &&
          longitude >= -180 &&
          longitude <= 180
        ) {
          coordinates = { latitude, longitude };
        }
      }
    }

    return { enabled, coordinates, rawCoordinates: storedCoordinates ?? '' };
  } catch (error) {
    console.error('Error loading manual GPS setting:', error);
    return { enabled: false, coordinates: null, rawCoordinates: '' };
  }
}

export async function loadAllSettings(): Promise<AllSettings> {
  const [
    notificationRules,
    globalNotificationsActive,
    scannerSettings,
    saveDetectionImageEnabled,
    bypassRegistrationsEnabled,
    detectionSoundEnabled,
    manualGps,
  ] = await Promise.all([
    loadNotificationRules(),
    loadGlobalNotifications(),
    loadScannerSettings(),
    loadSaveDetectionImageEnabled(),
    loadBypassRegistrationsEnabled(),
    loadDetectionSoundEnabled(),
    loadManualGps(),
  ]);

  return {
    notificationRules,
    globalNotificationsActive,
    scannerSettings,
    saveDetectionImageEnabled,
    bypassRegistrationsEnabled,
    detectionSoundEnabled,
    manualGps,
  };
}
