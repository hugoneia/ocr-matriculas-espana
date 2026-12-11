// Sonido de detecciones y subida automática del volumen multimedia.
//
// Diseño para no afectar al rendimiento del escaneo:
// - Todo es fire-and-forget: el llamador nunca hace await de audio ni de
//   volumen. Subir el volumen y reproducir corren en segundo plano.
// - Dos canales separados:
//   * Canal de detección (alert / nodetect / error): un solo sonido activo
//     a la vez; un alert o un error en registro interrumpe un nodetect en
//     curso, el resto de sonidos dentro de 400 ms se descarta (en vídeo
//     llega una foto cada 0,5-1 s y no se pueden acumular).
//   * Canal de escaneo (scan): suena en cada foto, manual y vídeo. NO pasa
//     por el canal de detección: el throttle de 400 ms y el Sound único lo
//     bloquearían y, peor, un scan en curso impediría alert/nodetect/error.
//     Es un único Sound precargado una sola vez (al enfocar Cámara / entrar
//     en vídeo) y reutilizado con playFromPositionAsync(0): sin createAsync
//     por foto y sin throttle de detección. Si suena un sonido de detección
//     (o está activo), el scan se corta o no se lanza; nunca al revés.
// - activeSound se libera tras la parte audible (400 ms alert/error,
//   200 ms nodetect), no al fin del archivo: alert.mp3 tiene ~1,8 s de cola
//   silenciosa y lo mantenía ocupado ~2,1 s, bloqueando cualquier nodetect
//   en ese tiempo. Solo se liberan las referencias; la cola silenciosa
//   sigue sonando (inaudible) y el sonido se descarga en didJustFinish.
// - El volumen se restaura con temporizador en segundo plano, nunca con
//   await al final de la reproducción.
// - El interruptor "Sonido detecciones" (apagado por defecto) es la única
//   puerta: apagado, ningún sonido ni cambio de volumen.
//
// El sonido va por el stream de música (expo-av): el modo silencio de
// Android no silencia la música, solo hay que subir el volumen multimedia.
// No se toca el modo timbre ni No Molestar.
import { Platform } from 'react-native';
import { Audio } from 'expo-av';
import { VolumeManager } from 'react-native-volume-manager';

export type DetectionSoundKind = 'alert' | 'nodetect' | 'error';

const ALERT_SOUND = require('@/assets/sounds/alert.mp3'); // en registro o alerta personalizada
const NODETECT_SOUND = require('@/assets/sounds/nodetect.mp3'); // sin registro y sin alerta personalizada
const ERROR_SOUND = require('@/assets/sounds/error.mp3'); // no se detectó matrícula válida
const SCAN_SOUND = require('@/assets/sounds/scan.mp3'); // cada foto mientras escanea
const MIN_INTERVAL_MS = 400; // throttle entre sonidos: menor que el intervalo de vídeo (500 ms) para no descartar detecciones alternas de matrículas distintas; un sonido en curso sigue bloqueando por activeSound
// Ventana audible de cada sonido: pasado este tiempo solo se liberan las
// referencias de activeSound (la cola silenciosa restante no se corta de
// forma audible: alert suena fuerte ~300 ms, nodetect dura 144 ms en total).
const AUDIBLE_WINDOW_MS: Record<DetectionSoundKind, number> = { alert: 400, nodetect: 200, error: 400 };
const RESTORE_DELAY_MS = 1_500; // restaurar el volumen 1,5 s tras iniciar la reproducción

let enabled = false;
export const setDetectionSoundEnabled = (value: boolean) => {
  enabled = value;
};

let previousVolume: number | null = null;
let volumeBoosted = false;
let boostGeneration = 0;
let restoreTimer: ReturnType<typeof setTimeout> | null = null;
let videoSession = false;

let lastPlayAt = 0;
let activeSound: Audio.Sound | null = null;
let activeKind: DetectionSoundKind | null = null;

// A14: sonido "en creación": createAsync en vuelo sin activeSound aún.
// pendingKind marca su tipo para que la prioridad (alert/error sobre
// nodetect) se aplique también ahí; pendingGeneration cancela una
// creación en vuelo cuando la interrumpe otro sonido.
let pendingKind: DetectionSoundKind | null = null;
let pendingGeneration = 0;

// A14: descarga centralizada con guarda: un mismo Sound nunca se descarga
// dos veces (stopActiveSound, didJustFinish y la cancelación de una
// creación en vuelo podían coincidir sobre el mismo sonido).
const unloadedSounds = new WeakSet<Audio.Sound>();
const unloadSoundOnce = async (sound: Audio.Sound) => {
  if (unloadedSounds.has(sound)) return;
  unloadedSounds.add(sound);
  try {
    await sound.stopAsync();
  } catch {
    /* ya parado */
  }
  try {
    await sound.unloadAsync();
  } catch {
    /* ya descargado */
  }
};

