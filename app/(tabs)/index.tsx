import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import { AppState, AppStateStatus, DeviceEventEmitter, FlatList, Image, Platform, StyleSheet, Text, TouchableOpacity, useWindowDimensions, View, type LayoutChangeEvent } from 'react-native';
import { captureRef } from 'react-native-view-shot';
import { Camera, CameraView } from 'expo-camera';
import { File, Paths } from 'expo-file-system';
import TextRecognition from '@react-native-ml-kit/text-recognition';
import * as Haptics from 'expo-haptics';
import * as Location from 'expo-location';
import { DeviceMotion } from 'expo-sensors';
import * as MediaLibrary from 'expo-media-library';
import Constants from 'expo-constants';
import { useFocusEffect } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';

import { ScreenContainer } from '@/components/screen-container';
import { useAppDialog } from '@/hooks/use-app-dialog';
import { DEFAULT_SCANNER_SETTINGS, loadScannerSettings, type ScannerSettings } from '@/lib/scanner-settings';
import { extractSpanishPlateFromOcr } from '@/lib/license-plate-ocr';
import {
  beginVideoVolumeSession,
  endVideoVolumeSession,
  ensureDetectionVolumeBoosted,
  playDetectionSound,
  playScanSound,
  preloadScanSound,
  releaseScanSound,
  scheduleDetectionVolumeRestore,
  setDetectionSoundEnabled,
} from '@/lib/detection-sound';

const IMPORTED_PLATES_STORAGE_KEY = 'imported_plates';
const NOTIFICATION_RULES_STORAGE_KEY = 'notification_rules';
const GLOBAL_NOTIFICATIONS_KEY = 'global_notifications_active';
const SAVE_DETECTION_IMAGE_STORAGE_KEY = 'save_detection_image';
const BYPASS_REGISTRATIONS_STORAGE_KEY = 'bypass_registrations';
const DETECTION_SOUND_STORAGE_KEY = 'detection_sound_enabled';
const MANUAL_GPS_ENABLED_STORAGE_KEY = 'manual_gps_enabled';
const MANUAL_GPS_COORDINATES_STORAGE_KEY = 'manual_gps_coordinates';
const ALL_DETECTIONS_STORAGE_KEY = 'all_scanned_plate_detections';
const RECENT_REGISTRATIONS_STORAGE_KEY = 'recent_matched_plate_registrations';
const INVALID_OCR_DEDUPLICATION_KEY = '__INVALID_OCR_RESULT__';
const ZOOM_STORAGE_KEY = 'camera_zoom_index';
const MATCHED_PLATES_FILE_NAME = 'matriculas_detectadas.csv';
const MATCHED_PLATES_CSV_HEADER = 'MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR';
// Fase 2 (B1/B3): tope del historial de detecciones en memoria y en
// AsyncStorage; las detecciones más antiguas se descartan al añadir.
const ALL_DETECTIONS_MAX_ENTRIES = 500;

const LOCATION_MAX_AGE_MS = 30_000;
const LOCATION_MAX_ACCURACY_METERS = 75;
// A3: intervalo mínimo entre recreaciones del watch de GPS (anti-bucle:
// el temporizador de revalidación llama cada 10 s).
const LOCATION_RESTART_MIN_INTERVAL_MS = 15_000;
const LOCATION_UPDATE_DISTANCE_METERS = 5;
// B4: la lista visible de Cámara muestra como mucho las 50 detecciones
// más recientes; el historial completo sigue en AsyncStorage.
const MAX_VISIBLE_SCANNED_PLATES = 50;
const APP_VERSION = Constants.expoConfig?.version ?? '1.0.0';

const ZOOM_PRESETS = [0.0, 0.2, 0.33, 0.66];
const ZOOM_LABELS = ['1x', '1.5x', '2x', '4x'];

// D4: altura del marco en vertical (focusFrame.height). En apaisado el
// marco mide 120 de ancho x 288 de alto, los mismos 120 x 288 de vertical.
const FOCUS_FRAME_PORTRAIT_HEIGHT = 120;
// D4: top del marco en apaisado antes de medir los elementos reales.
const LANDSCAPE_FRAME_TOP_FALLBACK = 126;

const getMatchedPlatesFile = () => new File(Paths.document, MATCHED_PLATES_FILE_NAME);

// Fase 2 (A8/B2): borrado best-effort de archivos temporales (foto de la
// cámara, captura de view-shot, copia de evidencia en caché). Nunca debe
// romper el flujo si el archivo ya no existe: se ignora el error.
const deleteTempFile = async (uri: string | null | undefined) => {
  if (!uri) return;
  try {
    const file = new File(uri);
    if ((await file.info()).exists) await file.delete();
  } catch (error) {
    console.warn('No se pudo borrar el archivo temporal:', error);
  }
};

type ScanMode = 'manual' | 'video';
type ManualGpsCoordinate = {
  latitude: number;
  longitude: number;
};
type GpsStatus = 'checking' | 'active' | 'permission_denied' | 'services_disabled' | 'waiting' | 'unavailable';

type StandardToastType = 'success' | 'warning' | 'error';

interface StandardToast {
  id: string;
  message: string;
  type: StandardToastType;
}

interface CustomToast {
  id: string;
  message: string;
}

interface ScannedPlateItem {
  plate: string;
  isInRegistry: boolean;
  // Instante de la detección: clave estable (matrícula+timestamp) de la
  // FlatList. Las entradas antiguas sin timestamp usan el índice.
  timestamp?: number;
}

interface StoredDetection {
  plate: string;
  timestamp?: number;
  manual?: boolean;
}

interface NotificationRule {
  plate: string;
  message: string;
  active: boolean;
}

interface DetectionEvidence {
  photoUri: string;
  photoWidth: number;
  photoHeight: number;
  standardMessage: string;
  customMessage: string | null;
  plate: string;
  date: string;
  time: string;
  fileName: string;
  coordinates: string | null;
}

type ImportedPlateStore = Record<string, { fecha?: string; hora?: string }>;

function parseImportedPlateStore(rawValue: string | null): ImportedPlateStore {
  if (!rawValue) return {};

  try {
    const parsed = JSON.parse(rawValue);
    if (Array.isArray(parsed)) {
      return parsed.reduce<ImportedPlateStore>((store, plate) => {
        if (typeof plate === 'string' && plate.trim()) store[plate.trim().toUpperCase()] = {};
        return store;
      }, {});
    }

    if (parsed && typeof parsed === 'object') {
      return Object.keys(parsed).reduce<ImportedPlateStore>((store, plate) => {
        const value = parsed[plate] ?? {};
        store[plate.toUpperCase()] = {
          fecha: typeof value.fecha === 'string' ? value.fecha : '',
          hora: typeof value.hora === 'string' ? value.hora : '',
        };
        return store;
      }, {});
    }
  } catch (error) {
    console.error('Error parsing imported plates:', error);
  }

  return {};
}

function parseStoredDetections(rawValue: string | null): StoredDetection[] {
  if (!rawValue) return [];

  try {
    const parsed = JSON.parse(rawValue);
    if (!Array.isArray(parsed)) return [];

    return parsed.reduce<StoredDetection[]>((entries, entry) => {
      const plate = typeof entry === 'string' ? entry : entry?.plate;
      const timestamp = typeof entry === 'object' && typeof entry?.timestamp === 'number' ? entry.timestamp : undefined;
      const manual = typeof entry === 'object' && entry?.manual === true;
      if (typeof plate === 'string' && plate.trim()) {
        entries.push({
          plate: plate.trim().toUpperCase(),
          timestamp,
          ...(manual ? { manual: true } : {}),
        });
      }
      return entries;
    }, []);
  } catch (error) {
    console.error('Error parsing stored detections:', error);
    return [];
  }
}

function isFreshAccurateLocation(location: Location.LocationObject | null): location is Location.LocationObject {
  if (!location) return false;
  const accuracy = location.coords.accuracy ?? Number.POSITIVE_INFINITY;
  return Date.now() - location.timestamp <= LOCATION_MAX_AGE_MS && accuracy <= LOCATION_MAX_ACCURACY_METERS;
}

// B4: la píldora "ESCANEANDO" y la lista de matrículas se re-renderizaban
// enteras con cada flash y con cada tick de GPS porque vivían dentro del
// render de HomeScreen. Extraídas a componentes memoizados: la píldora
// solo depende de `flashing` y la lista solo de `items`/`onClear`, así un
// cambio de GPS o de flash ya no vuelve a renderizar la otra. Sin cambios
// de aspecto, flash, marco ni lógica: mismos estilos y mismos textos.
const ScanningPill = memo(function ScanningPill({ flashing }: { flashing: boolean }) {
  return (
    <View
      style={[
        styles.videoScanningStatus,
        flashing && { backgroundColor: 'rgba(255, 255, 255, 0.95)' },
      ]}
    >
      <View style={[styles.videoDot, flashing && { backgroundColor: '#FF3B30' }]} />
      <Text style={[styles.videoScanningText, flashing && { color: '#FF3B30' }]}>ESCANEANDO</Text>
    </View>
  );
});

