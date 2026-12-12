import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, AppStateStatus, DeviceEventEmitter, KeyboardAvoidingView, Linking, Modal, Platform, ScrollView, StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect } from 'expo-router';
import * as DocumentPicker from 'expo-document-picker';
import * as Location from 'expo-location';
import { File, Paths } from 'expo-file-system';
import * as MediaLibrary from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import { shareFileSettled } from '@/lib/share-settle';

import { ScreenContainer } from '@/components/screen-container';
import { AppDialogOverlay } from '@/components/app-dialog-overlay';
import { useColors } from '@/hooks/use-colors';
import type { ThemeColorPalette } from '@/constants/theme';
import { useAppDialog } from '@/hooks/use-app-dialog';
import { isValidSpanishPlate, normalizeSpanishPlate } from '@/lib/license-plate';
import {
  normalizeNotificationRules,
  type NotificationRule,
} from '@/lib/notification-rules';
import { DEFAULT_SCANNER_SETTINGS, normalizeScannerSettings, saveScannerSettings, type ScannerSettings } from '@/lib/scanner-settings';
import {
  BYPASS_REGISTRATIONS_STORAGE_KEY,
  DETECTION_SOUND_STORAGE_KEY,
  GLOBAL_NOTIFICATIONS_KEY,
  loadAllSettings,
  MANUAL_GPS_COORDINATES_STORAGE_KEY,
  MANUAL_GPS_ENABLED_STORAGE_KEY,
  NOTIFICATION_RULES_STORAGE_KEY,
  SAVE_DETECTION_IMAGE_STORAGE_KEY,
} from '@/lib/settings-store';
import { normalizeDecimalCommas, parseSpanishDecimal } from '@/lib/spanish-format';

const SPECIAL_ALERT_PLACEHOLDER = '¡Matrícula especial detectada!';
const ALERTS_EXPORT_FILE_NAME = 'alertas_personalizadas.json';

// Azul #007AFF en los interruptores de Ajustes: bola opaca en ON, pista clara.
const BLUE_SWITCH_TRACK_COLOR = { false: '#E5E7EB', true: 'rgba(0, 122, 255, 0.35)' };

interface TimeInputs {
  videoIntervalSeconds: string;
  duplicateWindowSeconds: string;
  standardToastDurationSeconds: string;
  customToastDurationSeconds: string;
  gpsUpdateIntervalSeconds: string;
}