// Canal de escaneo: un único Sound precargado y reutilizado. Separado del
// canal de detección para que ni el throttle ni un sonido en curso lo
// bloqueen, y para que un scan nunca pueda impedir alert/nodetect/error.
let scanSound: Audio.Sound | null = null;
let scanSoundLoading = false;
let scanSoundGeneration = 0; // subir en releaseScanSound: una precarga en vuelo no debe asignar un sonido ya liberado

const clearRestoreTimer = () => {
  if (restoreTimer) {
    clearTimeout(restoreTimer);
    restoreTimer = null;
  }
};

/** Sube el volumen multimedia a 1.0 guardando el anterior. Fire-and-forget. No-op si ya está subido, si el interruptor está apagado o en web. */
export const ensureDetectionVolumeBoosted = () => {
  if (!enabled || Platform.OS === 'web') return;
  if (volumeBoosted) {
    // Seguimos en ventana de escaneo: que no restaure en mitad del siguiente escaneo.
    clearRestoreTimer();
    return;
  }
  volumeBoosted = true;
  const generation = ++boostGeneration;
  void (async () => {
    try {
      const { volume } = await VolumeManager.getVolume();
      if (generation !== boostGeneration) return; // hubo un restore entre medias: no tocar
      previousVolume = volume;
      if (volume < 1) {
        await VolumeManager.setVolume(1.0, { type: 'music', showUI: false, playSound: false });
      }
    } catch (error) {
      console.error('Error subiendo volumen de detección:', error);
      volumeBoosted = false;
    }
  })();
};

/** Restaura el volumen guardado. Fire-and-forget. No-op si nunca se subió. */
export const restoreDetectionVolume = () => {
  if (!volumeBoosted) return;
  volumeBoosted = false;
  boostGeneration++;
  clearRestoreTimer();
  const previous = previousVolume;
  previousVolume = null;
  if (previous === null || previous >= 1) return;
  void VolumeManager.setVolume(previous, { type: 'music', showUI: false, playSound: false }).catch((error) =>
    console.error('Error restaurando volumen:', error),
  );
};

/** Programa la restauración del volumen tras RESTORE_DELAY_MS. Sin efecto si nunca se subió. */
export const scheduleDetectionVolumeRestore = () => {
  if (!volumeBoosted) return;
  clearRestoreTimer();
  restoreTimer = setTimeout(() => restoreDetectionVolume(), RESTORE_DELAY_MS);
};

/** Precarga el sonido de escaneo una sola vez. Fire-and-forget. No-op si el interruptor está apagado, en web, o si ya está cargado/cargando. */
export const preloadScanSound = () => {
  if (!enabled || Platform.OS === 'web' || scanSound || scanSoundLoading) return;
  scanSoundLoading = true;
  const generation = scanSoundGeneration;
  void (async () => {
    try {
      const { sound } = await Audio.Sound.createAsync(SCAN_SOUND);
      // Sin descarga al terminar: el Sound se reutiliza en cada foto con
      // playFromPositionAsync(0); se libera con releaseScanSound().
      if (generation === scanSoundGeneration) {
        scanSound = sound;
      } else {
        // Se liberó mientras cargaba: descargar el sonido huérfano.
        await sound.unloadAsync().catch(() => {
          /* ya descargado */
        });
      }
    } catch (error) {
      console.error('Error precargando sonido de escaneo:', error);
    } finally {
      scanSoundLoading = false;
    }
  })();
};

/** Corta el sonido de escaneo si está sonando, sin descargarlo (se reutiliza). Fire-and-forget. */
export const stopScanSound = () => {
  const sound = scanSound;
  if (!sound) return;
  void sound.stopAsync().catch(() => {
    /* ya parado */
  });
};

/** Descarga el sonido de escaneo precargado. Al salir de Cámara / ir a segundo plano. Fire-and-forget. */
export const releaseScanSound = () => {
  const sound = scanSound;
  scanSound = null;
  scanSoundLoading = false;
  scanSoundGeneration++;
  if (!sound) return;
  void (async () => {
    try {
      await sound.stopAsync();
    } catch {
      /* ya parado */
    }
    try {
      await sound.unloadAsync();
    } catch {
      /* ya descargado */
    }
  })();
};