const ScannedPlateRow = memo(function ScannedPlateRow({ item }: { item: ScannedPlateItem }) {
  return (
    <Text style={[styles.plateText, item.isInRegistry && styles.plateTextInRegistry]}>
      {item.plate}
    </Text>
  );
});

const ScannedPlatesList = memo(function ScannedPlatesList({ items, onClear }: { items: ScannedPlateItem[]; onClear: () => void }) {
  return (
    <View style={styles.platesContainer} pointerEvents="box-none">
      <View style={styles.platesHeader}>
        <Text style={styles.platesTitle}>Matrículas Detectadas:</Text>
        {items.length > 0 && (
          <TouchableOpacity onPress={onClear} style={styles.clearCircleButton}>
            <MaterialIcons name="close" size={16} color="white" />
          </TouchableOpacity>
        )}
      </View>
      <FlatList
        style={styles.platesScrollView}
        data={items}
        keyExtractor={(item, index) => `${item.plate}-${item.timestamp ?? index}`}
        renderItem={({ item }) => <ScannedPlateRow item={item} />}
        ListEmptyComponent={<Text style={styles.plateText}>Ninguna matrícula detectada aún.</Text>}
        initialNumToRender={20}
        maxToRenderPerBatch={20}
        windowSize={5}
      />
    </View>
  );
});

