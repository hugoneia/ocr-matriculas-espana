// Sonido de detecciones y subida automática del volumen multimedia.
//
// Diseño para no afectar al rendimiento del escaneo:
// - Todo es fire-and-forget: el llamador nunca hace await de audio ni de
//   volumen. Subir el volumen y reproducir corren en segundo plano.
// - Un solo sonido activo a la vez; un alert en registro interrumpe un
//   nodetect en curso, el resto de sonidos dentro de 400 ms se descarta
//   (en vídeo llega una foto cada 0,5-1 s y no se pueden acumular).
// - activeSound se libera tras la parte audible (400 ms alert / 200 ms
//   nodetect), no al fin del archivo: alert.mp3 tiene ~1,8 s de cola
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

export type DetectionSoundKind = 'alert' | 'nodetect';

const ALERT_SOUND = require('@/assets/sounds/alert.mp3'); // en registro o alerta personalizada
const NODETECT_SOUND = require('@/assets/sounds/nodetect.mp3'); // sin registro y sin alerta personalizada
const MIN_INTERVAL_MS = 400; // throttle entre sonidos: menor que el intervalo de vídeo (500 ms) para no descartar detecciones alternas de matrículas distintas; un sonido en curso sigue bloqueando por activeSound
// Ventana audible de cada sonido: pasado este tiempo solo se liberan las
// referencias de activeSound (la cola silenciosa restante no se corta de
// forma audible: alert suena fuerte ~300 ms, nodetect dura 144 ms en total).
const AUDIBLE_WINDOW_MS: Record<DetectionSoundKind, number> = { alert: 400, nodetect: 200 };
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

/** Modo vídeo: mantener el volumen subido mientras dure. Modo manual: no llamar. */
export const beginVideoVolumeSession = () => {
  videoSession = true;
  ensureDetectionVolumeBoosted();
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

/** Reproduce alert/nodetect sin bloquear al llamador. Un alert interrumpe un nodetect en curso; el resto de sonidos simultáneos se descarta. */
export const playDetectionSound = (kind: DetectionSoundKind) => {
  if (!enabled || Platform.OS === 'web') return;
  ensureDetectionVolumeBoosted(); // por si el sonido llega sin pasar por la ventana de subida
  const now = Date.now();
  if (activeSound) {
    if (kind === 'alert' && activeKind === 'nodetect') {
      void stopActiveSound();
    } else {
      return; // throttle: no apilar sonidos en vídeo (foto cada 0,5-1 s)
    }
  } else if (now - lastPlayAt < MIN_INTERVAL_MS) {
    return;
  }
  lastPlayAt = now;
  void (async () => {
    try {
      const { sound } = await Audio.Sound.createAsync(kind === 'alert' ? ALERT_SOUND : NODETECT_SOUND);
      activeSound = sound;
      activeKind = kind;
      sound.setOnPlaybackStatusUpdate((status) => {
        if (status.isLoaded && status.didJustFinish) {
          void (async () => {
            if (activeSound === sound) {
              activeSound = null;
              activeKind = null;
            }
            try {
              await sound.unloadAsync();
            } catch {
              /* ya descargado */
            }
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
      activeSound = null;
      activeKind = null;
    }
  })();
};
