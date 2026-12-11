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
//     por el canal de detección: el throttle de 400 ms y el player único lo
//     bloquearían y, peor, un scan en curso impediría alert/nodetect/error.
//     Es un único player precargado una sola vez (al enfocar Cámara / entrar
//     en vídeo) y reutilizado con seekTo(0) + play(): sin crear un player
//     por foto y sin throttle de detección. Si suena un sonido de detección
//     (o está activo), el scan se corta o no se lanza; nunca al revés.
// - activePlayer se libera tras la parte audible (400 ms alert/error,
//   200 ms nodetect), no al fin del archivo: alert.mp3 tiene ~1,8 s de cola
//   silenciosa y lo mantenía ocupado ~2,1 s, bloqueando cualquier nodetect
//   en ese tiempo. Solo se liberan las referencias; la cola silenciosa
//   sigue sonando (inaudible) y el player se libera en didJustFinish.
// - El volumen se restaura con temporizador en segundo plano, nunca con
//   await al final de la reproducción.
// - El interruptor "Sonido detecciones" (apagado por defecto) es la única
//   puerta: apagado, ningún sonido ni cambio de volumen.
//
// El sonido va por el stream de música (expo-audio): el modo silencio de
// Android no silencia la música, solo hay que subir el volumen multimedia.
// No se toca el modo timbre ni No Molestar.
//
// Fase 4 (C17): migrado de expo-av a expo-audio 1.1.x. Diferencias con
// expo-av que afectan a este módulo:
// - createAudioPlayer(source) es síncrono: crea el player y empieza a
//   cargar en segundo plano; play() ya se puede llamar (el nativo arranca
//   al terminar la carga). La creación y la asignación del player activo
//   son atómicas en la misma llamada, así que desaparece la carrera A14:
//   ya no hay "creación en vuelo" que interrumpir (sin pendingKind ni
//   pendingGeneration) ni player huérfano que liberar al resolver.
// - Sound -> AudioPlayer: playAsync() -> play(), stopAsync() -> pause(),
//   playFromPositionAsync(ms) -> seekTo(s) + play(), unloadAsync() ->
//   remove(). En expo-audio 1.1.x no existe release(): remove() es la
//   forma documentada de liberar el player.
// - setOnPlaybackStatusUpdate(cb) -> addListener('playbackStatusUpdate',
//   cb) con status.didJustFinish; la suscripción se guarda para poder
//   retirarla al interrumpir el sonido activo.
// - seekTo usa segundos (playFromPositionAsync usaba ms); aquí siempre
//   es 0, así que el valor no cambia.
// - expo-audio no reinicia la posición al terminar: un player que llega
//   al final queda pausado al final, por eso el scan hace seekTo(0)
//   antes de cada play(). Los players de detección son de un solo uso y
//   se liberan al terminar, así que no les afecta.
import { Platform } from 'react-native';
import { createAudioPlayer } from 'expo-audio';
import type { AudioPlayer, AudioStatus } from 'expo-audio';
import { VolumeManager } from 'react-native-volume-manager';

export type DetectionSoundKind = 'alert' | 'nodetect' | 'error';

const ALERT_SOUND = require('@/assets/sounds/alert.mp3'); // en registro o alerta personalizada
const NODETECT_SOUND = require('@/assets/sounds/nodetect.mp3'); // sin registro y sin alerta personalizada
const ERROR_SOUND = require('@/assets/sounds/error.mp3'); // no se detectó matrícula válida
const SCAN_SOUND = require('@/assets/sounds/scan.mp3'); // cada foto mientras escanea
const MIN_INTERVAL_MS = 400; // throttle entre sonidos: menor que el intervalo de vídeo (500 ms) para no descartar detecciones alternas de matrículas distintas; un sonido en curso sigue bloqueando por activePlayer
// Ventana audible de cada sonido: pasado este tiempo solo se liberan las
// referencias de activePlayer (la cola silenciosa restante no se corta de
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
let activePlayer: AudioPlayer | null = null;
let activeKind: DetectionSoundKind | null = null;
let activeStatusSub: { remove: () => void } | null = null;

// Descarga centralizada con guarda: un mismo player nunca se libera dos
// veces (stopActivePlayer y didJustFinish podían coincidir sobre el mismo
// player). Con la creación síncrona ya no hay huérfanos en vuelo (A14),
// pero la guarda sigue cubriendo la doble liberación del player activo.
const releasedPlayers = new WeakSet<AudioPlayer>();
const releasePlayerOnce = (player: AudioPlayer) => {
  if (releasedPlayers.has(player)) return;
  releasedPlayers.add(player);
  try {
    player.pause();
  } catch {
    /* ya parado */
  }
  try {
    player.remove();
  } catch {
    /* ya liberado */
  }
};

// Canal de escaneo: un único player precargado y reutilizado. Separado del
// canal de detección para que ni el throttle ni un sonido en curso lo
// bloqueen, y para que un scan nunca pueda impedir alert/nodetect/error.
let scanPlayer: AudioPlayer | null = null;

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

/** Precarga el sonido de escaneo una sola vez. Síncrono (createAudioPlayer no es async). No-op si el interruptor está apagado, en web, o si ya está cargado. */
export const preloadScanSound = () => {
  if (!enabled || Platform.OS === 'web' || scanPlayer) return;
  try {
    scanPlayer = createAudioPlayer(SCAN_SOUND);
    // Sin liberación al terminar: el player se reutiliza en cada foto con
    // seekTo(0) + play(); se libera con releaseScanSound().
  } catch (error) {
    console.error('Error precargando sonido de escaneo:', error);
  }
};