export default function HomeScreen() {
  const { showDialog } = useAppDialog();
  const [scannedPlates, setScannedPlates] = useState<ScannedPlateItem[]>([]);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [frameColor, setFrameColor] = useState<'blue' | 'red'>('blue');
  const [importedPlates, setImportedPlates] = useState<ImportedPlateStore>({});
  const [notificationRules, setNotificationRules] = useState<Record<string, NotificationRule>>({});
  const [globalNotificationsActive, setGlobalNotificationsActive] = useState(true);
  const [standardToast, setStandardToast] = useState<StandardToast | null>(null);
  const [customToast, setCustomToast] = useState<CustomToast | null>(null);
  const [zoomIndex, setZoomIndex] = useState(0);
  const [isTorchOn, setIsTorchOn] = useState(false);
  const [gpsStatus, setGpsStatus] = useState<GpsStatus>('checking');
  const [scanMode, setScanMode] = useState<ScanMode>('manual');
  const [isLandscape, setIsLandscape] = useState(false);
  // D4: centros Y medidos de la insignia GPS y del selector MANUAL/VÍDEO.
  const [gpsBadgeCenterY, setGpsBadgeCenterY] = useState<number | null>(null);
  const [modeSelectorCenterY, setModeSelectorCenterY] = useState<number | null>(null);
  const [scanFlash, setScanFlash] = useState(false);
  const [isScreenFocused, setIsScreenFocused] = useState(false);
  const [isAppActive, setIsAppActive] = useState(AppState.currentState === 'active');
  const [scannerSettings, setScannerSettings] = useState<ScannerSettings>(DEFAULT_SCANNER_SETTINGS);
  const [bypassRegistrationsEnabled, setBypassRegistrationsEnabled] = useState(false);
  const [detectionEvidence, setDetectionEvidence] = useState<DetectionEvidence | null>(null);
  const [evidenceImageLoaded, setEvidenceImageLoaded] = useState(false);
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();

  const evidenceWidth = Math.min(windowWidth, windowHeight);
  const evidenceHeight = Math.max(windowWidth, windowHeight);

  const cameraRef = useRef<CameraView>(null);
  const cameraActivationInProgressRef = useRef(false);
  const evidenceViewRef = useRef<View>(null);
  const evidenceCaptureInProgressRef = useRef(false);
  const evidenceCaptureFrameRef = useRef<number | null>(null);
  // A6: cola FIFO de evidencias (una detección en vídeo puede llegar
  // mientras se captura la anterior) y temporizador de la espera de 250 ms.
  const evidenceQueueRef = useRef<DetectionEvidence[]>([]);
  const evidenceCurrentRef = useRef(false);
  const evidenceCaptureTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveDetectionImageRef = useRef(false);
  const bypassRegistrationsRef = useRef(false);
  const manualGpsEnabledRef = useRef(false);
  const manualGpsCoordinatesRef = useRef<ManualGpsCoordinate | null>(null);
  const standardToastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const customToastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scanFlashTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomIndexRef = useRef(0);
  const appState = useRef(AppState.currentState);
  const importedPlatesRef = useRef<ImportedPlateStore>({});
  const notificationRulesRef = useRef<Record<string, NotificationRule>>({});
  const globalNotificationsRef = useRef(true);
  const scanModeRef = useRef<ScanMode>('manual');
  const isLandscapeRef = useRef(false);
  const isScreenFocusedRef = useRef(false);
  const isAppActiveRef = useRef(AppState.currentState === 'active');
  const isProcessingRef = useRef(false);
  const latestLocationRef = useRef<Location.LocationObject | null>(null);
  const locationSubscriptionRef = useRef<Location.LocationSubscription | null>(null);
const isStartingLocationRef = useRef(false);
const locationRestartAtRef = useRef(0);
const videoIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const recentDetectionAtRef = useRef<Map<string, number>>(new Map());
  // Fase 2 (B1/B3): espejo en memoria de all_scanned_plate_detections.
  // Es la fuente para añadir detecciones sin re-leer ni re-serializar
  // todo el historial en cada detección; se invalida al salir de la
  // pestaña (otras pestañas pueden modificarlo mientras tanto).
  const allDetectionsRef = useRef<StoredDetection[] | null>(null);
  // Fase 2 (B6): caché en memoria para las recargas al enfocar: se guarda
  // el contenido crudo leído y solo se escribe estado si cambió.
  const lastImportedPlatesRawRef = useRef<string | null | undefined>(undefined);
  const lastScannedPlatesJsonRef = useRef<string | null>(null);
const scannerSettingsRef = useRef<ScannerSettings>(DEFAULT_SCANNER_SETTINGS);

// Flash local "ESCANEANDO" en vídeo (estado de React, sin Reanimated):
// texto estático entre disparos; en cada foto la píldora pasa de rojo a
// blanco y vuelve (fondo rojo -> blanco, texto y punto blanco -> rojo),
// para que el texto siga legible durante el flash. Las duraciones salen
// del intervalo de vídeo de Ajustes: 0,5 s -> 60+60 ms, 1 s -> 75+75 ms,
// 2 s -> 100+100 ms; siempre <0,5 s y < intervalo. El flash es un cambio
// de estado normal y garantizado que se renderiza, sin worklets.
const triggerScanFlash = () => {
  const intervalSeconds = scannerSettingsRef.current.videoIntervalSeconds;
  const intervalMs = intervalSeconds * 1_000;
  // 0,5 s -> 60 ms, 1 s -> 75 ms, 2 s -> 100 ms por tramo (tope); nunca
  // más del 20 % del intervalo por tramo, así el flash total es <0,5 s
  // y menor que el intervalo configurado.
  const stepMs = intervalSeconds <= 0.5 ? 60 : intervalSeconds <= 1 ? 75 : 100;
  const halfMs = Math.min(stepMs, Math.floor(intervalMs * 0.2));
  if (scanFlashTimeoutRef.current) clearTimeout(scanFlashTimeoutRef.current);
  setScanFlash(true);
  scanFlashTimeoutRef.current = setTimeout(() => setScanFlash(false), halfMs * 2);
};

const resetScanFlash = () => {
  if (scanFlashTimeoutRef.current) clearTimeout(scanFlashTimeoutRef.current);
  scanFlashTimeoutRef.current = null;
  setScanFlash(false);
};

const showStandardToast = (message: string, type: StandardToastType) => {
if (standardToastTimeoutRef.current) clearTimeout(standardToastTimeoutRef.current);
const toastId = Date.now().toString();
setStandardToast({ id: toastId, message, type });
    const duration = Math.round(scannerSettingsRef.current.standardToastDurationSeconds * 1_000);
standardToastTimeoutRef.current = setTimeout(() => setStandardToast(null), duration);
};

const showCustomToast = (message: string) => {
if (customToastTimeoutRef.current) clearTimeout(customToastTimeoutRef.current);
const toastId = `${Date.now()}-custom`;
setCustomToast({ id: toastId, message });
    const duration = Math.round(scannerSettingsRef.current.customToastDurationSeconds * 1_000);
customToastTimeoutRef.current = setTimeout(() => setCustomToast(null), duration);
};

  const persistZoomIndex = async (index: number) => {
    try {
      await AsyncStorage.setItem(ZOOM_STORAGE_KEY, index.toString());
    } catch (error) {
      console.error('Error saving zoom preset:', error);
    }
  };

  const restoreSavedZoom = async () => {
    try {
      const savedZoom = await AsyncStorage.getItem(ZOOM_STORAGE_KEY);
      const parsed = savedZoom === null ? zoomIndexRef.current : Number.parseInt(savedZoom, 10);
      const restoredIndex = !Number.isNaN(parsed) && parsed >= 0 && parsed < ZOOM_PRESETS.length ? parsed : 0;

      zoomIndexRef.current = restoredIndex;
      setZoomIndex(restoredIndex);
    } catch (error) {
      console.error('Error loading saved zoom:', error);
    }
  };

  const stopLocationTracking = () => {
    locationSubscriptionRef.current?.remove();
    locationSubscriptionRef.current = null;
  };

  const pauseCameraPreview = async () => {
    setCameraReady(false);
    try {
      await cameraRef.current?.pausePreview();
    } catch (error) {
      console.warn('Error pausing camera preview:', error);
    }
  };

  const resumeCameraPreview = async () => {
    try {
      if (!cameraRef.current) return;
      await cameraRef.current.resumePreview();
      if (isAppActiveRef.current && isScreenFocusedRef.current) setCameraReady(true);
    } catch (error) {
      console.warn('Error resuming camera preview:', error);
      setCameraReady(false);
    }
  };

  const acceptLocation = (location: Location.LocationObject) => {
    latestLocationRef.current = location;
    setGpsStatus(isFreshAccurateLocation(location) ? 'active' : 'waiting');
  };

  const ensureLocationTracking = async () => {
    if (Platform.OS === 'web') {
      setGpsStatus('unavailable');
      return;
    }
    if (isStartingLocationRef.current || locationSubscriptionRef.current) return;

    isStartingLocationRef.current = true;
    setGpsStatus('checking');

    try {
      let permission = await Location.getForegroundPermissionsAsync();
      if (permission.status !== 'granted') permission = await Location.requestForegroundPermissionsAsync();
      if (permission.status !== 'granted') {
        latestLocationRef.current = null;
        setGpsStatus('permission_denied');
        return;
      }

      const servicesEnabled = await Location.hasServicesEnabledAsync();
      if (!servicesEnabled) {
        latestLocationRef.current = null;
        stopLocationTracking();
        setGpsStatus('services_disabled');
        return;
      }

      setGpsStatus('waiting');
      const lastKnown = await Location.getLastKnownPositionAsync({
        maxAge: LOCATION_MAX_AGE_MS,
        requiredAccuracy: LOCATION_MAX_ACCURACY_METERS,
      });
      if (lastKnown) acceptLocation(lastKnown);

      locationSubscriptionRef.current = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.High,
          timeInterval: scannerSettingsRef.current.gpsUpdateIntervalSeconds * 1_000,
          distanceInterval: LOCATION_UPDATE_DISTANCE_METERS,
          mayShowUserSettingsDialog: true,
        },
        acceptLocation,
        (error) => {
          console.error('[OCR][GPS] Error del watch de posición:', error);
          setGpsStatus('unavailable');
        },
      );
    } catch (error) {
      console.error('Error starting location tracking:', error);
      setGpsStatus('unavailable');
    } finally {
      isStartingLocationRef.current = false;
    }
  };

  const refreshLocationService = async () => {
    if (Platform.OS === 'web') {
      setGpsStatus('unavailable');
      return;
    }

    try {
      const permission = await Location.getForegroundPermissionsAsync();
      if (permission.status !== 'granted') {
        latestLocationRef.current = null;
        stopLocationTracking();
        setGpsStatus('permission_denied');
        return;
      }

      const servicesEnabled = await Location.hasServicesEnabledAsync();
      if (!servicesEnabled) {
        latestLocationRef.current = null;
        stopLocationTracking();
        setGpsStatus('services_disabled');
        return;
      }

      if (!locationSubscriptionRef.current) {
        void ensureLocationTracking();
        return;
      }

      // A3: con suscripción activa pero posición obsoleta, el watch está
      // roto y quedarse esperando deja el GPS en "no disponible": detener
      // y recrear la suscripción. Guarda anti-bucle: como mucho una
      // recreación cada LOCATION_RESTART_MIN_INTERVAL_MS.
      if (!isFreshAccurateLocation(latestLocationRef.current)) {
        const now = Date.now();
        if (now - locationRestartAtRef.current < LOCATION_RESTART_MIN_INTERVAL_MS) return;
        locationRestartAtRef.current = now;
        console.warn('[OCR][GPS] Posición obsoleta con suscripción activa: recreando el watch.');
        stopLocationTracking();
        void ensureLocationTracking();
      }
    } catch (error) {
      console.error('Error refreshing location service:', error);
      setGpsStatus('unavailable');
    }
  };

  const getFreshLocationForRegistration = async () => {
    // El watch ya mantiene la posición en caché: usarla directamente si
    // sigue fresca, sin pagar 2 round-trips al bridge en cada detección.
    const cached = latestLocationRef.current;
    if (isFreshAccurateLocation(cached)) return cached;

    await refreshLocationService();
    const location = latestLocationRef.current;
    if (isFreshAccurateLocation(location)) return location;

    setGpsStatus('waiting');
    return null;
  };

  const loadNotificationSettings = async () => {
    try {
      const storedRules = await AsyncStorage.getItem(NOTIFICATION_RULES_STORAGE_KEY);
      if (storedRules) {
        // Fase 2 (B6): no re-escribir el estado si las reglas no cambiaron.
        const parsedRules = JSON.parse(storedRules);
        if (JSON.stringify(parsedRules) !== JSON.stringify(notificationRulesRef.current)) setNotificationRules(parsedRules);
      }

      const storedGlobal = await AsyncStorage.getItem(GLOBAL_NOTIFICATIONS_KEY);
      if (storedGlobal !== null) {
        const parsedGlobal = JSON.parse(storedGlobal);
        if (parsedGlobal !== globalNotificationsRef.current) setGlobalNotificationsActive(parsedGlobal);
      }
    } catch (error) {
      console.error('Error loading notification settings:', error);
    }
  };

  const loadOperationalSettings = async () => {
    const settings = await loadScannerSettings();
    // Fase 2 (B6): el ref se actualiza siempre, el estado solo si cambió.
    const changed = JSON.stringify(settings) !== JSON.stringify(scannerSettingsRef.current);
    scannerSettingsRef.current = settings;
    if (changed) setScannerSettings(settings);
  };

  const loadSaveDetectionImageSetting = async () => {
    try {
      const stored = await AsyncStorage.getItem(SAVE_DETECTION_IMAGE_STORAGE_KEY);
      const enabled = stored === 'true';
      saveDetectionImageRef.current = enabled;
    } catch (error) {
      console.error('Error loading image saving setting:', error);
    }
  };

  const loadBypassRegistrationsSetting = async () => {
    try {
      const stored = await AsyncStorage.getItem(BYPASS_REGISTRATIONS_STORAGE_KEY);
      const enabled = stored === 'true';
      // Fase 2 (B6): no re-escribir el estado si el valor no cambió.
      const changed = enabled !== bypassRegistrationsRef.current;
      bypassRegistrationsRef.current = enabled;
      if (changed) setBypassRegistrationsEnabled(enabled);
    } catch (error) {
      console.error('Error loading bypass registrations setting:', error);
    }
  };

  const loadDetectionSoundSetting = async () => {
    try {
      const stored = await AsyncStorage.getItem(DETECTION_SOUND_STORAGE_KEY);
      const enabled = stored === 'true';
      setDetectionSoundEnabled(enabled);
    } catch (error) {
      console.error('Error loading detection sound setting:', error);
    }
  };

  const loadManualGpsSetting = async () => {
    try {
      const enabled = (await AsyncStorage.getItem(MANUAL_GPS_ENABLED_STORAGE_KEY)) === 'true';
      const storedCoordinates = await AsyncStorage.getItem(
        MANUAL_GPS_COORDINATES_STORAGE_KEY,
      );

      let coordinates: ManualGpsCoordinate | null = null;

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

      manualGpsCoordinatesRef.current = coordinates;
      manualGpsEnabledRef.current = enabled && coordinates !== null;
    } catch (error) {
      console.error('Error loading manual GPS setting:', error);
      manualGpsEnabledRef.current = false;
      manualGpsCoordinatesRef.current = null;
    }
  };

  const getRegistrationLocation = async (): Promise<Location.LocationObject | null> => {
    if (manualGpsEnabledRef.current && manualGpsCoordinatesRef.current) {
      const { latitude, longitude } = manualGpsCoordinatesRef.current;

      return {
        coords: {
          latitude,
          longitude,
          altitude: null,
          accuracy: null,
          altitudeAccuracy: null,
          heading: null,
          speed: null,
        },
        timestamp: Date.now(),
      } as Location.LocationObject;
    }

    return getFreshLocationForRegistration();
  };

  const dequeueDetectionEvidence = () => {
    if (evidenceCaptureInProgressRef.current || evidenceCurrentRef.current) return;
    const next = evidenceQueueRef.current.shift();
    if (!next) return;
    evidenceCurrentRef.current = true;
    setEvidenceImageLoaded(false);
    setDetectionEvidence(next);
  };

  const scheduleDetectionEvidence = async (
    photoUri: string,
    photoWidth: number,
    photoHeight: number,
    standardMessage: string,
    customMessage: string | null,
    plate: string,
    location: Location.LocationObject | null,
  ) => {
    if (!saveDetectionImageRef.current || Platform.OS === 'web') return;

    try {
      const permission = await MediaLibrary.getPermissionsAsync(true, ['photo']);
      let permissionGranted = permission.status === 'granted';

      if (!permissionGranted) {
        const requested = await MediaLibrary.requestPermissionsAsync(true, ['photo']);
        permissionGranted = requested.status === 'granted';
      }

      if (!permissionGranted) {
        console.warn('Permiso para guardar imágenes no concedido.');
        return;
      }

      const now = new Date();
      const coordinates = location
        ? `${location.coords.latitude}, ${location.coords.longitude}`
        : null;

      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, '0');
      const day = String(now.getDate()).padStart(2, '0');
      const hours = String(now.getHours()).padStart(2, '0');
      const minutes = String(now.getMinutes()).padStart(2, '0');
      const seconds = String(now.getSeconds()).padStart(2, '0');

      const timestamp = `${year}${month}${day}${hours}${minutes}${seconds}`;
      const fileName = `OCRMatriculas-${plate}-${timestamp}.jpg`;

      // A6: encolar la evidencia; si no hay ninguna en curso se muestra
      // ya, si no espera su turno en la cola FIFO.
      evidenceQueueRef.current.push({
        photoUri,
        photoWidth,
        photoHeight,
        standardMessage,
        customMessage,
        plate,
        date: now.toLocaleDateString('es-ES'),
        time: now.toLocaleTimeString('es-ES', { hour12: false }),
        fileName,
        coordinates,
      });
      dequeueDetectionEvidence();
    } catch (error) {
      console.error('Error preparando evidencia de detección:', error);
    }
  };

  const loadRecentDetections = async () => {
    try {
      const rawValue = await AsyncStorage.getItem(RECENT_REGISTRATIONS_STORAGE_KEY);
      const stored = rawValue ? JSON.parse(rawValue) : {};
      const timestamps = new Map<string, number>(
        stored && typeof stored === 'object'
          ? Object.entries(stored).filter((entry): entry is [string, number] => typeof entry[1] === 'number')
          : [],
      );
      const knownDetections = await readAllDetectedPlates();
      knownDetections.forEach((entry) => {
        if (entry.timestamp) timestamps.set(entry.plate, entry.timestamp);
      });
      recentDetectionAtRef.current = timestamps;
    } catch (error) {
      console.error('Error loading recent detections:', error);
    }
  };

  const loadImportedPlates = async () => {
    const rawValue = await AsyncStorage.getItem(IMPORTED_PLATES_STORAGE_KEY);
    // Fase 2 (B6): si el contenido crudo no cambió, no re-parsear ni
    // re-escribir el estado. El evento imported-plates-updated ya
    // recarga al importar, así que el cambio se detecta igual.
    if (rawValue === lastImportedPlatesRawRef.current) return;
    lastImportedPlatesRawRef.current = rawValue;
    setImportedPlates(parseImportedPlateStore(rawValue));
  };

  const readAllDetectedPlates = async (): Promise<StoredDetection[]> => {
    // Fase 2 (B1/B3): si el espejo en memoria está cargado, usarlo sin
    // tocar AsyncStorage; si no, leer una vez y poblarlo.
    if (allDetectionsRef.current !== null) return [...allDetectionsRef.current];

    const rawStored = await AsyncStorage.getItem(ALL_DETECTIONS_STORAGE_KEY);

    // Si la clave existe, incluso aunque contenga [], respetamos ese estado.
    // Esto permite que la X de la pantalla principal vacíe la lista sin
    // que el CSV vuelva a rellenarla al recuperar el foco.
    if (rawStored !== null) {
      const parsed = parseStoredDetections(rawStored);
      allDetectionsRef.current = parsed;
      return [...parsed];
    }

    try {
      const legacyFile = getMatchedPlatesFile();
      if (!(await legacyFile.info()).exists) {
        allDetectionsRef.current = [];
        return [];
      }
      const migrated = (await legacyFile.text())
        .split('\n')
        .filter(Boolean)
        .slice(1)
        .map((line) => line.split(',')[0]?.trim().toUpperCase())
        .filter((plate): plate is string => Boolean(plate))
        .map((plate) => ({ plate }));
      allDetectionsRef.current = migrated;
      if (migrated.length > 0) await AsyncStorage.setItem(ALL_DETECTIONS_STORAGE_KEY, JSON.stringify(migrated));
      return [...migrated];
    } catch (error) {
      console.error('Error migrating detection history:', error);
      allDetectionsRef.current = [];
      return [];
    }
  };

  const loadScannedPlates = async () => {
    try {
      const allDetections = await readAllDetectedPlates();
      const importedStore = parseImportedPlateStore(await AsyncStorage.getItem(IMPORTED_PLATES_STORAGE_KEY));
      const nextPlates = allDetections
        .map(({ plate, timestamp }) => ({ plate, isInRegistry: plate in importedStore, timestamp }))
        .reverse()
        .slice(0, MAX_VISIBLE_SCANNED_PLATES);
      // Fase 2 (B6): no re-escribir el estado si la lista no cambió.
      const nextJson = JSON.stringify(nextPlates);
      if (nextJson === lastScannedPlatesJsonRef.current) return;
      lastScannedPlatesJsonRef.current = nextJson;
      setScannedPlates(nextPlates);
    } catch (error) {
      console.error('Error loading scanned plates:', error);
    }
  };

  useEffect(() => {
    const subscription = DeviceEventEmitter.addListener(
      "imported-plates-updated",
      () => {
        void loadImportedPlates();
        void loadScannedPlates();
      },
    );

    return () => subscription.remove();
  }, []);

  // useCallback: referencia estable para que ScannedPlatesList (memo) no se
  // re-renderice con cada tick de GPS o flash de HomeScreen.
  const clearScannedPlates = useCallback(async () => {
    allDetectionsRef.current = [];
    lastScannedPlatesJsonRef.current = '[]';
    await AsyncStorage.setItem(ALL_DETECTIONS_STORAGE_KEY, JSON.stringify([]));
    setScannedPlates([]);
  }, []);

  const handleClearScannedPlates = useCallback(() => {
    void clearScannedPlates();
  }, [clearScannedPlates]);

