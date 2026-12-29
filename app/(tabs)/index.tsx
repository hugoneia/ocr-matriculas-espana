import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, AppStateStatus, DeviceEventEmitter, Image, Platform, StyleSheet, Text, TouchableOpacity, useWindowDimensions, View, type LayoutChangeEvent } from 'react-native';
import { captureRef } from 'react-native-view-shot';
import { Camera, CameraView } from 'expo-camera';
import { Directory, File, Paths } from 'expo-file-system';
import TextRecognition from '@react-native-ml-kit/text-recognition';
import * as Haptics from 'expo-haptics';
import * as Location from 'expo-location';
import { DeviceMotion } from 'expo-sensors';
import * as MediaLibrary from 'expo-media-library/legacy';
import Constants from 'expo-constants';
import { useFocusEffect } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';

import { ScreenContainer } from '@/components/screen-container';
import { ScanningPill, ScannedPlatesList, type ScannedPlateItem } from '@/components/scanned-plates-list';
import { useAppDialog } from '@/hooks/use-app-dialog';
import { DEFAULT_SCANNER_SETTINGS, type ScannerSettings } from '@/lib/scanner-settings';
import { loadAllSettings } from '@/lib/settings-store';
import { extractSpanishPlateFromOcr } from '@/lib/license-plate-ocr';
import {
  parseDetectionCsvRow,
  serializeDetectionCsvRow,
} from '@/utils/detection-csv';
import { type NotificationRule } from '@/lib/notification-rules';
import {
  buildEvidenceFileName,
  buildEvidenceId,
  enqueueEvidence,
  EVIDENCE_DIRECTORY_NAME,
  EVIDENCE_QUEUE_STORAGE_KEY,
  markEvidenceFailed,
  nextDueEvidence,
  nextEvidenceRetryAt,
  parseEvidenceQueue,
  removeEvidence,
  serializeEvidenceQueue,
  type EvidenceQueueEntry,
} from '@/lib/evidence-queue';
import { parseStoredDetections, type StoredDetection } from '@/lib/stored-detections';
import {
  IMPORTED_PLATES_STORAGE_KEY,
  normalizeImportedPlates,
  type ImportedPlateData,
} from '@/utils/import-plates-csv';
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
// La lista visible de Cámara muestra todo el historial guardado, sin el
// límite de 50 de la Fase 2 (B4): en el baseline no había límite visible.
// La FlatList de ScannedPlatesList ya virtualiza (initialNumToRender 20,
// windowSize 5) y las filas están memoizadas, así que mostrar las 500
// del historial no re-renderiza la lista entera ni frena la detección.
const MAX_VISIBLE_SCANNED_PLATES = ALL_DETECTIONS_MAX_ENTRIES;
const APP_VERSION = Constants.expoConfig?.version ?? '1.0.0';

const ZOOM_PRESETS = [0.0, 0.2, 0.33, 0.66];
const ZOOM_LABELS = ['1x', '1.5x', '2x', '4x'];

// D4: altura del marco en vertical (focusFrame.height). En apaisado el
// marco mide 120 de ancho x 288 de alto, los mismos 120 x 288 de vertical.
const FOCUS_FRAME_PORTRAIT_HEIGHT = 120;
// D4: top del marco en apaisado antes de medir los elementos reales.
const LANDSCAPE_FRAME_TOP_FALLBACK = 126;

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

// A17: OCR 5 s, obtención de posición 10 s.
const OCR_TIMEOUT_MS = 5_000;
const REGISTRATION_LOCATION_TIMEOUT_MS = 10_000;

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
  /** Solo toast naranja de registro con conteo importado de LPD:
   * número en negro y casa verde si hay domicilio. */
  registry?: { detections: number; isHome: boolean };
}

interface CustomToast {
  id: string;
  message: string;
}

// Evidencia en curso de renderizado en la vista oculta: la entrada
// persistida de la cola más la URI de su foto en documentos.
type CurrentEvidence = EvidenceQueueEntry & { photoUri: string };

function isFreshAccurateLocation(location: Location.LocationObject | null): location is Location.LocationObject {
  if (!location) return false;
  const accuracy = location.coords.accuracy ?? Number.POSITIVE_INFINITY;
  return Date.now() - location.timestamp <= LOCATION_MAX_AGE_MS && accuracy <= LOCATION_MAX_ACCURACY_METERS;
}