/** Sonido de cada foto mientras se escanea (manual y vídeo). Fire-and-forget, sin await ni throttle de detección: reutiliza el Sound precargado. No suena si hay un sonido de detección activo; si aún no está precargado, inicia la precarga y sonará en la siguiente foto. */
export const playScanSound = () => {
  if (!enabled || Platform.OS === 'web') return;
  if (activeSound) return; // un sonido de detección tiene prioridad: el scan no se lanza
  ensureDetectionVolumeBoosted(); // por si llega sin pasar por la ventana de subida
  const sound = scanSound;
  if (!sound) {
    preloadScanSound();
    return;
  }
  void sound.playFromPositionAsync(0).catch((error) => console.error('Error reproduciendo sonido de escaneo:', error));
};

/** Modo vídeo: mantener el volumen subido mientras dure. Modo manual: no llamar. */
export const beginVideoVolumeSession = () => {
  videoSession = true;
  ensureDetectionVolumeBoosted();
  preloadScanSound(); // entrar en vídeo: el scan debe estar listo para la primera foto
};

/** Salir de vídeo / salir de Cámara / segundo plano. */
export const endVideoVolumeSession = () => {
  videoSession = false;
  restoreDetectionVolume();
};

const stopActiveSound = async () => {
  const sound = activeSound;
  activeSound = null;
  activeKind = null;
  if (!sound) return;
  await unloadSoundOnce(sound);
};

/** Reproduce alert/nodetect/error sin bloquear al llamador. Un alert o un error interrumpe un nodetect en curso; el resto de sonidos simultáneos se descarta. Cortar el scan en curso tiene prioridad sobre sonar: el aviso no espera. */
export const playDetectionSound = (kind: DetectionSoundKind) => {
  if (!enabled || Platform.OS === 'web') return;
  stopScanSound(); // si suena el scan, cortarlo: el sonido de detección manda
  ensureDetectionVolumeBoosted(); // por si el sonido llega sin pasar por la ventana de subida
  const now = Date.now();
  // A14: la prioridad se aplica también a una creación en vuelo
  // (pendingKind), no solo a un sonido ya activo.
  const inFlightKind = activeKind ?? pendingKind;
  if (activeSound || pendingKind) {
    if ((kind === 'alert' || kind === 'error') && inFlightKind === 'nodetect') {
      // Interrumpir también la creación en vuelo: su sonido se descarga
      // al resolver, sin llegar a sonar ni a asignarse como activo.
      if (activeSound) void stopActiveSound();
      if (pendingKind) {
        pendingGeneration++;
        pendingKind = null;
      }
    } else {
      return; // throttle: no apilar sonidos en vídeo (foto cada 0,5-1 s)
    }
  } else if (now - lastPlayAt < MIN_INTERVAL_MS) {
    return;
  }
  lastPlayAt = now;
  const generation = pendingGeneration;
  pendingKind = kind;
  void (async () => {
    let createdSound: Audio.Sound | null = null;
    try {
      const source = kind === 'alert' ? ALERT_SOUND : kind === 'error' ? ERROR_SOUND : NODETECT_SOUND;
      const { sound } = await Audio.Sound.createAsync(source);
      createdSound = sound;
      if (generation !== pendingGeneration) {
        // Cancelado mientras se creaba (lo interrumpió otro sonido):
        // descargar el huérfano sin asignarlo ni reproducirlo.
        await unloadSoundOnce(sound);
        return;
      }
      pendingKind = null;
      activeSound = sound;
      activeKind = kind;
      sound.setOnPlaybackStatusUpdate((status) => {
        if (status.isLoaded && status.didJustFinish) {
          void (async () => {
            if (activeSound === sound) {
              activeSound = null;
              activeKind = null;
            }
            await unloadSoundOnce(sound);
          })();
        }
      });
      await sound.playAsync();
      // Liberar activeSound tras la parte audible, no al fin del archivo
      // (ver cabecera): si ya no es el sonido activo, no tocar nada.
      setTimeout(() => {
        if (activeSound === sound) {
          activeSound = null;
          activeKind = null;
        }
      }, AUDIBLE_WINDOW_MS[kind]);
      // Manual: restaurar tras la reproducción con temporizador, sin await.
      // Vídeo: no restaurar; el volumen se mantiene hasta endVideoVolumeSession().
      if (!videoSession) {
        scheduleDetectionVolumeRestore();
      }
    } catch (error) {
      console.error('Error reproduciendo sonido de detección:', error);
      // A14: solo limpiar lo propio de este intento: otro sonido puede
      // haberse activado mientras este fallaba.
      if (generation === pendingGeneration && pendingKind === kind) pendingKind = null;
      if (createdSound && activeSound === createdSound) {
        activeSound = null;
        activeKind = null;
      }
    }
  })();
};