// Fase 2 (B1/B3): persistencia fire-and-forget del historial en memoria.
// Se llama tras mostrar el toast+sonido; si falla, el historial en
// memoria sigue intacto y se reintentará en la siguiente detección.
const persistAllDetections = () => {
  const entries = allDetectionsRef.current ?? [];
  void AsyncStorage.setItem(ALL_DETECTIONS_STORAGE_KEY, JSON.stringify(entries)).catch((error) => {
    console.error('Error guardando historial de detecciones:', error);
  });
};

const saveDetectionForMainList = async (plate: string) => {
    if (bypassRegistrationsRef.current) {
      setScannedPlates((current) => [
        { plate, isInRegistry: plate in importedPlatesRef.current, timestamp: Date.now() },
        ...current,
      ].slice(0, MAX_VISIBLE_SCANNED_PLATES));
      return;
    }

    try {
      // El espejo en memoria evita re-leer AsyncStorage por detección; en
      // el primer uso se puebla desde el almacenamiento (o la migración
      // del CSV). Solo se añade la línea y se capan las 500 últimas.
      const entries = await readAllDetectedPlates();
      const now = Date.now();
      const nextEntries = [...entries, { plate, timestamp: now }].slice(-ALL_DETECTIONS_MAX_ENTRIES);
      allDetectionsRef.current = nextEntries;
      const nextPlates = nextEntries
        .map((entry) => ({ plate: entry.plate, isInRegistry: entry.plate in importedPlatesRef.current, timestamp: entry.timestamp }))
        .reverse()
        .slice(0, MAX_VISIBLE_SCANNED_PLATES);
      // Fase 2 (B6): mantener la caché de enfoque al día para que la
      // recarga al volver no re-escriba la misma lista.
      lastScannedPlatesJsonRef.current = JSON.stringify(nextPlates);
      setScannedPlates(nextPlates);
      persistAllDetections();
    } catch (error) {
      // Fire-and-forget: un fallo guardando el historial no cambia el
      // toast de detección ya mostrado (A4); se reintentará en la
      // siguiente detección con el espejo en memoria intacto.
      console.error('Error guardando detección en la lista principal:', error);
    }
};

  const saveMatchedPlateWithLocation = async (plate: string, location: Location.LocationObject | null) => {
    const matchedFile = getMatchedPlatesFile();
    const now = new Date();
    const date = now.toLocaleDateString('es-ES');
    const time = now.toLocaleTimeString('es-ES', { hour12: false });
    // A2: una detección confirmada en registro nunca se pierde por falta
    // de GPS: sin posición válida se guarda la fila con coordenadas vacías.
    if (!location) {
      console.warn('[OCR][GPS] Detección en registro sin GPS válido: se guarda sin coordenadas.', plate);
    }
    const coordinates = location ? `${location.coords.latitude},${location.coords.longitude}` : '';
    const entry = `${plate},${date},${time},"${coordinates}",OK\n`;

    // Fase 2 (B1): append en vez de reescribir el CSV completo. La
    // cabecera solo se escribe si el archivo no existe o está vacío;
    // las filas existentes ya no se leen ni se renormalizan en cada
    // detección. El formato de cada línea no cambia.
    const info = await matchedFile.info();
    if (!info.exists) {
      await matchedFile.create();
      await matchedFile.write(`${MATCHED_PLATES_CSV_HEADER}\n${entry}`);
    } else if (typeof info.size === 'number' && info.size === 0) {
      await matchedFile.write(`${MATCHED_PLATES_CSV_HEADER}\n${entry}`);
    } else {
      await matchedFile.write(entry, { append: true });
    }
  };

  // Fase 2 (B3): la persistencia del dedup es fire-and-forget y purga
  // las entradas más antiguas que la ventana de duplicados, para que
  // el JSON de recent_matched_plate_registrations no crezca sin límite.
  const persistRecentDetections = () => {
    const now = Date.now();
    const windowMs = scannerSettingsRef.current.duplicateWindowSeconds * 1_000;
    for (const [key, timestamp] of recentDetectionAtRef.current) {
      if (now - timestamp >= windowMs) recentDetectionAtRef.current.delete(key);
    }
    void AsyncStorage.setItem(
      RECENT_REGISTRATIONS_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(recentDetectionAtRef.current.entries())),
    ).catch((error) => {
      console.error('Error guardando detecciones recientes:', error);
    });
  };

  const isRecentlyDetected = (key: string) => {
    const lastDetectedAt = recentDetectionAtRef.current.get(key);
    return lastDetectedAt !== undefined && Date.now() - lastDetectedAt < scannerSettingsRef.current.duplicateWindowSeconds * 1_000;
  };

  // Síncrono en memoria: el aviso (toast+sonido) ya no espera a
  // AsyncStorage; la escritura va en fire-and-forget dentro de
  // persistRecentDetections. Devuelve false si es un duplicado.
  const registerNewDetection = (key: string): boolean => {
    if (isRecentlyDetected(key)) return false;
    recentDetectionAtRef.current.set(key, Date.now());
    persistRecentDetections();
    return true;
  };

  const processCurrentFrame = async (automatic: boolean) => {
    if (isProcessingRef.current || !isAppActiveRef.current || !cameraRef.current || !cameraReady) return;
    // Manual (ESCANEAR): subir el volumen multimedia al empezar el escaneo.
    // En vídeo ya está subido desde la entrada en ese modo.
    if (!automatic) ensureDetectionVolumeBoosted();

    isProcessingRef.current = true;
    // Foto temporal de la cámara (A8/B2): se borra siempre al terminar
    // este procesado, una vez hecho el OCR. Si la detección necesita
    // evidencia, antes se copia a caché y la evidencia usa la copia; el
    // original se borra igual. Si la copia falla, la evidencia usa el
    // original y es el efecto de evidencia quien lo borra al guardar.
    let tempPhotoUri: string | null = null;
    let evidencePhotoUri: string | null = null;
    let evidenceNeedsOriginal = false;
    try {
      const photo = await cameraRef.current.takePictureAsync({
        quality: 0.85,
        base64: false,
        exif: false,
        skipProcessing: true,
        shutterSound: false,
      });

if (!photo.uri) {
        if (registerNewDetection(INVALID_OCR_DEDUPLICATION_KEY)) {
          showStandardToast('No se detectó matrícula válida', 'error');
          playDetectionSound('error');
        }
return;
}

      tempPhotoUri = photo.uri;

      // Cada foto: sonido de escaneo por su canal propio (precargado,
      // sin throttle de detección y sin bloquear el OCR). Fire-and-forget,
      // en manual y en vídeo, antes del OCR.
      playScanSound();

      // Vídeo: flash local en la píldora "ESCANEANDO" en cada foto. Fire-and-forget:
      // setState + temporizador, sin await y sin bloquear la detección.
      if (automatic && scanModeRef.current === 'video') triggerScanFlash();

      const result = await TextRecognition.recognize(photo.uri);
      if (!isAppActiveRef.current || !isScreenFocusedRef.current || (automatic && scanModeRef.current !== 'video')) return;

      const candidate = extractSpanishPlateFromOcr(result);
      if (!candidate) {
        if (registerNewDetection(INVALID_OCR_DEDUPLICATION_KEY)) {
          showStandardToast('No se detectó matrícula válida', 'error');
          playDetectionSound('error');
        }
        return;
      }

      const detectedPlate = candidate.plate;
      // A4: la persistencia tras una detección válida tiene su propio catch
      // (abajo): un fallo guardando no es un OCR inválido, así que no
      // muestra su toast ni consume su deduplicación de 60 s.
      let detectionToastShown = false;
      try {
      if (!registerNewDetection(detectedPlate)) return;
      if (recentDetectionAtRef.current.delete(INVALID_OCR_DEDUPLICATION_KEY)) {
        persistRecentDetections();
      }
      const rule = notificationRulesRef.current[detectedPlate];
      const hasCustomAlert = Boolean(globalNotificationsRef.current && rule?.active && rule.message);
      const showCustomAlert = (locationSaved = false) => {
        const suffix = locationSaved ? '' : '';
        showCustomToast(`🔔 ${rule?.message}${suffix}`);
      };

      if (!(detectedPlate in importedPlatesRef.current)) {
        showStandardToast(`${detectedPlate} sin registro`, 'success');
        detectionToastShown = true;
        if (hasCustomAlert) {
          showCustomAlert();
          playDetectionSound('alert');
        } else {
          // Solo sin registro y sin alerta personalizada: la alerta
          // (registro o personalizada) siempre tiene prioridad.
          playDetectionSound('nodetect');
        }
        // Fase 2 (B1/B3): el historial se guarda DESPUÉS del toast+sonido,
        // en fire-and-forget; el aviso ya no espera al I/O.
        void saveDetectionForMainList(detectedPlate);
        return;
      }

      setFrameColor('red');
      if (Platform.OS !== 'web') void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      setTimeout(() => setFrameColor('blue'), 500);

      // Toast y sonido ANTES del GPS y del CSV: el aviso no espera al I/O
      // más lento. El guardado en registro sigue después, sin cambios.
      const standardMessage = `¡${detectedPlate} está en el registro!`;
      const customMessage = hasCustomAlert ? `🔔 ${rule?.message}` : null;

      showStandardToast(standardMessage, 'warning');
      detectionToastShown = true;
      playDetectionSound('alert');

      if (hasCustomAlert) {
        showCustomToast(customMessage!);
      }

      // Fase 2 (B1/B3): historial tras el toast+sonido, fire-and-forget.
      void saveDetectionForMainList(detectedPlate);

      const location = await getRegistrationLocation();

      if (!bypassRegistrationsRef.current) {
        await saveMatchedPlateWithLocation(detectedPlate, location);
      }

      // Copia de la foto para la evidencia antes de borrar el original:
      // la evidencia se captura de forma asíncrona después del OCR, así
      // que necesita su propia copia en caché. Si la copia falla, la
      // evidencia usa el original y el efecto de evidencia lo borra.
      if (saveDetectionImageRef.current && Platform.OS !== 'web') {
        try {
          const evidenceSrc = new File(
            Paths.cache,
            `evidence-src-${detectedPlate}-${Date.now()}.jpg`,
          );
          new File(photo.uri).copy(evidenceSrc);
          evidencePhotoUri = evidenceSrc.uri;
        } catch (error) {
          console.warn('No se pudo copiar la foto para la evidencia; se usa el original:', error);
          evidencePhotoUri = null;
          evidenceNeedsOriginal = true;
        }
      }

      void scheduleDetectionEvidence(
        evidencePhotoUri ?? photo.uri,
        photo.width,
        photo.height,
        standardMessage,
        customMessage,
        detectedPlate,
        location,
      );
      } catch (error) {
        // A4: fallo de persistencia tras detección válida (lista principal,
        // deduplicación o CSV): la detección es correcta, así que no se
        // toca el toast de OCR inválido ni su deduplicación. Si el toast
        // de detección ya se mostró, se deja tal cual; si no, se avisa
        // con el mensaje de guardado.
        console.error('Error guardando detección válida:', error);
        if (!detectionToastShown) {
          showStandardToast('Detección correcta pero no se pudo guardar', 'error');
        }
      }
} catch (error) {
console.error('Error during scan:', error);
      if (registerNewDetection(INVALID_OCR_DEDUPLICATION_KEY)) {
        showStandardToast('No se detectó matrícula válida', 'error');
        playDetectionSound('error');
      }
    } finally {
      isProcessingRef.current = false;
      // Manual: restaurar el volumen tras el escaneo (con temporizador en
      // segundo plano, sin esperar al audio). En vídeo el volumen se
      // mantiene subido hasta salir de ese modo.
      if (!automatic) scheduleDetectionVolumeRestore();
      // Borrar la foto temporal de la cámara tras el OCR. La evidencia,
      // si la hay, ya tiene su copia en caché; si la copia falló, el
      // original lo borra el efecto de evidencia al guardar.
      if (tempPhotoUri && !evidenceNeedsOriginal) void deleteTempFile(tempPhotoUri);
    }
  };

  useEffect(() => {
    if (!detectionEvidence || !evidenceImageLoaded) return;
    if (evidenceCaptureInProgressRef.current) return;

    evidenceCaptureInProgressRef.current = true;

    let firstFrame: number | null = null;
    let secondFrame: number | null = null;

    firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(async () => {
        await new Promise<void>((resolve) => {
          evidenceCaptureTimeoutRef.current = setTimeout(resolve, 250);
        });
        evidenceCaptureTimeoutRef.current = null;

        // Temporales de la evidencia: se borran en el finally, tanto si
        // el guardado en galería va bien como si falla.
        let capturedUri: string | null = null;
        let evidenceFile: File | null = null;
        try {
          if (!evidenceViewRef.current) return;

          capturedUri = await captureRef(evidenceViewRef.current, {
            format: 'jpg',
            quality: 0.50,
            result: 'tmpfile',
          });

          if (!detectionEvidence.fileName) {
            throw new Error('No se pudo determinar el nombre de la evidencia.');
          }

          evidenceFile = new File(Paths.cache, detectionEvidence.fileName);
          new File(capturedUri).copy(evidenceFile);

          await MediaLibrary.createAssetAsync(evidenceFile.uri);
        } catch (error) {
          console.error('Error guardando evidencia de detección:', error);
        } finally {
          // La evidencia ya está en la galería (o falló): borrar la
          // captura de view-shot, la copia en caché y la foto de origen
          // (copia de evidencia o, si la copia falló, el original de la
          // cámara). createAssetAsync ya copió el archivo a la galería.
          await deleteTempFile(capturedUri);
          await deleteTempFile(evidenceFile?.uri);
          await deleteTempFile(detectionEvidence.photoUri);
          setDetectionEvidence(null);
          setEvidenceImageLoaded(false);
          evidenceCaptureInProgressRef.current = false;
          evidenceCaptureFrameRef.current = null;
          evidenceCurrentRef.current = false;
          dequeueDetectionEvidence();
        }
      });

      evidenceCaptureFrameRef.current = secondFrame;
    });

    evidenceCaptureFrameRef.current = firstFrame;

    return () => {
      if (firstFrame !== null) cancelAnimationFrame(firstFrame);
      if (secondFrame !== null) cancelAnimationFrame(secondFrame);
      // A6: limpiar el temporizador de 250 ms y resetear el ref en curso,
      // para que una captura cancelada no bloquee las siguientes.
      if (evidenceCaptureTimeoutRef.current) {
        clearTimeout(evidenceCaptureTimeoutRef.current);
        evidenceCaptureTimeoutRef.current = null;
      }
      evidenceCaptureInProgressRef.current = false;
    };
  }, [detectionEvidence, evidenceImageLoaded]);

  useEffect(() => {
    void restoreSavedZoom();

    const subscription = AppState.addEventListener('change', (nextAppState: AppStateStatus) => {
      const wasActive = appState.current === 'active';
      const isReturningToActive = nextAppState === 'active' && appState.current !== 'active';

      if (wasActive && /inactive|background/.test(nextAppState)) {
        isAppActiveRef.current = false;
        setIsAppActive(false);
        setCameraEnabled(false);
        setCameraReady(false);
        setIsTorchOn(false);
        void persistZoomIndex(zoomIndexRef.current);
        void pauseCameraPreview();
        stopLocationTracking();
        releaseScanSound(); // ir a segundo plano: liberar el scan precargado
        endVideoVolumeSession(); // ir a segundo plano: restaurar el volumen
      }

      if (isReturningToActive) {
        isAppActiveRef.current = true;
        setIsAppActive(true);
        void restoreSavedZoom();
        void resumeCameraPreview();
        // Volver de un intent (p. ej. importar CSV) pierde los ajustes en
        // memoria: recargarlos como al enfocar Cámara.
        void loadDetectionSoundSetting();
        void loadBypassRegistrationsSetting();
        void loadOperationalSettings();
        void loadNotificationSettings();
        preloadScanSound();
        if (isScreenFocusedRef.current) void ensureLocationTracking();
      }

      appState.current = nextAppState;
    });

    return () => subscription.remove();
  }, []);

  useEffect(() => {
    zoomIndexRef.current = zoomIndex;
  }, [zoomIndex]);

  useEffect(() => {
    importedPlatesRef.current = importedPlates;
  }, [importedPlates]);

  useEffect(() => {
    notificationRulesRef.current = notificationRules;
  }, [notificationRules]);

  useEffect(() => {
    globalNotificationsRef.current = globalNotificationsActive;
  }, [globalNotificationsActive]);

  useEffect(() => {
    scanModeRef.current = scanMode;
  }, [scanMode]);

  useEffect(() => {
    scannerSettingsRef.current = scannerSettings;
  }, [scannerSettings]);

  // Limpieza del temporizador del flash "ESCANEANDO" al desmontar el componente.
  useEffect(() => () => {
    if (scanFlashTimeoutRef.current) clearTimeout(scanFlashTimeoutRef.current);
  }, []);

  // Fase 2 (B6): al enfocar se revalidan los datos, pero cada loader es
  // no-op si su fuente no cambió (caché en memoria + comparar antes de
  // escribir estado), en vez de re-parsear y re-renderizar siempre. Los
  // cambios por importación llegan por imported-plates-updated.
  useFocusEffect(
    useCallback(() => {
      isScreenFocusedRef.current = true;
      setIsScreenFocused(true);
      setCameraEnabled(false);
      setCameraReady(false);
      setIsTorchOn(false);

      void loadNotificationSettings();
      void loadOperationalSettings();
      void loadSaveDetectionImageSetting();
      void loadBypassRegistrationsSetting();
      void loadDetectionSoundSetting().then(() => preloadScanSound());
      void loadManualGpsSetting();
      void loadRecentDetections();
      void loadImportedPlates();
      void loadScannedPlates();

      return () => {
        isScreenFocusedRef.current = false;
        setIsScreenFocused(false);
        setCameraEnabled(false);
        setCameraReady(false);
        setIsTorchOn(false);
        // Fase 2 (B1): invalidar el espejo en memoria del historial; otras
        // pestañas (Registros) pueden modificarlo mientras Cámara no está
        // enfocada y se re-lee al volver a enfocar.
        allDetectionsRef.current = null;
        releaseScanSound(); // salir de Cámara: liberar el scan precargado
        endVideoVolumeSession(); // salir de Cámara: restaurar el volumen
      };
    }, []),
  );

  useEffect(() => {
    if (!isScreenFocused) {
      stopLocationTracking();
      return;
    }

    void ensureLocationTracking();
    // Solo revalidar si no hay suscripción o la posición ya no es fresca:
    // con el watch activo y posición reciente no hay nada que comprobar.
    const statusTimer = setInterval(() => {
      if (!locationSubscriptionRef.current || !isFreshAccurateLocation(latestLocationRef.current)) void refreshLocationService();
    }, 10_000);
    return () => {
      clearInterval(statusTimer);
      stopLocationTracking();
    };
  }, [isScreenFocused, scannerSettings.gpsUpdateIntervalSeconds]);

  useEffect(() => {
    if (videoIntervalRef.current) {
      clearInterval(videoIntervalRef.current);
      videoIntervalRef.current = null;
    }

    if (scanMode !== 'video' || !isScreenFocused || !isAppActive || !cameraReady) return;

    beginVideoVolumeSession(); // entrar en vídeo: subir el volumen y mantenerlo
    const scanFrame = () => void processCurrentFrame(true);
    scanFrame();
    videoIntervalRef.current = setInterval(scanFrame, scannerSettings.videoIntervalSeconds * 1_000);

    return () => {
      if (videoIntervalRef.current) clearInterval(videoIntervalRef.current);
      videoIntervalRef.current = null;
      resetScanFlash(); // salir de vídeo / cambio de intervalo: píldora a rojo/blanco normal
    };
  }, [scanMode, isScreenFocused, isAppActive, cameraReady, scannerSettings.videoIntervalSeconds]);

  // Rotación solo del marco: la app sigue bloqueada en portrait
  // (app.config.ts no cambia); el giro físico se detecta con el sensor
  // DeviceMotion. Solo suscrito con Cámara enfocada y app activa.
  useEffect(() => {
    if (!isScreenFocused || !isAppActive || Platform.OS === 'web') return;
    let subscription: ReturnType<typeof DeviceMotion.addListener> | null = null;
    let cancelled = false;
    void (async () => {
      try {
        if (!(await DeviceMotion.isAvailableAsync())) return;
        if (cancelled) return;
        DeviceMotion.setUpdateInterval(250); // >= 200 ms (límite Android 12+)
        subscription = DeviceMotion.addListener(({ rotation }) => {
          const gamma = rotation ? rotation.gamma : null;
          if (typeof gamma !== 'number' || Number.isNaN(gamma)) return;
          const absGammaDeg = Math.abs((gamma * 180) / Math.PI); // gamma viene en radianes
          // Histéresis: entrar en apaisado a > 60°, salir a < 30° (sin parpadeo en el umbral)
          if (!isLandscapeRef.current && absGammaDeg > 60) {
            isLandscapeRef.current = true;
            setIsLandscape(true);
          } else if (isLandscapeRef.current && absGammaDeg < 30) {
            isLandscapeRef.current = false;
            setIsLandscape(false);
          }
        });
      } catch (error) {
        console.error('Error suscribiendo DeviceMotion:', error);
      }
    })();
    return () => {
      cancelled = true;
      subscription?.remove();
    };
  }, [isScreenFocused, isAppActive]);

  const handleActivateCamera = async () => {
    if (cameraActivationInProgressRef.current) return;
    if (!isScreenFocusedRef.current || !isAppActiveRef.current) return;

    cameraActivationInProgressRef.current = true;

    try {
      let permission = await Camera.getCameraPermissionsAsync();

      if (permission.status !== 'granted') {
        permission = await Camera.requestCameraPermissionsAsync();
      }

      if (permission.status !== 'granted') {
        showDialog({
          title: 'Permiso de cámara',
          message: 'Es necesario permitir el acceso a la cámara para escanear matrículas.',
          type: "warning",
        });
        return;
      }

      if (isScreenFocusedRef.current && isAppActiveRef.current) {
        setCameraReady(false);
        setCameraEnabled(true);
      }
    } catch (error) {
      console.error('Error activando la cámara:', error);
      showDialog({
        title: 'Cámara',
        message: 'No se pudo activar la cámara. Comprueba los permisos del dispositivo.',
        type: "error",
      });
    } finally {
      cameraActivationInProgressRef.current = false;
    }
  };

  const handleZoomPreset = () => {
    const nextIndex = (zoomIndexRef.current + 1) % ZOOM_PRESETS.length;
    zoomIndexRef.current = nextIndex;
    setZoomIndex(nextIndex);
    void persistZoomIndex(nextIndex);
  };

  const handleModeChange = (mode: ScanMode) => {
    setScanMode(mode);
    scanModeRef.current = mode;
    if (mode === 'video') {
      void ensureLocationTracking();
      beginVideoVolumeSession(); // pulsar el selector de vídeo: subir el volumen
    } else {
      endVideoVolumeSession(); // volver a manual: restaurar el volumen
      resetScanFlash(); // en manual la píldora no se renderiza; dejarla en rojo/blanco normal
    }
  };

  const getStandardToastBackgroundColor = (type: StandardToastType) => {
    switch (type) {
      case 'warning': return '#FF9500';
      case 'error': return '#000000';
      default: return '#808080';
    }
  };

  const getGpsPresentation = () => {
    switch (gpsStatus) {
      case 'active': return { label: 'GPS activo', color: '#34C759', icon: 'gps-fixed' as const };
      case 'permission_denied': return { label: 'GPS sin permiso', color: '#FF3B30', icon: 'location-disabled' as const };
      case 'services_disabled': return { label: 'GPS desactivado', color: '#FF3B30', icon: 'location-off' as const };
      case 'waiting': return { label: 'Buscando GPS', color: '#FF9500', icon: 'location-searching' as const };
      case 'unavailable': return { label: 'GPS no disponible', color: '#FF3B30', icon: 'gps-off' as const };
      default: return { label: 'Comprobando GPS', color: '#8E8E93', icon: 'location-searching' as const };
    }
  };

  const gpsPresentation = getGpsPresentation();

  // D4: centro vertical de un elemento medido con onLayout. Solo se
  // escribe estado si el valor cambió > 0,5 px, para no re-renderizar en
  // bucle con cada medición. El marco es absoluto y no tapa toques, así
  // que medir estos dos elementos no mueve el resto del layout.
  const updateMeasuredCenterY =
    (setCenterY: (update: (current: number | null) => number | null) => void) =>
    (event: LayoutChangeEvent) => {
      const { y, height } = event.nativeEvent.layout;
      const centerY = y + height / 2;
      setCenterY((current) =>
        current === null || Math.abs(current - centerY) > 0.5 ? centerY : current,
      );
    };

  // Marco en apaisado: en coordenadas de pantalla (siempre portrait) el
  // marco pasa a ser alto para verse horizontal al girar el móvil, con el
  // MISMO tamaño que en vertical (288 x 120 en un móvil 360 x 800):
  // ancho 120 x alto 288 (= 80% del ancho en vertical) y left centrado.
  // El top se calcula desde los elementos reales: punto medio entre el
  // centro de la insignia GPS y el centro del selector manual/vídeo,
  // menos la mitad de la altura del marco. Mientras no se hayan medido
  // ambos (primer render), se usa el valor anterior (126). Al girar se ve
  // de 288 x 120, igual que en vertical.
  const landscapeFrameHeight = Math.round(windowWidth * 0.8);
  const landscapeFrameTop =
    gpsBadgeCenterY !== null && modeSelectorCenterY !== null
      ? Math.round(
          (gpsBadgeCenterY + modeSelectorCenterY) / 2 - landscapeFrameHeight / 2,
        )
      : LANDSCAPE_FRAME_TOP_FALLBACK;
  const landscapeFrameLeft = (windowWidth - FOCUS_FRAME_PORTRAIT_HEIGHT) / 2;

  return (
    <ScreenContainer className="flex-1 p-0">
      {cameraEnabled && isScreenFocused && isAppActive && (
        <CameraView
          ref={cameraRef}
          style={StyleSheet.absoluteFillObject}
          zoom={ZOOM_PRESETS[zoomIndex]}
          enableTorch={isTorchOn}
          onCameraReady={() => {
            if (isAppActiveRef.current) setCameraReady(true);
          }}
          facing="back"
          animateShutter={false}
        />
      )}

      <View style={styles.overlayContainer} pointerEvents="box-none">
        <View style={styles.statusBadges} pointerEvents="none" onLayout={updateMeasuredCenterY(setGpsBadgeCenterY)}>
          <View style={[styles.gpsBadge, { borderColor: gpsPresentation.color }]}>
            <MaterialIcons name={gpsPresentation.icon} size={16} color={gpsPresentation.color} />
            <Text style={[styles.gpsBadgeText, { color: gpsPresentation.color }]}>{gpsPresentation.label}</Text>
          </View>

          {bypassRegistrationsEnabled && (
            <View style={styles.bypassBadge}>
              <MaterialIcons name="visibility-off" size={15} color="white" />
              <Text style={styles.bypassBadgeText}>Bypass</Text>
            </View>
          )}
        </View>

        <Text style={styles.versionLabel} pointerEvents="none">v{APP_VERSION}</Text>

        {standardToast && (
          <View style={[styles.standardToast, { backgroundColor: getStandardToastBackgroundColor(standardToast.type) }]} pointerEvents="none">
            <Text style={styles.toastText}>{standardToast.message}</Text>
          </View>
        )}
        {customToast && (
          <View style={styles.customToast} pointerEvents="none">
            <Text style={styles.toastText}>{customToast.message}</Text>
          </View>
        )}

        <View style={styles.overlay} pointerEvents="box-none">
          <View style={styles.modeSelector} onLayout={updateMeasuredCenterY(setModeSelectorCenterY)}>
            <TouchableOpacity onPress={() => handleModeChange('manual')} style={[styles.modeButton, scanMode === 'manual' && styles.modeButtonActive]} accessibilityRole="button" accessibilityLabel="Modo manual" accessibilityState={{ selected: scanMode === 'manual' }}>
              <Text style={[styles.modeButtonText, scanMode === 'manual' && styles.modeButtonTextActive]}>MANUAL</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => handleModeChange('video')} style={[styles.modeButton, scanMode === 'video' && styles.modeButtonActive]} accessibilityRole="button" accessibilityLabel="Modo vídeo" accessibilityState={{ selected: scanMode === 'video' }}>
              <Text style={[styles.modeButtonText, scanMode === 'video' && styles.modeButtonTextActive]}>VÍDEO</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.scanRow} pointerEvents="box-none">
            <TouchableOpacity
              onPress={() => setIsTorchOn((current) => !current)}
              style={[styles.torchButtonLeft, { backgroundColor: isTorchOn ? 'rgba(255, 215, 0, 0.4)' : 'rgba(0, 0, 0, 0.6)' }]}
              accessibilityRole="button"
              accessibilityLabel={isTorchOn ? 'Apagar linterna' : 'Encender linterna'}
            >
              <MaterialIcons name={isTorchOn ? 'flash-on' : 'flash-off'} size={24} color={isTorchOn ? '#FFD700' : '#FFFFFF'} />
            </TouchableOpacity>

            {scanMode === 'manual' ? (
              <TouchableOpacity style={[styles.scanButton, { opacity: cameraReady ? 1 : 0.5 }]} onPress={() => void processCurrentFrame(false)} disabled={!cameraReady} accessibilityRole="button" accessibilityLabel="Escanear" accessibilityState={{ disabled: !cameraReady }}>
                <Text style={styles.scanButtonText}>Escanear</Text>
              </TouchableOpacity>
            ) : (
              <ScanningPill flashing={scanFlash} />
            )}

            <TouchableOpacity onPress={handleZoomPreset} style={styles.zoomButtonRight} accessibilityRole="button" accessibilityLabel={`Zoom ${ZOOM_LABELS[zoomIndex]}`}>
              <Text style={styles.zoomButtonText}>{ZOOM_LABELS[zoomIndex]}</Text>
            </TouchableOpacity>
          </View>

          <ScannedPlatesList items={scannedPlates} onClear={handleClearScannedPlates} />
        </View>

        {/* Marco el último hijo de overlayContainer (por encima del overlay)
            y con zIndex 90: visible en apaisado por encima del overlay, por
            debajo de badges/toasts (100/101). pointerEvents="none": no tapa toques. */}
        <View
          style={[
            isLandscape ? styles.focusFrameLandscape : styles.focusFrame,
            isLandscape
              ? { height: landscapeFrameHeight, left: landscapeFrameLeft, top: landscapeFrameTop }
              : undefined,
            {
              borderColor: frameColor === 'blue' ? '#007AFF' : '#FF3B30',
              opacity: frameColor === 'blue' ? 0.3 : 1,
            },
          ]}
          pointerEvents="none"
        />
      </View>

      {isScreenFocused && isAppActive && !cameraEnabled && (
        <TouchableOpacity
          style={styles.cameraActivationOverlay}
          activeOpacity={1}
          onPress={() => void handleActivateCamera()}
          accessibilityRole="button"
          accessibilityLabel="Activar cámara"
        >
          <View style={styles.cameraActivationContent}>
            <MaterialIcons
              name="touch-app"
              size={48}
              color="#FFFFFF"
            />
            <Text style={styles.cameraActivationText}>
              Pulsa la pantalla para activar la cámara
            </Text>
          </View>
        </TouchableOpacity>
      )}

      {detectionEvidence && (
        <View
          ref={evidenceViewRef}
          style={[
            styles.evidenceCaptureContainer,
            {
              width: evidenceWidth,
              height: evidenceHeight,
            },
          ]}
          pointerEvents="none"
          collapsable={false}
        >
          <Image
            source={{ uri: detectionEvidence.photoUri }}
            style={[
              styles.evidenceCaptureImage,
              {
                width: evidenceWidth,
                height: evidenceHeight,
              },
            ]}
            resizeMode="cover"
            onLoad={() => setEvidenceImageLoaded(true)}
          />

          <View style={styles.evidenceToastArea}>
            <View style={styles.evidenceStandardToast}>
              <Text style={styles.evidenceToastText}>
                {detectionEvidence.standardMessage}
              </Text>
            </View>

            {detectionEvidence.customMessage && (
              <View style={styles.evidenceCustomToast}>
                <Text style={styles.evidenceToastText}>
                  {detectionEvidence.customMessage}
                </Text>
              </View>
            )}
          </View>

          <View style={styles.evidenceMetadata}>
            <Text style={styles.evidenceMetadataText}>
              {detectionEvidence.date} · {detectionEvidence.time}
            </Text>

            {detectionEvidence.coordinates && (
              <Text style={styles.evidenceMetadataText}>
                GPS: {detectionEvidence.coordinates}
              </Text>
            )}
          </View>
        </View>
      )}
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  evidenceCaptureContainer: {
    position: 'absolute',
    left: -10000,
    top: -10000,
    backgroundColor: 'transparent',
    overflow: 'hidden',
  },
  evidenceCaptureImage: {
    position: 'absolute',
    left: 0,
    top: 0,
  },
  evidenceToastArea: {
    position: 'absolute',
    top: 35,
    left: 20,
    right: 20,
    alignItems: 'center',
  },
  evidenceStandardToast: {
    width: '100%',
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 16,
    backgroundColor: 'rgba(255, 149, 0, 0.92)',
  },
  evidenceCustomToast: {
    marginTop: 8,
    width: '100%',
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 16,
    backgroundColor: '#FF3B30',
  },
  evidenceToastText: {
    color: 'white',
    fontSize: 16,
    fontWeight: 'bold',
    textAlign: 'center',
  },
  evidenceMetadata: {
    position: 'absolute',
    left: 50,
    right: 50,
    bottom: 50,
    paddingVertical: 7,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
  },
  evidenceMetadataText: {
    color: 'white',
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
    marginVertical: 2,
    textShadowColor: 'rgba(0,0,0,0.85)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 3,
  },
  cameraActivationOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 200,
    elevation: 20,
    backgroundColor: 'rgba(0,0,0,0.96)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cameraActivationContent: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  cameraActivationText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 14,
  },
  overlayContainer: { ...StyleSheet.absoluteFillObject, backgroundColor: 'transparent' },
  overlay: { ...StyleSheet.absoluteFillObject, backgroundColor: 'transparent', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', paddingBottom: 20 },
  focusFrame: { position: 'absolute', top: '25%', left: '10%', right: '10%', height: FOCUS_FRAME_PORTRAIT_HEIGHT, borderWidth: 3, borderRadius: 12, backgroundColor: 'transparent', zIndex: 90, elevation: 0, shadowColor: 'transparent', shadowOpacity: 0, shadowRadius: 0, shadowOffset: { width: 0, height: 0 } },
  focusFrameLandscape: { position: 'absolute', width: 120, borderWidth: 3, borderRadius: 12, backgroundColor: 'transparent', zIndex: 90, elevation: 0, shadowColor: 'transparent', shadowOpacity: 0, shadowRadius: 0, shadowOffset: { width: 0, height: 0 } },
  statusBadges: { position: 'absolute', top: 14, left: 16, flexDirection: 'row', alignItems: 'center', gap: 8, zIndex: 100 },
  gpsBadge: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingVertical: 6, paddingHorizontal: 9, borderWidth: 1, borderRadius: 14, backgroundColor: 'rgba(0,0,0,0.65)' },
  gpsBadgeText: { fontSize: 12, fontWeight: '700' },
  bypassBadge: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 6, paddingHorizontal: 8, borderWidth: 1, borderColor: 'rgba(255,255,255,0.35)', borderRadius: 14, backgroundColor: 'rgba(0,0,0,0.65)' },
  bypassBadgeText: { color: 'white', fontSize: 11, fontWeight: '700' },
  versionLabel: { position: 'absolute', top: 20, right: 16, color: 'white', fontSize: 12, fontWeight: '600', opacity: 0.4 },
  standardToast: { position: 'absolute', top: 58, alignSelf: 'center', maxWidth: '86%', paddingVertical: 10, paddingHorizontal: 20, borderRadius: 20, zIndex: 100 },
  customToast: { position: 'absolute', top: 116, alignSelf: 'center', maxWidth: '86%', paddingVertical: 10, paddingHorizontal: 20, borderRadius: 20, zIndex: 101, backgroundColor: '#FF3B30' },
  toastText: { color: 'white', fontSize: 16, fontWeight: 'bold', textAlign: 'center' },
  modeSelector: { flexDirection: 'row', marginBottom: 10, borderRadius: 18, padding: 3, backgroundColor: 'rgba(0,0,0,0.62)' },
  modeButton: { paddingVertical: 7, paddingHorizontal: 17, borderRadius: 15 },
  modeButtonActive: { backgroundColor: '#007AFF' },
  modeButtonText: { color: '#D1D1D6', fontSize: 12, fontWeight: '700' },
  modeButtonTextActive: { color: 'white' },
  scanRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', width: '100%', position: 'relative', marginBottom: 20, height: 60 },
  torchButtonLeft: { position: 'absolute', left: 25, width: 48, height: 48, borderRadius: 24, justifyContent: 'center', alignItems: 'center', zIndex: 10 },
  zoomButtonRight: { position: 'absolute', right: 25, width: 48, height: 48, borderRadius: 24, justifyContent: 'center', alignItems: 'center', zIndex: 10, backgroundColor: 'rgba(0, 0, 0, 0.6)' },
  zoomButtonText: { color: 'white', fontSize: 14, fontWeight: 'bold' },
  scanButton: { backgroundColor: '#007AFF', paddingVertical: 15, paddingHorizontal: 30, borderRadius: 30 },
  scanButtonText: { color: 'white', fontSize: 18, fontWeight: 'bold' },
  videoScanningStatus: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingVertical: 15, paddingHorizontal: 23, borderRadius: 30, backgroundColor: 'rgba(255, 59, 48, 0.9)' },
  videoDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: 'white' },
  videoScanningText: { color: 'white', fontSize: 15, fontWeight: '800', letterSpacing: 0.5 },
  platesContainer: { backgroundColor: 'rgba(0,0,0,0.7)', width: '90%', maxHeight: 120, borderRadius: 10, padding: 10 },
  platesHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 },
  platesTitle: { color: 'white', fontSize: 16, fontWeight: 'bold' },
  clearCircleButton: { width: 26, height: 26, borderRadius: 13, backgroundColor: 'rgba(255,255,255,0.3)', justifyContent: 'center', alignItems: 'center' },
  platesScrollView: { maxHeight: 80 },
  plateText: { color: 'white', fontSize: 16, marginVertical: 2 },
  plateTextInRegistry: { color: '#FF3B30', fontWeight: 'bold' },
});