// A17: watchdog genérico: si la promesa no resuelve en `ms`, rechaza.
// La promesa original sigue en segundo plano, pero el llamador deja de
// esperar. El temporizador se limpia siempre al resolver/rechazar.
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} agotó el tiempo (${ms} ms)`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// A17: obtención de posición 10 s (mismo plazo que en Cámara).
const LOCATION_TIMEOUT_MS = 10_000;

function toTimeInputs(settings: ScannerSettings): TimeInputs {
  return {
    videoIntervalSeconds: String(settings.videoIntervalSeconds),
    duplicateWindowSeconds: String(settings.duplicateWindowSeconds),
    standardToastDurationSeconds: String(settings.standardToastDurationSeconds),
    customToastDurationSeconds: String(settings.customToastDurationSeconds),
    gpsUpdateIntervalSeconds: String(settings.gpsUpdateIntervalSeconds),
  };
}

export default function AjustesScreen() {
  const { dialog, showDialog, closeDialog } = useAppDialog();
  // D2: colores del tema (claro/oscuro) en vez de blancos fijos.
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [notificationRules, setNotificationRules] = useState<Record<string, NotificationRule>>({});
  const [globalNotificationsActive, setGlobalNotificationsActive] = useState(true);
  const [saveDetectionImageEnabled, setSaveDetectionImageEnabled] = useState(false);
  const [bypassRegistrationsEnabled, setBypassRegistrationsEnabled] = useState(false);
  const [detectionSoundEnabled, setDetectionSoundEnabled] = useState(false); // APAGADO por defecto
  const [manualGpsEnabled, setManualGpsEnabled] = useState(false);
  const [manualGpsCoordinates, setManualGpsCoordinates] = useState('');
  const settingsScrollViewRef = useRef<ScrollView | null>(null);
  // Escritura optimista en curso: mientras esté activa, la recarga de
  // useFocusEffect / eventos no debe pisar el valor que el usuario acaba
  // de cambiar con lo que aún hay en AsyncStorage.
  // A12: contador de escrituras optimistas en curso, no un booleano
  // único. Dos interruptores movidos a la vez (o un guardado de reglas
  // mientras otro ajuste persiste) ya no se pisan: la primera escritura
  // que termina no despeja el flag mientras quede otra en curso, y la
  // recarga de ajustes al enfocar/volver no se salta por ello.
  const settingsWritesInProgressRef = useRef(0);
  const beginSettingsWrite = () => {
    settingsWritesInProgressRef.current += 1;
  };
  const endSettingsWrite = () => {
    settingsWritesInProgressRef.current = Math.max(0, settingsWritesInProgressRef.current - 1);
  };
  const isSettingsWriteInProgress = () => settingsWritesInProgressRef.current > 0;
  const appStateRef = useRef(AppState.currentState);
  const manualGpsSectionYRef = useRef(0);
  const [timeInputs, setTimeInputs] = useState<TimeInputs>(toTimeInputs(DEFAULT_SCANNER_SETTINGS));
  const [showNotificationModal, setShowNotificationModal] = useState(false);
  const [editingPlate, setEditingPlate] = useState('');
  const [editingExistingPlate, setEditingExistingPlate] = useState<string | null>(null);
  const [notificationMessage, setNotificationMessage] = useState('');
  const [isRuleActive, setIsRuleActive] = useState(true);

  // C6: carga única de ajustes (lib/settings-store.ts). Antes cada
  // loader leía su clave de AsyncStorage por separado; ahora una sola
  // llamada carga todo. Mismos valores por defecto y mismo
  // comportamiento: el interruptor de sonido sigue apagado por defecto.
  const applyAllSettings = async () => {
    const settings = await loadAllSettings();
    setNotificationRules(settings.notificationRules);
    setGlobalNotificationsActive(settings.globalNotificationsActive);
    setTimeInputs(toTimeInputs(settings.scannerSettings));
    setSaveDetectionImageEnabled(settings.saveDetectionImageEnabled);
    setBypassRegistrationsEnabled(settings.bypassRegistrationsEnabled);
    setDetectionSoundEnabled(settings.detectionSoundEnabled);
    setManualGpsEnabled(settings.manualGps.enabled);
    setManualGpsCoordinates(settings.manualGps.rawCoordinates);
  };

  useFocusEffect(
    useCallback(() => {
      if (isSettingsWriteInProgress()) return;
      void applyAllSettings();
    }, []),
  );

  const reloadAllSettings = () => {
    // Sin esperar a cambiar de pestaña: la misma recarga que al enfocar
    // Ajustes, pero ignorada si hay una escritura optimista en curso.
    if (isSettingsWriteInProgress()) return;
    void applyAllSettings();
  };

  useEffect(() => {
    // Volver de un intent (p. ej. importar CSV) pierde los ajustes en
    // memoria: recargarlos al emitirse el evento y al volver a activo,
    // sin esperar a cambiar de pestaña. Sin cambios en el flujo de
    // importación en sí.
    const importedPlatesSubscription = DeviceEventEmitter.addListener(
      'imported-plates-updated',
      () => {
        reloadAllSettings();
      },
    );

    const appStateSubscription = AppState.addEventListener('change', (nextAppState: AppStateStatus) => {
      const isReturningToActive = nextAppState === 'active' && appStateRef.current !== 'active';

      if (isReturningToActive) {
        reloadAllSettings();
      }

      appStateRef.current = nextAppState;
    });

    return () => {
      importedPlatesSubscription.remove();
      appStateSubscription.remove();
    };
  }, []);

  const normalizeCoordinates = (input: string): string => {
    // Normalizar comas decimales españolas a puntos.
    // Mantiene la coma que separa latitud y longitud.
    return normalizeDecimalCommas(input);
  };

  const parseCoordinates = (
    input: string,
  ): { lat: number; lng: number } | null => {
    try {
      const normalized = normalizeCoordinates(input);
      const cleaned = normalized.trim();
      const parts = cleaned.split(',');

      if (parts.length !== 2) {
        return null;
      }

      const lat = parseFloat(parts[0].trim());
      const lng = parseFloat(parts[1].trim());

      if (isNaN(lat) || isNaN(lng)) {
        return null;
      }

      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return null;
      }

      return { lat, lng };
    } catch {
      return null;
    }
  };

  const saveManualGpsCoordinates = async (
    value: string,
    showError: boolean,
  ): Promise<{ lat: number; lng: number } | null> => {
    const parsed = parseCoordinates(value);

    if (!parsed) {
      if (showError) {
        if (!value.trim()) {
          showDialog({
            title: 'Error',
            message: 'Debe completarse el campo',
            type: "error",
          });
        } else {
          showDialog({
            title: 'Error',
            message: 'Formato inválido. Usa: lat,lng\nEjemplo: 40.340719,-3.666870\n\nTambién se admiten coordenadas con coma decimal, por ejemplo:\n40,340719, -3,666870\n\nRangos válidos:\nLatitud: -90 a 90\nLongitud: -180 a 180',
            type: "error",
          });
        }
      }

      return null;
    }

    const normalizedValue = `${parsed.lat},${parsed.lng}`;

    await AsyncStorage.setItem(
      MANUAL_GPS_COORDINATES_STORAGE_KEY,
      normalizedValue,
    );

    setManualGpsCoordinates(normalizedValue);

    return parsed;
  };

  const handleToggleManualGps = async (value: boolean) => {
    if (!value) {
      // Optimista: el Switch se mueve ya; si no se persiste, se revierte.
      setManualGpsEnabled(false);
      beginSettingsWrite();
      try {
        await AsyncStorage.setItem(MANUAL_GPS_ENABLED_STORAGE_KEY, 'false');
      } catch (error) {
        console.error('Error disabling manual GPS:', error);
        setManualGpsEnabled(true);
        showDialog({
          title: 'Error',
          message: 'No se pudo guardar el ajuste.',
          type: "error",
        });
      } finally {
        endSettingsWrite();
      }

      return;
    }

    // Al activar, primero validar las coordenadas (sin tocar el Switch);
    // solo con coordenadas válidas se mueve en optimista y se persiste.
    try {
      const parsed = await saveManualGpsCoordinates(manualGpsCoordinates, true);

      if (!parsed) {
        setManualGpsEnabled(false);
        return;
      }

      setManualGpsEnabled(true);
      beginSettingsWrite();
      try {
        await AsyncStorage.setItem(MANUAL_GPS_ENABLED_STORAGE_KEY, 'true');
      } catch (error) {
        console.error('Error enabling manual GPS:', error);
        setManualGpsEnabled(false);
        showDialog({
          title: 'Error',
          message: 'No se pudo guardar el ajuste.',
          type: "error",
        });
      } finally {
        endSettingsWrite();
      }
    } catch (error) {
      console.error('Error enabling manual GPS:', error);
      setManualGpsEnabled(false);
      showDialog({
        title: 'Error',
        message: 'No se pudo guardar el ajuste.',
        type: "error",
      });
    }
  };

  const handleManualGpsCoordinatesChange = (value: string) => {
    setManualGpsCoordinates(value);
  };

  const handleManualGpsCoordinatesBlur = async () => {
    if (!manualGpsCoordinates.trim()) {
      return;
    }

    try {
      await saveManualGpsCoordinates(manualGpsCoordinates, true);
    } catch (error) {
      console.error('Error saving manual GPS coordinates:', error);
      showDialog({
        title: 'Error',
        message: 'No se pudieron guardar las coordenadas.',
        type: "error",
      });
    }
  };

  const openManualGpsMap = async () => {
    try {
      let coordinates: { latitude: number; longitude: number } | null = null;

      // 1. Si el GPS está disponible y tiene permiso, intentar obtener
      //    primero una posición actual.
      const permission = await Location.getForegroundPermissionsAsync();
      const servicesEnabled = await Location.hasServicesEnabledAsync();

      if (permission.status === 'granted' && servicesEnabled) {
        try {
          // A17: watchdog de 10 s; si agota el tiempo se pasa al siguiente
          // fallback (coordenadas del campo, última conocida) en vez de
          // dejar el mapa sin abrir.
          const currentLocation = await withTimeout(
            Location.getCurrentPositionAsync({
              accuracy: Location.Accuracy.High,
            }),
            LOCATION_TIMEOUT_MS,
            'Posición actual para el mapa',
          );

          if (
            Number.isFinite(currentLocation.coords.latitude) &&
            Number.isFinite(currentLocation.coords.longitude)
          ) {
            coordinates = {
              latitude: currentLocation.coords.latitude,
              longitude: currentLocation.coords.longitude,
            };
          }
        } catch (error) {
          console.warn('No se pudo obtener la ubicación GPS actual:', error);
        }
      }

      // 2. Si no se pudo obtener una posición actual, usar las coordenadas
      //    introducidas en el campo.
      if (!coordinates) {
        const parsed = parseCoordinates(manualGpsCoordinates);

        if (parsed) {
          coordinates = {
            latitude: parsed.lat,
            longitude: parsed.lng,
          };
        }
      }

      // 3. Si tampoco hay coordenadas en el campo, usar la última conocida
      //    disponible en el dispositivo.
      if (!coordinates) {
        try {
          // A17: watchdog de 10 s; si agota el tiempo se avisa de que no
          // hay ubicación disponible en vez de dejar el mapa sin abrir.
          const lastKnown = await withTimeout(
            Location.getLastKnownPositionAsync({
              requiredAccuracy: 1000,
            }),
            LOCATION_TIMEOUT_MS,
            'Última posición conocida para el mapa',
          );

          if (
            lastKnown &&
            Number.isFinite(lastKnown.coords.latitude) &&
            Number.isFinite(lastKnown.coords.longitude)
          ) {
            coordinates = {
              latitude: lastKnown.coords.latitude,
              longitude: lastKnown.coords.longitude,
            };
          }
        } catch (error) {
          console.warn('No se pudo obtener la última ubicación conocida:', error);
        }
      }

      if (!coordinates) {
        showDialog({
          title: 'Ubicación no disponible',
          message: 'No hay una ubicación GPS disponible ni coordenadas introducidas para abrir el mapa.',
          type: "warning",
        });
        return;
      }

      const query = `${coordinates.latitude},${coordinates.longitude}`;
      const url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;

      await Linking.openURL(url);
    } catch (error) {
      console.error('Error abriendo Google Maps:', error);
      showDialog({
        title: 'Error',
        message: 'No se pudo abrir Google Maps.',
        type: "error",
      });
    }
  };

  const handleManualGpsCoordinatesFocus = () => {
    setTimeout(() => {
      settingsScrollViewRef.current?.scrollTo({
        y: Math.max(0, manualGpsSectionYRef.current),
        animated: true,
      });
    }, 100);
  };

  const handleToggleBypassRegistrations = async (value: boolean) => {
    // Optimista: primero se mueve el Switch y después se persiste; si el
    // setItem falla, se revierte. Antes se esperaba a AsyncStorage y, como
    // el Switch es controlado, animaba, volvía y volvía a animar.
    setBypassRegistrationsEnabled(value);
    beginSettingsWrite();
    try {
      await AsyncStorage.setItem(BYPASS_REGISTRATIONS_STORAGE_KEY, String(value));
    } catch (error) {
      console.error('Error saving bypass registrations setting:', error);
      setBypassRegistrationsEnabled(!value);
      showDialog({
        title: 'Error',
        message: 'No se pudo guardar el ajuste.',
        type: "error",
      });
    } finally {
      endSettingsWrite();
    }
  };

  const handleToggleDetectionSound = async (value: boolean) => {
    // Optimista: primero se mueve el Switch y después se persiste; si el
    // setItem falla, se revierte.
    setDetectionSoundEnabled(value);
    beginSettingsWrite();
    try {
      await AsyncStorage.setItem(DETECTION_SOUND_STORAGE_KEY, String(value));
    } catch (error) {
      console.error('Error saving detection sound setting:', error);
      setDetectionSoundEnabled(!value);
      showDialog({
        title: 'Error',
        message: 'No se pudo guardar el ajuste.',
        type: "error",
      });
    } finally {
      endSettingsWrite();
    }
  };

  const handleToggleSaveDetectionImage = async (value: boolean) => {
    if (!value) {
      // Optimista: el Switch se mueve ya; si no se persiste, se revierte.
      setSaveDetectionImageEnabled(false);
      beginSettingsWrite();
      try {
        await AsyncStorage.setItem(SAVE_DETECTION_IMAGE_STORAGE_KEY, 'false');
      } catch (error) {
        console.error('Error disabling detection image saving:', error);
        setSaveDetectionImageEnabled(true);
        showDialog({
          title: 'Error',
          message: 'No se pudo guardar el ajuste.',
          type: "error",
        });
      } finally {
        endSettingsWrite();
      }
      return;
    }

    // Optimista: el Switch se mueve ya y después se pide el permiso; si
    // se deniega, se revierte (solo en ese caso) y se avisa. Si se
    // concede, se persiste; si la persistencia falla, también se revierte.
    setSaveDetectionImageEnabled(true);
    beginSettingsWrite();
    try {
      const permission = await MediaLibrary.getPermissionsAsync(true, ['photo']);
      let permissionGranted = permission.status === 'granted';

      if (!permissionGranted) {
        const requested = await MediaLibrary.requestPermissionsAsync(true, ['photo']);
        permissionGranted = requested.status === 'granted';
      }

      if (!permissionGranted) {
        setSaveDetectionImageEnabled(false);
        showDialog({
          title: 'Permiso necesario',
          message: 'Para guardar las capturas de detección debes permitir el acceso a las fotos.',
          type: "warning",
        });
        return;
      }

      await AsyncStorage.setItem(SAVE_DETECTION_IMAGE_STORAGE_KEY, 'true');
    } catch (error) {
      console.error('Error enabling detection image saving:', error);
      setSaveDetectionImageEnabled(false);
      showDialog({
        title: 'Error',
        message: 'No se pudo activar el guardado de capturas.',
        type: "error",
      });
    } finally {
      endSettingsWrite();
    }
  };

  const handleExportAlerts = async () => {
    try {
      const file = new File(Paths.cache, ALERTS_EXPORT_FILE_NAME);
      await file.write(JSON.stringify(notificationRules, null, 2));

      const available = await Sharing.isAvailableAsync();
      if (!available) {
        showDialog({
          title: 'Error',
          message: 'La función de compartir no está disponible en este dispositivo.',
          type: "error",
        });
        return;
      }

      await shareFileSettled(file.uri, {
        mimeType: 'application/json',
        dialogTitle: 'Exportar Alertas',
      });
    } catch (error) {
      console.error('Error exporting notification rules:', error);
      showDialog({
        title: 'Error',
        message: 'No se pudieron exportar las alertas.',
        type: "error",
      });
    }
  };

  const handleImportAlerts = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: 'application/json',
        copyToCacheDirectory: true,
      });

      if (result.canceled || result.assets.length === 0) return;

      const content = await new File(result.assets[0].uri).text();
      const parsed = JSON.parse(content) as unknown;

      // Misma validación que al cargar las reglas (C5): matrícula
      // española válida y forma correcta. La importación exige además
      // mensaje no vacío.
      const importedRules: Record<string, NotificationRule> = {};
      for (const [plate, rule] of Object.entries(normalizeNotificationRules(parsed))) {
        if (rule.message) importedRules[plate] = rule;
      }

      const importedCount = Object.keys(importedRules).length;

      if (importedCount === 0) {
        showDialog({
          title: 'Importación',
          message: 'El archivo no contiene alertas válidas.',
          type: "warning",
        });
        return;
      }

      const mergedRules = {
        ...notificationRules,
        ...importedRules,
      };

      await saveNotificationSettings(
        mergedRules,
        globalNotificationsActive,
      );

      showDialog({
        title: 'Alertas importadas',
        message: `Se han importado ${importedCount} alerta${importedCount === 1 ? '' : 's'}.`,
        type: "success",
      });
    } catch (error) {
      console.error('Error importing notification rules:', error);
      showDialog({
        title: 'Error',
        message: 'No se pudo importar el archivo de alertas. Comprueba que sea un JSON válido.',
        type: "error",
      });
    }
  };

  const saveNotificationSettings = async (newRules: Record<string, NotificationRule>, globalActive: boolean) => {
    // Optimista: primero se actualiza el estado (el Switch global y los
    // de cada regla se mueven ya) y después se persiste; si el setItem
    // falla, se revierten ambos valores y se muestra el error.
    const previousRules = notificationRules;
    const previousGlobalActive = globalNotificationsActive;
    setNotificationRules(newRules);
    setGlobalNotificationsActive(globalActive);
    beginSettingsWrite();
    try {
      await AsyncStorage.setItem(NOTIFICATION_RULES_STORAGE_KEY, JSON.stringify(newRules));
      await AsyncStorage.setItem(GLOBAL_NOTIFICATIONS_KEY, JSON.stringify(globalActive));
    } catch (error) {
      console.error('Error saving notification settings:', error);
      setNotificationRules(previousRules);
      setGlobalNotificationsActive(previousGlobalActive);
      showDialog({
        title: 'Error',
        message: 'No se pudo guardar la configuración de notificaciones.',
        type: "error",
      });
    } finally {
      endSettingsWrite();
    }
  };

  const handleSaveTimes = async () => {
    try {
      // A5: pasar las cadenas tal cual a normalizeScannerSettings, que ya
      // trata la coma decimal española ("0,5"). Antes Number("0,5") era
      // NaN y toValidSeconds devolvía el fallback (1 s).
      const settings = normalizeScannerSettings({
        videoIntervalSeconds: timeInputs.videoIntervalSeconds,
        duplicateWindowSeconds: timeInputs.duplicateWindowSeconds,
        standardToastDurationSeconds: timeInputs.standardToastDurationSeconds,
        customToastDurationSeconds: timeInputs.customToastDurationSeconds,
        gpsUpdateIntervalSeconds: timeInputs.gpsUpdateIntervalSeconds,
      });
      const saved = await saveScannerSettings(settings);
      setTimeInputs(toTimeInputs(saved));
      // Mostrar los valores realmente guardados cuando alguno difiere de
      // lo tecleado (coma, valor inválido o fuera de rango -> fallback).
      const timeLabels: { key: keyof TimeInputs; label: string }[] = [
        { key: 'videoIntervalSeconds', label: 'Captura entre fotogramas (Vídeo)' },
        { key: 'duplicateWindowSeconds', label: 'Ignorar duplicados' },
        { key: 'standardToastDurationSeconds', label: 'Duración toast estándar' },
        { key: 'customToastDurationSeconds', label: 'Duración alerta personalizada' },
        { key: 'gpsUpdateIntervalSeconds', label: 'Intervalo de actualización GPS' },
      ];
      const changedLines = timeLabels
        .filter(({ key }) => {
          const typed = parseSpanishDecimal(timeInputs[key]);
          return !Number.isFinite(typed) || typed !== saved[key];
        })
        .map(({ key, label }) => `• ${label}: ${saved[key]} s`);
      showDialog({
        title: 'Tiempos guardados',
        message: changedLines.length > 0
          ? `Los nuevos tiempos se aplicarán en Cámara al volver a esa pestaña.\n\nValores guardados (alguno difiere de lo tecleado):\n${changedLines.join('\n')}`
          : 'Los nuevos tiempos se aplicarán en Cámara al volver a esa pestaña.',
        type: "success",
      });
    } catch (error) {
      console.error('Error saving scanner settings:', error);
      showDialog({
        title: 'Error',
        message: 'No se pudieron guardar los tiempos.',
        type: "error",
      });
    }
  };

  const handleToggleRuleActive = (plate: string) => {
    const current = notificationRules[plate];
    if (!current) return;
    void saveNotificationSettings({ ...notificationRules, [plate]: { ...current, active: !current.active } }, globalNotificationsActive);
  };

  // Reordenar alertas con ▲/▼: el orden es solo organizativo (la detección
  // busca la regla por matrícula), pero se persiste en el mismo orden en
  // AsyncStorage: JSON.stringify conserva el orden de inserción de las
  // claves no numéricas, como las matrículas.
  const handleMoveRule = (plate: string, direction: -1 | 1) => {
    const entries = Object.entries(notificationRules);
    const index = entries.findIndex(([key]) => key === plate);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= entries.length) return;
    const [moved] = entries.splice(index, 1);
    entries.splice(target, 0, moved);
    void saveNotificationSettings(Object.fromEntries(entries), globalNotificationsActive);
  };

  const handleDeleteRule = (plate: string) => {
    showDialog({
      title: 'Eliminar Notificación',
      message: `¿Deseas eliminar la regla de notificación para ${plate}?`,
      type: "confirm",
      buttons: [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Eliminar',
          style: 'destructive',
          onPress: () => {
            const updated = { ...notificationRules };
            delete updated[plate];
            void saveNotificationSettings(updated, globalNotificationsActive);
          },
        },
      ],
    });
  };

  const handleOpenEditRule = (plate: string) => {
    const existing = notificationRules[plate];

    setEditingExistingPlate(plate);
    setEditingPlate(plate);
    setNotificationMessage(existing?.message ?? '');
    setIsRuleActive(existing?.active ?? true);
    setShowNotificationModal(true);
  };

  const handleOpenExistingAlert = () => {
    const plate = normalizeSpanishPlate(editingPlate);

    if (!isValidSpanishPlate(plate) || !notificationRules[plate]) {
      return;
    }

    handleOpenEditRule(plate);
  };

  const handleSaveRule = () => {
    const plate = normalizeSpanishPlate(editingPlate);
    const existingRule = notificationRules[plate];

    if (!isValidSpanishPlate(plate)) {
      showDialog({
        title: 'Matrícula no válida',
        message: 'Introduce una matrícula española válida con 4 números y 3 letras.',
        type: "warning",
      });
      return;
    }

    if (existingRule && existingRule.plate !== editingExistingPlate) {
      showDialog({
        title: 'Alerta ya configurada',
        message: 'Esta matrícula ya tiene una alerta configurada. Edita la alerta existente o introduce otra matrícula.',
        type: "warning",
      });
      return;
    }

    const previousPlate = editingExistingPlate;
    const updatedRules = { ...notificationRules };

    if (previousPlate && previousPlate !== plate) {
      delete updatedRules[previousPlate];
    }

    updatedRules[plate] = {
      plate,
      message: notificationMessage.trim() || SPECIAL_ALERT_PLACEHOLDER,
      active: isRuleActive,
    };

    void saveNotificationSettings(
      updatedRules,
      globalNotificationsActive,
    );

    setEditingExistingPlate(null);
    setShowNotificationModal(false);
  };

  return (
    <ScreenContainer className="flex-1 p-4">
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView
          ref={settingsScrollViewRef}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="none"
        >
        <View style={styles.section}>
          <View style={styles.titleRow}>
            <MaterialIcons name="timer" size={22} color="#007AFF" />
            <Text style={styles.sectionTitle}>Tiempos de Escaneo</Text>
          </View>
          <Text style={styles.helpText}>Personaliza cada intervalo en segundos. Los valores se aplican al volver a Cámara.</Text>
          <View style={styles.timeField}>
            <Text style={styles.timeLabel}>Captura entre fotogramas (Vídeo)</Text>
            <TextInput style={styles.timeInput} value={timeInputs.videoIntervalSeconds} onChangeText={(value) => setTimeInputs((current) => ({ ...current, videoIntervalSeconds: value }))} keyboardType="decimal-pad" />
          </View>
          <View style={styles.timeField}>
            <Text style={styles.timeLabel}>Ignorar duplicados</Text>
            <TextInput style={styles.timeInput} value={timeInputs.duplicateWindowSeconds} onChangeText={(value) => setTimeInputs((current) => ({ ...current, duplicateWindowSeconds: value }))} keyboardType="decimal-pad" />
          </View>
          <View style={styles.timeField}>
            <Text style={styles.timeLabel}>Duración toast estándar</Text>
            <TextInput style={styles.timeInput} value={timeInputs.standardToastDurationSeconds} onChangeText={(value) => setTimeInputs((current) => ({ ...current, standardToastDurationSeconds: value }))} keyboardType="decimal-pad" />
          </View>
          <View style={styles.timeField}>
            <Text style={styles.timeLabel}>Duración alerta personalizada</Text>
            <TextInput style={styles.timeInput} value={timeInputs.customToastDurationSeconds} onChangeText={(value) => setTimeInputs((current) => ({ ...current, customToastDurationSeconds: value }))} keyboardType="decimal-pad" />
          </View>
          <View style={styles.timeField}>
            <Text style={styles.timeLabel}>Intervalo de actualización GPS</Text>
            <TextInput style={styles.timeInput} value={timeInputs.gpsUpdateIntervalSeconds} onChangeText={(value) => setTimeInputs((current) => ({ ...current, gpsUpdateIntervalSeconds: value }))} keyboardType="decimal-pad" />
          </View>
          <TouchableOpacity style={styles.button} onPress={() => void handleSaveTimes()}>
            <Text style={styles.buttonText}>Guardar tiempos</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.section}>
          <View style={styles.titleRow}>
            <MaterialIcons name="photo-camera" size={22} color="#007AFF" />
            <Text style={styles.sectionTitle}>Ajustes de detecciones</Text>
          </View>

          <Text style={styles.helpText}>
            Opciones de guardar captura de detecciones si hay coincidencia y hacer bypass de guardado de registro (solo detección).
          </Text>

          <View style={styles.globalToggleRow}>
            <Text style={styles.globalToggleLabel}>Guardar capturas</Text>
            <Switch
              value={saveDetectionImageEnabled}
              onValueChange={(value) => void handleToggleSaveDetectionImage(value)}
              trackColor={BLUE_SWITCH_TRACK_COLOR}
              thumbColor={saveDetectionImageEnabled ? '#007AFF' : '#FFFFFF'}
              ios_backgroundColor="#E5E7EB"
            />
          </View>

          <View style={styles.globalToggleRow}>
            <Text style={styles.globalToggleLabel}>Bypass registros</Text>
            <Switch
              value={bypassRegistrationsEnabled}
              onValueChange={(value) => void handleToggleBypassRegistrations(value)}
              trackColor={BLUE_SWITCH_TRACK_COLOR}
              thumbColor={bypassRegistrationsEnabled ? '#007AFF' : '#FFFFFF'}
              ios_backgroundColor="#E5E7EB"
            />
          </View>

          <View style={styles.globalToggleRow}>
            <Text style={styles.globalToggleLabel}>Sonido detecciones</Text>
            <Switch
              value={detectionSoundEnabled}
              onValueChange={(value) => void handleToggleDetectionSound(value)}
              trackColor={BLUE_SWITCH_TRACK_COLOR}
              thumbColor={detectionSoundEnabled ? '#007AFF' : '#FFFFFF'}
              ios_backgroundColor="#E5E7EB"
            />
          </View>
        </View>

        <View
          style={styles.section}
          onLayout={(event) => {
            manualGpsSectionYRef.current = event.nativeEvent.layout.y;
          }}
        >
          <View style={styles.titleRow}>
            <MaterialIcons name="gps-off" size={22} color="#007AFF" />
            <Text style={styles.sectionTitle}>Ubicación manual</Text>
          </View>

          <View style={styles.globalToggleRow}>
            <Text style={styles.globalToggleLabel}>Modo GPS offline</Text>
            <Switch
              value={manualGpsEnabled}
              onValueChange={(value) => void handleToggleManualGps(value)}
              trackColor={BLUE_SWITCH_TRACK_COLOR}
              thumbColor={manualGpsEnabled ? '#007AFF' : '#FFFFFF'}
              ios_backgroundColor="#E5E7EB"
            />
          </View>

          <Text style={styles.inputLabel}>Introduce coordenadas GPS</Text>

          <View style={styles.coordinatesInputRow}>
            <TextInput
              style={[styles.textInput, styles.coordinatesTextInput]}
              value={manualGpsCoordinates}
              onChangeText={handleManualGpsCoordinatesChange}
              onBlur={() => void handleManualGpsCoordinatesBlur()}
              onFocus={handleManualGpsCoordinatesFocus}
              selectTextOnFocus
              placeholder="Ej: 40,4010148, -3,5518311"
              placeholderTextColor="#8E8E93"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="default"
            />

            <TouchableOpacity
              style={styles.mapButton}
              onPress={() => void openManualGpsMap()}
              accessibilityRole="button"
              accessibilityLabel="Abrir Google Maps"
            >
              <MaterialIcons name="map" size={24} color="#FFFFFF" />
            </TouchableOpacity>
          </View>
        </View>

        <View style={styles.section}>
          <View style={styles.titleRow}>
            <MaterialIcons name="notifications-active" size={22} color="#007AFF" />
            <Text style={styles.sectionTitle}>Gestión de Alertas</Text>
          </View>
          <View style={styles.globalToggleRow}>
            <Text style={styles.globalToggleLabel}>Activar alertas personalizadas</Text>
            <Switch value={globalNotificationsActive} onValueChange={(value) => void saveNotificationSettings(notificationRules, value)} trackColor={BLUE_SWITCH_TRACK_COLOR} thumbColor={globalNotificationsActive ? '#007AFF' : '#FFFFFF'} ios_backgroundColor="#E5E7EB" />
          </View>

          <View style={styles.alertManagementButtons}>
            <TouchableOpacity
              style={[styles.button, styles.buttonSecondary, styles.halfButton]}
              onPress={() => void handleImportAlerts()}
            >
              <Text style={styles.buttonText}>Importar Alertas</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.button, styles.buttonSecondary, styles.halfButton]}
              onPress={() => void handleExportAlerts()}
            >
              <Text style={styles.buttonText}>Exportar Alertas</Text>
            </TouchableOpacity>
          </View>

          <TouchableOpacity
            style={[styles.button, styles.buttonPurple]}
            onPress={() => {
              setEditingExistingPlate(null);
              setEditingPlate('');
              setNotificationMessage('');
              setIsRuleActive(true);
              setShowNotificationModal(true);
            }}
          >
            <Text style={styles.buttonText}>+ Añadir Alerta de Matrícula</Text>
          </TouchableOpacity>

          {Object.keys(notificationRules).length > 0 ? (
            <View style={styles.rulesList}>
              <Text style={styles.subSectionTitle}>Matrículas con Alerta Configurada:</Text>
              {Object.entries(notificationRules).map(([plate, rule], index, entries) => (
                <View key={plate} style={styles.ruleItem}>
                  <View style={styles.reorderButtons}>
                    <TouchableOpacity
                      onPress={() => handleMoveRule(plate, -1)}
                      disabled={index === 0}
                      style={styles.reorderButton}
                      accessibilityLabel={`Subir alerta ${plate}`}
                      accessibilityRole="button"
                    >
                      <MaterialIcons name="keyboard-arrow-up" size={22} color={index === 0 ? '#C7C7CC' : '#007AFF'} />
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() => handleMoveRule(plate, 1)}
                      disabled={index === entries.length - 1}
                      style={styles.reorderButton}
                      accessibilityLabel={`Bajar alerta ${plate}`}
                      accessibilityRole="button"
                    >
                      <MaterialIcons name="keyboard-arrow-down" size={22} color={index === entries.length - 1 ? '#C7C7CC' : '#007AFF'} />
                    </TouchableOpacity>
                  </View>
                  <View style={styles.ruleCopy}>
                    <Text style={styles.rulePlate}>{rule.plate}</Text>
                    <Text style={styles.ruleMessage} numberOfLines={1}>{rule.message}</Text>
                  </View>
                  <Switch value={rule.active} onValueChange={() => handleToggleRuleActive(rule.plate)} style={styles.ruleSwitch} trackColor={BLUE_SWITCH_TRACK_COLOR} thumbColor={rule.active ? '#007AFF' : '#FFFFFF'} ios_backgroundColor="#E5E7EB" />
                  <TouchableOpacity onPress={() => handleOpenEditRule(rule.plate)} style={styles.iconButton}><MaterialIcons name="edit" size={20} color="#007AFF" /></TouchableOpacity>
                  <TouchableOpacity onPress={() => handleDeleteRule(rule.plate)} style={styles.iconButton}><MaterialIcons name="delete" size={20} color="#FF3B30" /></TouchableOpacity>
                </View>
              ))}
            </View>
          ) : <Text style={styles.emptyText}>No hay reglas de notificación configuradas.</Text>}
        </View>
        </ScrollView>
      </KeyboardAvoidingView>

      <Modal visible={showNotificationModal} animationType="slide" transparent onRequestClose={() => setShowNotificationModal(false)}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'} keyboardVerticalOffset={24}>
          <ScrollView contentContainerStyle={styles.modalScrollContent} keyboardShouldPersistTaps="handled">
            <View style={styles.modalContent}>
              <Text style={styles.modalTitleText}>Configurar Alerta de Matrícula</Text>
              {(() => {
                const normalizedPlate = normalizeSpanishPlate(editingPlate);
                const plateIsValid = isValidSpanishPlate(normalizedPlate);
                const existingRule = plateIsValid
                  ? notificationRules[normalizedPlate]
                  : undefined;
                const isCurrentEditedRule =
                  editingExistingPlate !== null &&
                  normalizedPlate === editingExistingPlate;
                const plateAlreadyConfigured =
                  Boolean(existingRule) && !isCurrentEditedRule;

                return (
                  <>
                    <Text style={styles.inputLabel}>Matrícula:</Text>

                    <TextInput
                      style={[
                        styles.textInput,
                        !plateIsValid && normalizedPlate.length > 0
                          ? styles.textInputInvalid
                          : plateAlreadyConfigured
                            ? styles.textInputExisting
                            : plateIsValid
                              ? styles.textInputValid
                              : null,
                      ]}
                      placeholder="Ej: 1234ABC"
                      value={editingPlate}
                      onChangeText={setEditingPlate}
                      autoCapitalize="characters"
                    />

                    {!plateIsValid && normalizedPlate.length > 0 && (
                      <Text style={styles.validationErrorText}>
                        Formato aceptado: 0000XXX
                      </Text>
                    )}

                    {plateAlreadyConfigured && (
                      <>
                        <Text style={styles.validationWarningText}>
                          ¡Ya existe una alerta configurada!
                        </Text>

                        <TouchableOpacity
                          style={styles.editExistingButton}
                          onPress={handleOpenExistingAlert}
                        >
                          <Text style={styles.editExistingButtonText}>
                            Editar alerta existente
                          </Text>
                        </TouchableOpacity>
                      </>
                    )}

                    <Text style={styles.inputLabel}>
                      Texto de Notificación (Toast):
                    </Text>

                    <TextInput
                      style={[
                        styles.textInput,
                        styles.messageInput,
                        plateAlreadyConfigured ? styles.disabledTextInput : null,
                      ]}
                      placeholder={SPECIAL_ALERT_PLACEHOLDER}
                      value={notificationMessage}
                      onChangeText={setNotificationMessage}
                      multiline
                      editable={!plateAlreadyConfigured}
                    />

                    <View style={styles.globalToggleRow}>
                      <Text style={styles.globalToggleLabel}>Alerta Activa</Text>
                      <Switch
                        value={isRuleActive}
                        onValueChange={setIsRuleActive}
                        disabled={plateAlreadyConfigured}
                        trackColor={BLUE_SWITCH_TRACK_COLOR}
                        thumbColor={isRuleActive ? '#007AFF' : '#FFFFFF'}
                        ios_backgroundColor="#E5E7EB"
                      />
                    </View>

                    <View style={styles.modalButtonsRow}>
                      <TouchableOpacity
                        style={[
                          styles.modalButton,
                          styles.modalButtonCancel,
                        ]}
                        onPress={() => {
                          setEditingExistingPlate(null);
                          setShowNotificationModal(false);
                        }}
                      >
                        <Text style={styles.modalButtonText}>Cancelar</Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        style={[
                          styles.modalButton,
                          styles.modalButtonSave,
                          (!plateIsValid || plateAlreadyConfigured) &&
                            styles.modalButtonSaveDisabled,
                        ]}
                        onPress={handleSaveRule}
                        disabled={!plateIsValid || plateAlreadyConfigured}
                      >
                        <Text style={styles.modalButtonText}>Guardar</Text>
                      </TouchableOpacity>
                    </View>
                  </>
                );
              })()}
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
        <AppDialogOverlay dialog={dialog} onClose={closeDialog} />
      </Modal>
    </ScreenContainer>
  );
}

const createStyles = (colors: ThemeColorPalette) => StyleSheet.create({
  content: { paddingBottom: 40 },
  section: { marginBottom: 24, backgroundColor: colors.surface, padding: 16, borderRadius: 12, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.1, shadowRadius: 2, elevation: 2 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 },
  sectionTitle: { fontSize: 18, fontWeight: 'bold', color: colors.foreground },
  subSectionTitle: { fontSize: 14, fontWeight: '600', color: colors.muted, marginBottom: 8 },
  helpText: { color: colors.muted, fontSize: 13, lineHeight: 18, marginBottom: 12 },
  timeField: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingVertical: 8, borderBottomColor: colors.border, borderBottomWidth: 1 },
  timeLabel: { flex: 1, fontSize: 14, color: colors.foreground, fontWeight: '600' },
  timeInput: { width: 74, borderWidth: 1, borderColor: colors.border, borderRadius: 8, paddingVertical: 7, paddingHorizontal: 9, backgroundColor: colors.background, textAlign: 'center', fontSize: 15, color: '#007AFF' },
  globalToggleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, backgroundColor: colors.background, padding: 12, borderRadius: 8 },
  globalToggleLabel: { fontSize: 15, fontWeight: '600', color: colors.foreground, flex: 1, paddingRight: 12 },
  button: { backgroundColor: '#007AFF', paddingVertical: 12, paddingHorizontal: 16, borderRadius: 8, alignItems: 'center', marginTop: 12 },
  buttonPurple: { backgroundColor: '#007AFF', marginTop: 0 },
  buttonSecondary: { backgroundColor: '#007AFF', marginTop: 0 },
  alertManagementButtons: { flexDirection: 'row', gap: 10, marginBottom: 12 },
  halfButton: { flex: 1 },
  buttonText: { color: 'white', fontSize: 16, fontWeight: '600' },
  rulesList: { marginTop: 16 },
  ruleItem: { flexDirection: 'row', alignItems: 'center', backgroundColor: colors.background, padding: 10, borderRadius: 8, marginBottom: 8, borderWidth: 1, borderColor: colors.border },
  reorderButtons: { flexDirection: 'column', marginRight: 6 },
  reorderButton: { padding: 2 },
  ruleCopy: { flex: 1 },
  rulePlate: { fontSize: 15, fontWeight: 'bold', color: colors.foreground },
  ruleMessage: { fontSize: 13, color: colors.muted },
  ruleSwitch: { marginRight: 8 },
  iconButton: { padding: 6, marginLeft: 4 },
  emptyText: { fontSize: 14, color: colors.muted, fontStyle: 'italic', textAlign: 'center', marginVertical: 8 },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', paddingHorizontal: 20 },
  modalScrollContent: { flexGrow: 1, justifyContent: 'center', paddingVertical: 24 },
  modalContent: { backgroundColor: colors.background, borderRadius: 12, padding: 20, width: '100%', maxWidth: 400, alignSelf: 'center' },
  modalTitleText: { fontSize: 18, fontWeight: 'bold', marginBottom: 16, textAlign: 'center', color: colors.foreground },
  inputLabel: { fontSize: 14, fontWeight: '600', color: colors.foreground, marginBottom: 6 },
  textInput: { borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 10, fontSize: 15, marginBottom: 16, backgroundColor: colors.background, color: '#007AFF' },
  coordinatesInputRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  coordinatesTextInput: { flex: 1 },
  mapButton: { width: 48, height: 48, borderRadius: 8, backgroundColor: '#007AFF', alignItems: 'center', justifyContent: 'center' },
  textInputValid: { borderColor: colors.success },
  textInputInvalid: { borderColor: colors.error },
  textInputExisting: { borderColor: colors.warning },
  disabledTextInput: { backgroundColor: colors.border, color: colors.muted },
  messageInput: { height: 80, textAlignVertical: 'top' },
  validationErrorText: { color: colors.error, fontSize: 13, marginTop: -10, marginBottom: 12 },
  validationWarningText: { color: colors.warning, fontSize: 13, fontWeight: '600', marginTop: -8, marginBottom: 8 },
  editExistingButton: { width: '100%', paddingVertical: 12, paddingHorizontal: 16, borderRadius: 8, backgroundColor: '#007AFF', alignItems: 'center', marginBottom: 16 },
  editExistingButtonText: { color: 'white', fontSize: 16, fontWeight: '600' },
  modalButtonsRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 },
  modalButton: { flex: 1, paddingVertical: 12, borderRadius: 8, alignItems: 'center', marginHorizontal: 6 },
  modalButtonCancel: { backgroundColor: '#007AFF' },
  modalButtonSave: { backgroundColor: '#007AFF' },
  modalButtonSaveDisabled: { backgroundColor: colors.muted },
  modalButtonText: { color: 'white', fontSize: 16, fontWeight: '600' },
});