export default function HomeScreen() {
  const { showDialog } = useAppDialog();
  const [scannedPlates, setScannedPlates] = useState<ScannedPlateItem[]>([]);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [frameColor, setFrameColor] = useState<'blue' | 'red'>('blue');
  const [importedPlates, setImportedPlates] = useState<Record<string, ImportedPlateData>>({});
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
  const [detectionEvidence, setDetectionEvidence] = useState<CurrentEvidence | null>(null);
  const [evidenceImageLoaded, setEvidenceImageLoaded] = useState(false);
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();

  const evidenceWidth = Math.min(windowWidth, windowHeight);
  const evidenceHeight = Math.max(windowWidth, windowHeight);

  const cameraRef = useRef<CameraView>(null);
  const cameraActivationInProgressRef = useRef(false);
  const evidenceViewRef = useRef<View>(null);
  const evidenceCaptureInProgressRef = useRef(false);
  const evidenceCaptureFrameRef = useRef<number | null>(null);
  // Cola persistente de evidencias (lib/evidence-queue.ts): metadatos en
  // AsyncStorage y fotos en documentos, desacoplada de la captura y la
  // detección. Salir de Cámara, pasar a segundo plano o cerrar la app no
  // pierde ninguna pendiente: se reanuda al enfocar Cámara o al arrancar.
  const evidenceQueueRef = useRef<EvidenceQueueEntry[]>([]);
  const evidenceQueueLoadedRef = useRef(false);
  const evidencePersistChainRef = useRef<Promise<void>>(Promise.resolve());
  const evidenceDrainingRef = useRef(false);
  const evidenceRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const evidenceCounterRef = useRef(0);
  // Intento en curso: el trabajador espera a que el efecto de captura (o
  // el onError de la imagen) resuelva con éxito o con el error.
  const evidenceAttemptRef = useRef<{
    id: string;
    resolve: (error: Error | null) => void;
  } | null>(null);
  const evidenceCaptureTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Permiso de MediaLibrary cacheado: se comprueba una vez por sesión de
  // drenaje, nunca en cada detección. Si se deniega, las evidencias
  // quedan pendientes (con aviso) y la comprobación se resetea al
  // enfocar Cámara, al volver a primer plano o al reactivar el
  // interruptor "Guardar capturas", para que concederlo después baste.
  const mediaLibraryPermissionRef = useRef<'unknown' | 'granted' | 'denied'>('unknown');
  const evidenceFailureToastAtRef = useRef(0);
  const saveDetectionImageRef = useRef(false);
  const bypassRegistrationsRef = useRef(false);
  const manualGpsEnabledRef = useRef(false);
  const manualGpsCoordinatesRef = useRef<ManualGpsCoordinate | null>(null);
  const standardToastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const customToastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scanFlashTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // C11: temporizador que devuelve el marco a azul tras una detección.
  const frameColorTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomIndexRef = useRef(0);
  const appState = useRef(AppState.currentState);
  const importedPlatesRef = useRef<Record<string, ImportedPlateData>>({});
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

const showStandardToast = (message: string, type: StandardToastType, registry?: StandardToast['registry']) => {
if (standardToastTimeoutRef.current) clearTimeout(standardToastTimeoutRef.current);
const toastId = Date.now().toString();
setStandardToast({ id: toastId, message, type, registry });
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

  // C6: carga única de ajustes (lib/settings-store.ts). Antes cada
  // loader leía su clave de AsyncStorage por separado, con su propio
  // try/catch; ahora una sola llamada carga todo y aquí solo se aplica
  // a estado/refs, con las mismas comparaciones B6 para no re-escribir
  // estado sin cambios.
  const applyAllSettings = async () => {
    const settings = await loadAllSettings();

    if (JSON.stringify(settings.notificationRules) !== JSON.stringify(notificationRulesRef.current)) setNotificationRules(settings.notificationRules);
    if (settings.globalNotificationsActive !== globalNotificationsRef.current) setGlobalNotificationsActive(settings.globalNotificationsActive);

    // Fase 2 (B6): el ref se actualiza siempre, el estado solo si cambió.
    const scannerChanged = JSON.stringify(settings.scannerSettings) !== JSON.stringify(scannerSettingsRef.current);
    scannerSettingsRef.current = settings.scannerSettings;
    if (scannerChanged) setScannerSettings(settings.scannerSettings);

    const saveDetectionImageWasEnabled = saveDetectionImageRef.current;
    saveDetectionImageRef.current = settings.saveDetectionImageEnabled;
    if (settings.saveDetectionImageEnabled && !saveDetectionImageWasEnabled) {
      // Reactivar el interruptor resetea una denegación cacheada y
      // reanuda el drenaje de evidencias pendientes.
      mediaLibraryPermissionRef.current = 'unknown';
      resumeEvidenceQueue();
    }

    // Fase 2 (B6): no re-escribir el estado si el valor no cambió.
    const bypassChanged = settings.bypassRegistrationsEnabled !== bypassRegistrationsRef.current;
    bypassRegistrationsRef.current = settings.bypassRegistrationsEnabled;
    if (bypassChanged) setBypassRegistrationsEnabled(settings.bypassRegistrationsEnabled);

    setDetectionSoundEnabled(settings.detectionSoundEnabled);

    manualGpsCoordinatesRef.current = settings.manualGps.coordinates;
    manualGpsEnabledRef.current = settings.manualGps.enabled && settings.manualGps.coordinates !== null;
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

  // --- Cola persistente de evidencias ---------------------------------
  // Trabajador independiente del flujo de captura/detección: encolar es
  // un renombrado síncrono + persistir metadatos en segundo plano, y el
  // drenaje en serie (una vista oculta) nunca bloquea la detección ni el
  // GPS. La foto solo se borra tras confirmar el alta en la galería.

  const getEvidenceDirectory = () => new Directory(Paths.document, EVIDENCE_DIRECTORY_NAME);

  const ensureEvidenceDirectory = () => {
    const directory = getEvidenceDirectory();
    if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
    return directory;
  };

  // Persistencia serializada en cadena: escrituras en orden, sin esperar
  // en el flujo de detección (fire-and-forget encadenado).
  const persistEvidenceQueue = () => {
    const snapshot = serializeEvidenceQueue(evidenceQueueRef.current);
    evidencePersistChainRef.current = evidencePersistChainRef.current
      .then(() => AsyncStorage.setItem(EVIDENCE_QUEUE_STORAGE_KEY, snapshot))
      .catch((error) => {
        console.error('[OCR][EVIDENCE] No se pudo persistir la cola de evidencias:', error);
      });
  };

  const notifyEvidenceFailure = (message: string) => {
    // Aviso con el toast estándar existente (estilo intacto), como mucho
    // uno cada 30 s para no tapar los avisos de detección en vídeo.
    const now = Date.now();
    if (now - evidenceFailureToastAtRef.current < 30_000) return;
    evidenceFailureToastAtRef.current = now;
    showStandardToast(message, 'error');
  };

  const scheduleEvidenceRetryTimer = () => {
    if (evidenceRetryTimerRef.current) clearTimeout(evidenceRetryTimerRef.current);
    evidenceRetryTimerRef.current = null;
    const retryAt = nextEvidenceRetryAt(evidenceQueueRef.current, Date.now());
    if (retryAt === null) return;
    const delay = Math.max(0, retryAt - Date.now());
    if (delay === 0) return;
    evidenceRetryTimerRef.current = setTimeout(() => {
      evidenceRetryTimerRef.current = null;
      resumeEvidenceQueue();
    }, delay);
  };

  const ensureMediaLibraryPermission = async (): Promise<boolean> => {
    if (mediaLibraryPermissionRef.current === 'granted') return true;
    if (mediaLibraryPermissionRef.current === 'denied') return false;
    try {
      const permission = await MediaLibrary.getPermissionsAsync(true, ['photo']);
      const granted = permission.status === 'granted';
      mediaLibraryPermissionRef.current = granted ? 'granted' : 'denied';
      if (!granted) {
        console.warn(
          `[OCR][EVIDENCE] Permiso de galería no concedido; ${evidenceQueueRef.current.length} evidencia(s) quedan pendientes.`,
        );
        notifyEvidenceFailure('Sin permiso de galería: capturas pendientes de guardar');
      }
      return granted;
    } catch (error) {
      console.error('[OCR][EVIDENCE] Error comprobando el permiso de galería:', error);
      return false;
    }
  };

  // Un intento de guardado: renderiza la entrada en la vista oculta y
  // espera a que el efecto de captura confirme o falle. Nunca descarta:
  // el error vuelve al trabajador, que programa el reintento.
  const attemptEvidenceSave = (entry: EvidenceQueueEntry): Promise<Error | null> =>
    new Promise((resolve) => {
      const photoFile = new File(getEvidenceDirectory(), entry.photoFileName);
      if (!photoFile.exists) {
        resolve(new Error(`Foto de evidencia no encontrada: ${entry.photoFileName}`));
        return;
      }
      evidenceAttemptRef.current = { id: entry.id, resolve };
      setEvidenceImageLoaded(false);
      setDetectionEvidence({ ...entry, photoUri: photoFile.uri });
    });

  const drainEvidenceQueue = async () => {
    if (evidenceDrainingRef.current || Platform.OS === 'web') return;
    if (!evidenceQueueLoadedRef.current) return;
    evidenceDrainingRef.current = true;
    try {
      while (true) {
        const next = nextDueEvidence(evidenceQueueRef.current, Date.now());
        if (!next) break;
        if (!(await ensureMediaLibraryPermission())) break;

        const error = await attemptEvidenceSave(next);
        if (error === null) {
          evidenceQueueRef.current = removeEvidence(evidenceQueueRef.current, next.id);
          persistEvidenceQueue();
          // Alta en galería confirmada: ahora sí se borra la foto, sin
          // esperar el borrado para pasar a la siguiente evidencia.
          void deleteTempFile(new File(getEvidenceDirectory(), next.photoFileName).uri);
          console.log(
            `[OCR][EVIDENCE] guardada id=${next.id} matricula=${next.plate} restantes=${evidenceQueueRef.current.length}`,
          );
        } else {
          const failure = markEvidenceFailed(evidenceQueueRef.current, next.id, Date.now());
          evidenceQueueRef.current = failure.entries;
          if (failure.exhausted) {
            // Último recurso tras agotar reintentos: retirar SOLO con
            // aviso visible y log, nunca en silencio.
            evidenceQueueRef.current = removeEvidence(evidenceQueueRef.current, next.id);
            void deleteTempFile(new File(getEvidenceDirectory(), next.photoFileName).uri);
            console.error(
              `[OCR][EVIDENCE] fallida definitiva id=${next.id} matricula=${next.plate} intentos=${failure.attempts} cola=${evidenceQueueRef.current.length}:`,
              error,
            );
            evidenceFailureToastAtRef.current = 0;
            notifyEvidenceFailure(`No se pudo guardar la captura de ${next.plate}`);
          } else {
            console.warn(
              `[OCR][EVIDENCE] fallida id=${next.id} matricula=${next.plate} intento=${failure.attempts} reintentoEn=${Math.round(failure.retryDelayMs / 1_000)}s cola=${evidenceQueueRef.current.length}:`,
              error,
            );
            notifyEvidenceFailure('No se pudo guardar una captura; se reintentará');
          }
          persistEvidenceQueue();
        }
      }
    } finally {
      evidenceDrainingRef.current = false;
      scheduleEvidenceRetryTimer();
    }
  };

  const resumeEvidenceQueue = () => {
    void drainEvidenceQueue();
  };

  // Carga la cola persistida (arranque de la app / primer montaje de
  // Cámara) fusionándola con lo encolado mientras cargaba, y reanuda el
  // drenaje. Las fotos huérfanas sin metadatos se registran, no se borran.
  const loadEvidenceQueue = async () => {
    if (evidenceQueueLoadedRef.current || Platform.OS === 'web') {
      resumeEvidenceQueue();
      return;
    }
    try {
      const stored = parseEvidenceQueue(
        await AsyncStorage.getItem(EVIDENCE_QUEUE_STORAGE_KEY),
      );
      let merged = stored;
      evidenceQueueRef.current.forEach((entry) => {
        merged = enqueueEvidence(merged, entry);
      });
      evidenceQueueRef.current = merged;
      evidenceQueueLoadedRef.current = true;
      if (merged.length > 0) {
        console.log(`[OCR][EVIDENCE] cola recuperada pendientes=${merged.length}`);
      }
      try {
        const directory = getEvidenceDirectory();
        if (directory.exists) {
          const known = new Set(merged.map((entry) => entry.photoFileName));
          const orphans = directory
            .list()
            .filter((item) => item instanceof File && !known.has(item.name));
          if (orphans.length > 0) {
            console.warn(
              `[OCR][EVIDENCE] ${orphans.length} foto(s) de evidencia sin metadatos en documentos; se conservan sin borrar.`,
            );
          }
        }
      } catch (error) {
        console.warn('[OCR][EVIDENCE] No se pudo revisar el directorio de evidencias:', error);
      }
      persistEvidenceQueue();
    } catch (error) {
      console.error('[OCR][EVIDENCE] No se pudo cargar la cola de evidencias:', error);
      evidenceQueueLoadedRef.current = true;
    }
    resumeEvidenceQueue();
  };

  // Encola la evidencia de una detección CON registro transfiriendo la
  // propiedad de la foto: renombrado síncrono a documentos (sin copiar
  // bytes ni esperar en detección). Devuelve true si la cola se quedó la
  // foto (el llamador ya no debe borrarla).
  const enqueueDetectionEvidence = (
    photoUri: string,
    photoWidth: number,
    photoHeight: number,
    standardMessage: string,
    standardRegistry: { detections: number; isHome: boolean } | null,
    customMessage: string | null,
    plate: string,
    location: Location.LocationObject | null,
  ): boolean => {
    if (!saveDetectionImageRef.current || Platform.OS === 'web') return false;
    try {
      const now = new Date();
      evidenceCounterRef.current += 1;
      const counter = evidenceCounterRef.current;
      const id = buildEvidenceId(now.getTime(), counter);
      const photoFileName = `evidence-${id}.jpg`;
      const destination = new File(ensureEvidenceDirectory(), photoFileName);
      try {
        new File(photoUri).moveSync(destination);
      } catch (moveError) {
        // Renombrado imposible (p. ej. otro sistema de archivos): copia
        // síncrona esperada, nunca una copia async sin esperar cuya
        // fuente se borre en el finally.
        console.warn('[OCR][EVIDENCE] Renombrado no posible; copia síncrona:', moveError);
        new File(photoUri).copySync(destination);
        void deleteTempFile(photoUri);
      }
      const entry: EvidenceQueueEntry = {
        id,
        photoFileName,
        photoWidth,
        photoHeight,
        standardMessage,
        ...(standardRegistry
          ? {
              standardDetections: standardRegistry.detections,
              standardIsHome: standardRegistry.isHome,
            }
          : {}),
        customMessage,
        plate,
        date: now.toLocaleDateString('es-ES'),
        time: now.toLocaleTimeString('es-ES', { hour12: false }),
        fileName: buildEvidenceFileName(plate, now, counter),
        coordinates: location
          ? `${location.coords.latitude}, ${location.coords.longitude}`
          : null,
        attempts: 0,
        nextRetryAt: 0,
        createdAt: now.getTime(),
      };
      evidenceQueueRef.current = enqueueEvidence(evidenceQueueRef.current, entry);
      persistEvidenceQueue();
      console.log(
        `[OCR][EVIDENCE] encolada id=${id} matricula=${plate} cola=${evidenceQueueRef.current.length}`,
      );
      resumeEvidenceQueue();
      return true;
    } catch (error) {
      console.error('[OCR][EVIDENCE] No se pudo encolar la evidencia:', error);
      notifyEvidenceFailure(`No se pudo guardar la captura de ${plate}`);
      return false;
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
    // C9: antes un fallo de AsyncStorage rechazaba la promesa sin
    // catch en sus dos llamadores (void). Ahora se registra aquí.
    try {
      const rawValue = await AsyncStorage.getItem(IMPORTED_PLATES_STORAGE_KEY);
      // Fase 2 (B6): si el contenido crudo no cambió, no re-parsear ni
      // re-escribir el estado. El evento imported-plates-updated ya
      // recarga al importar, así que el cambio se detecta igual.
      if (rawValue === lastImportedPlatesRawRef.current) return;
      lastImportedPlatesRawRef.current = rawValue;
      setImportedPlates(normalizeImportedPlates(rawValue));
    } catch (error) {
      console.error('Error loading imported plates:', error);
    }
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
        .map((line) =>
          (
            parseDetectionCsvRow(line)?.rawPlate ??
            line.split(',')[0] ??
            ''
          )
            .trim()
            .toUpperCase(),
        )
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
      const importedStore = normalizeImportedPlates(await AsyncStorage.getItem(IMPORTED_PLATES_STORAGE_KEY));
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
    const entry = `${serializeDetectionCsvRow({ plate, date, time, coordinates, place: 'OK' })}\n`;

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
    // Foto temporal de la cámara (A8/B2): se borra al terminar este
    // procesado, una vez hecho el OCR, salvo que la cola de evidencias
    // se quede su propiedad renombrándola a documentos (detección con
    // registro e interruptor activo); entonces la borra la cola tras
    // confirmar el alta en la galería.
    let tempPhotoUri: string | null = null;
    let evidenceClaimedPhoto = false;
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

      // A17: watchdog de 5 s al OCR: sin él, un recognize colgado deja
      // isProcessingRef en true hasta que resuelva (el finally ya lo
      // libera, pero la pantalla quedaba sin escanear entretanto).
      const result = await withTimeout(
        TextRecognition.recognize(photo.uri),
        OCR_TIMEOUT_MS,
        'OCR',
      );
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
      const showCustomAlert = () => {
        showCustomToast(`🔔 ${rule?.message}`);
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
      // C11: guardar el id y limpiar el anterior antes de rearmar, para
      // que dos detecciones seguidas no dejen un temporizador huérfano.
      if (frameColorTimeoutRef.current) clearTimeout(frameColorTimeoutRef.current);
      frameColorTimeoutRef.current = setTimeout(() => setFrameColor('blue'), 500);

      // Toast y sonido ANTES del GPS y del CSV: el aviso no espera al I/O
      // más lento. El guardado en registro sigue después, sin cambios.
      const importedData = importedPlatesRef.current[detectedPlate];
      const registryInfo =
        importedData?.detections !== undefined
          ? {
              detections: importedData.detections,
              isHome: importedData.isHome === true,
            }
          : null;
      const standardMessage = registryInfo
        ? `¡${detectedPlate} en registro! - ${registryInfo.detections} det.`
        : `¡${detectedPlate} está en el registro!`;
      const customMessage = hasCustomAlert ? `🔔 ${rule?.message}` : null;

      showStandardToast(standardMessage, 'warning', registryInfo ?? undefined);
      detectionToastShown = true;
      playDetectionSound('alert');

      if (hasCustomAlert) {
        showCustomToast(customMessage!);
      }

      // Fase 2 (B1/B3): historial tras el toast+sonido, fire-and-forget.
      void saveDetectionForMainList(detectedPlate);

      // A17: watchdog de 10 s a la posición. Si agota el tiempo, se guarda
      // sin coordenadas (A2: una detección en registro nunca se pierde
      // por falta de GPS) en vez de perder la fila por el throw.
      let location: Location.LocationObject | null = null;
      try {
        location = await withTimeout(
          getRegistrationLocation(),
          REGISTRATION_LOCATION_TIMEOUT_MS,
          'Posición para registro',
        );
      } catch (error) {
        console.warn('[OCR][GPS] Posición para registro agotó el tiempo: se guarda sin coordenadas.', error);
        location = null;
      }

      if (!bypassRegistrationsRef.current) {
        await saveMatchedPlateWithLocation(detectedPlate, location);
      }

      // Evidencia solo con registro (sin registro se retornó arriba) y
      // según el interruptor de ajustes: encolar transfiere la foto a la
      // cola persistente con un renombrado síncrono, sin copiar bytes ni
      // esperar permiso/galería en el flujo de detección.
      evidenceClaimedPhoto = enqueueDetectionEvidence(
        photo.uri,
        photo.width,
        photo.height,
        standardMessage,
        registryInfo,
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
      // Borrar la foto temporal de la cámara tras el OCR, salvo que la
      // cola de evidencias se haya quedado su propiedad.
      if (tempPhotoUri && !evidenceClaimedPhoto) void deleteTempFile(tempPhotoUri);
    }
  };

  // Captura de la evidencia en curso sobre la vista oculta. Resuelve el
  // intento del trabajador con éxito o error; nunca descarta en silencio
  // ni borra la foto de origen (eso solo ocurre tras confirmar la
  // galería, en el trabajador).
  useEffect(() => {
    if (!detectionEvidence || !evidenceImageLoaded) return;
    if (evidenceCaptureInProgressRef.current) return;

    evidenceCaptureInProgressRef.current = true;
    const current = detectionEvidence;
    let firstFrame: number | null = null;
    let secondFrame: number | null = null;
    let settled = false;

    const finishAttempt = (error: Error | null) => {
      if (settled) return;
      settled = true;
      evidenceCaptureInProgressRef.current = false;
      evidenceCaptureFrameRef.current = null;
      setDetectionEvidence(null);
      setEvidenceImageLoaded(false);
      const attempt = evidenceAttemptRef.current;
      if (attempt && attempt.id === current.id) {
        evidenceAttemptRef.current = null;
        attempt.resolve(error);
      }
    };

    firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(async () => {
        // Espera fija de 250 ms conservada a propósito: onLoad confirma
        // la decodificación, pero sin verificación en dispositivo no hay
        // garantía de que dos frames basten para que la imagen y los
        // textos estén pintados en la vista oculta en un móvil lento.
        // La pérdida se corrige con la cola persistente, no recortando
        // esta espera a ciegas.
        await new Promise<void>((resolve) => {
          evidenceCaptureTimeoutRef.current = setTimeout(resolve, 250);
        });
        evidenceCaptureTimeoutRef.current = null;

        let capturedUri: string | null = null;
        try {
          if (!evidenceViewRef.current) {
            throw new Error('Vista de evidencia no disponible.');
          }

          capturedUri = await captureRef(evidenceViewRef.current, {
            format: 'jpg',
            quality: 0.50,
            result: 'tmpfile',
          });

          // Nombre final único (milisegundos + contador) por renombrado
          // síncrono, sin la segunda copia async sin esperar de antes; si
          // el renombrado falla se guarda directamente desde la captura.
          let galleryUri = capturedUri;
          try {
            const finalFile = new File(Paths.cache, current.fileName);
            new File(capturedUri).moveSync(finalFile);
            galleryUri = finalFile.uri;
            capturedUri = null;
          } catch (moveError) {
            console.warn(
              '[OCR][EVIDENCE] Renombrado a nombre final no posible; se guarda desde la captura:',
              moveError,
            );
          }

          await MediaLibrary.createAssetAsync(galleryUri);
          // Borrado del temporal sin esperar: no retrasa la siguiente
          // evidencia.
          void deleteTempFile(galleryUri);
          finishAttempt(null);
        } catch (error) {
          void deleteTempFile(capturedUri);
          finishAttempt(error instanceof Error ? error : new Error(String(error)));
        }
      });

      evidenceCaptureFrameRef.current = secondFrame;
    });

    evidenceCaptureFrameRef.current = firstFrame;

    return () => {
      if (firstFrame !== null) cancelAnimationFrame(firstFrame);
      if (secondFrame !== null) cancelAnimationFrame(secondFrame);
      if (evidenceCaptureTimeoutRef.current) {
        clearTimeout(evidenceCaptureTimeoutRef.current);
        evidenceCaptureTimeoutRef.current = null;
      }
      // Si el efecto se limpia antes de resolver (desmontaje), el intento
      // se resuelve como fallo reintentable y la entrada sigue en la
      // cola persistida; no se pierde ni se descarta.
      if (!settled) {
        evidenceCaptureInProgressRef.current = false;
        const attempt = evidenceAttemptRef.current;
        if (attempt && attempt.id === current.id) {
          evidenceAttemptRef.current = null;
          attempt.resolve(new Error('Captura de evidencia interrumpida.'));
        }
      }
    };
  }, [detectionEvidence, evidenceImageLoaded]);

  useEffect(() => {
    void restoreSavedZoom();
    // Arranque: recuperar evidencias pendientes de una sesión anterior.
    void loadEvidenceQueue();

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
        void applyAllSettings();
        preloadScanSound();
        // A13: al ir a segundo plano se cerró la sesión de volumen de
        // vídeo; al volver, reabrirla si se sigue en modo vídeo.
        if (scanModeRef.current === 'video') beginVideoVolumeSession();
        if (isScreenFocusedRef.current) void ensureLocationTracking();
        // Volver a primer plano: reintentar permiso y drenar pendientes.
        if (mediaLibraryPermissionRef.current === 'denied') {
          mediaLibraryPermissionRef.current = 'unknown';
        }
        resumeEvidenceQueue();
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

  // Limpieza de los temporizadores del flash "ESCANEANDO" y del marco
  // rojo al desmontar el componente.
  useEffect(() => () => {
    if (scanFlashTimeoutRef.current) clearTimeout(scanFlashTimeoutRef.current);
    if (frameColorTimeoutRef.current) clearTimeout(frameColorTimeoutRef.current);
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

      void applyAllSettings().then(() => preloadScanSound());
      // Enfocar Cámara: reintentar permiso denegado y drenar pendientes.
      if (mediaLibraryPermissionRef.current === 'denied') {
        mediaLibraryPermissionRef.current = 'unknown';
      }
      void loadEvidenceQueue();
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
          style={StyleSheet.absoluteFill}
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
            {standardToast.registry ? (
              <View style={styles.registryToastRow}>
                <Text style={styles.toastText}>
                  {standardToast.message.replace(
                    ` - ${standardToast.registry.detections} det.`,
                    ' - ',
                  )}
                  <Text style={styles.registryToastCount}>
                    {standardToast.registry.detections} det.
                  </Text>
                </Text>
                {standardToast.registry.isHome && (
                  <MaterialIcons name="home" size={20} color="#22C55E" />
                )}
              </View>
            ) : (
              <Text style={styles.toastText}>{standardToast.message}</Text>
            )}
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
            // Sin onError, una imagen que no carga dejaría el intento
            // colgado para siempre. Al fallar se resuelve como error
            // reintentable y la cola sigue con la siguiente.
            onError={() => {
              // Antes se descartaba en silencio y ni se borraba la
              // fuente. Ahora el fallo vuelve al trabajador: reintento
              // con espera y aviso, la foto se conserva en documentos.
              console.warn('[OCR][EVIDENCE] No se pudo cargar la imagen de evidencia; se reintentará.');
              const attempt = evidenceAttemptRef.current;
              setDetectionEvidence(null);
              setEvidenceImageLoaded(false);
              if (attempt) {
                evidenceAttemptRef.current = null;
                attempt.resolve(new Error('No se pudo cargar la imagen de evidencia.'));
              }
            }}
          />

          <View style={styles.evidenceToastArea}>
            <View style={styles.evidenceStandardToast}>
              {detectionEvidence.standardDetections !== undefined ? (
                <View style={styles.registryToastRow}>
                  <Text style={styles.evidenceToastText}>
                    {detectionEvidence.standardMessage.replace(
                      ` - ${detectionEvidence.standardDetections} det.`,
                      ' - ',
                    )}
                    <Text style={styles.registryToastCount}>
                      {detectionEvidence.standardDetections} det.
                    </Text>
                  </Text>
                  {detectionEvidence.standardIsHome && (
                    <MaterialIcons name="home" size={20} color="#22C55E" />
                  )}
                </View>
              ) : (
                <Text style={styles.evidenceToastText}>
                  {detectionEvidence.standardMessage}
                </Text>
              )}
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
    ...StyleSheet.absoluteFill,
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
  overlayContainer: { ...StyleSheet.absoluteFill, backgroundColor: 'transparent' },
  overlay: { ...StyleSheet.absoluteFill, backgroundColor: 'transparent', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', paddingBottom: 20 },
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
  registryToastRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  registryToastCount: { color: '#000000' },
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
});