/** Corta el sonido de escaneo si está sonando, sin liberarlo (se reutiliza). */
export const stopScanSound = () => {
  const player = scanPlayer;
  if (!player) return;
  try {
    player.pause();
    // seekTo devuelve una promesa: fire-and-forget, sin await. La
    // siguiente foto vuelve a hacer seekTo(0) antes de play() de todos
    // modos; esto solo deja el player al inicio si se corta a mitad.
    void player.seekTo(0);
  } catch {
    /* ya parado */
  }
};

/** Descarga el sonido de escaneo precargado. Al salir de Cámara / ir a segundo plano. */
export const releaseScanSound = () => {
  const player = scanPlayer;
  scanPlayer = null;
  if (!player) return;
  releasePlayerOnce(player);
};

/** Sonido de cada foto mientras se escanea (manual y vídeo). Fire-and-forget, sin await ni throttle de detección: reutiliza el player precargado. No suena si hay un sonido de detección activo; si aún no está precargado, inicia la precarga y sonará en la siguiente foto. */
export const playScanSound = () => {
  if (!enabled || Platform.OS === 'web') return;
  if (activePlayer) return; // un sonido de detección tiene prioridad: el scan no se lanza
  ensureDetectionVolumeBoosted(); // por si llega sin pasar por la ventana de subida
  const player = scanPlayer;
  if (!player) {
    preloadScanSound();
    return;
  }
  try {
    // seekTo(0) + play() es el patrón documentado de expo-audio para
    // reutilizar un player de efecto corto (antes playFromPositionAsync(0),
    // en ms; seekTo va en segundos, pero el valor es 0 en ambos casos).
    void player.seekTo(0);
    player.play();
  } catch (error) {
    console.error('Error reproduciendo sonido de escaneo:', error);
  }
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

const stopActivePlayer = () => {
  const player = activePlayer;
  activePlayer = null;
  activeKind = null;
  if (activeStatusSub) {
    try {
      activeStatusSub.remove();
    } catch {
      /* ya retirada */
    }
    activeStatusSub = null;
  }
  if (!player) return;
  releasePlayerOnce(player);
};

/** Reproduce alert/nodetect/error sin bloquear al llamador. Un alert o un error interrumpe un nodetect en curso; el resto de sonidos simultáneos se descarta. Cortar el scan en curso tiene prioridad sobre sonar: el aviso no espera. */
export const playDetectionSound = (kind: DetectionSoundKind) => {
  if (!enabled || Platform.OS === 'web') return;
  stopScanSound(); // si suena el scan, cortarlo: el sonido de detección manda
  ensureDetectionVolumeBoosted(); // por si el sonido llega sin pasar por la ventana de subida
  const now = Date.now();
  // Con createAudioPlayer síncrono no hay creación en vuelo: la prioridad
  // se decide solo sobre el player activo (antes, A14, también sobre
  // pendingKind). La creación y la asignación son atómicas, así que dos
  // llamadas no pueden asignar activePlayer dos veces ni dejar huérfanos.
  if (activePlayer) {
    if ((kind === 'alert' || kind === 'error') && activeKind === 'nodetect') {
      stopActivePlayer(); // interrumpe el nodetect en curso y lo libera
    } else {
      return; // throttle: no apilar sonidos en vídeo (foto cada 0,5-1 s)
    }
  } else if (now - lastPlayAt < MIN_INTERVAL_MS) {
    return;
  }
  lastPlayAt = now;
  let player: AudioPlayer | null = null;
  try {
    const source = kind === 'alert' ? ALERT_SOUND : kind === 'error' ? ERROR_SOUND : NODETECT_SOUND;
    player = createAudioPlayer(source);
    activePlayer = player;
    activeKind = kind;
    const sub = player.addListener('playbackStatusUpdate', (status: AudioStatus) => {
      if (status.didJustFinish) {
        // Retirar la suscripción propia (no la activa: puede ser ya de
        // otro sonido si este terminó tras soltar las referencias).
        if (activeStatusSub === sub) activeStatusSub = null;
        try {
          sub.remove();
        } catch {
          /* ya retirada */
        }
        if (activePlayer === player) {
          activePlayer = null;
          activeKind = null;
        }
        // player es let capturado en el cierre: TS 6 ya no lo estrecha a
        // no-nulo aquí. En la práctica nunca es null (si createAudioPlayer
        // lanza, el listener no se registra), la guarda es solo de tipos.
        if (player) releasePlayerOnce(player);
      }
    });
    activeStatusSub = sub;
    player.play();
    // Liberar activePlayer tras la parte audible, no al fin del archivo
    // (ver cabecera): si ya no es el player activo, no tocar nada.
    setTimeout(() => {
      if (activePlayer === player) {
        activePlayer = null;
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
    // Solo limpiar lo propio de este intento: si el fallo llega tras
    // asignar el player activo, liberarlo para no dejarlo roto y activo.
    if (player && activePlayer === player) {
      activePlayer = null;
      activeKind = null;
      if (activeStatusSub) {
        try {
          activeStatusSub.remove();
        } catch {
          /* ya retirada */
        }
        activeStatusSub = null;
      }
      releasePlayerOnce(player);
    }
  }
};
