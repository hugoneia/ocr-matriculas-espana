import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// react-native, expo-audio y react-native-volume-manager son dependencias
// nativas: se mockean para probar la lógica (throttle, prioridades y
// canales) en entorno node. Los `require("@/assets/sounds/*.mp3")` del
// módulo se resuelven con el alias `@` de vitest.config.ts y vitest los
// trata como assets (devuelve su ruta), sin cargar audio real.
const createdPlayers = vi.hoisted(() => [] as any[]);

const volumeMocks = vi.hoisted(() => ({
  getVolume: vi.fn(async () => ({ volume: 0.5 })),
  setVolume: vi.fn(async () => undefined),
}));

// Fase 4 (C17): expo-audio crea el player de forma síncrona con
// createAudioPlayer (antes expo-av, Audio.Sound.createAsync): el mock
// devuelve el player directamente, sin promesa. play/pause/seekTo/remove
// son los métodos de AudioPlayer 1.1.x; addListener devuelve una
// suscripción con remove() (didJustFinish no se emite en estos tests).
const audioMocks = vi.hoisted(() => {
  // TS 6 infiere vi.fn(() => ...) como Mock<() => ...> (calls: []); con
  // un parámetro tipado, calls[index][0] es la fuente del sonido.
  const createAudioPlayer = vi.fn((_source: unknown) => {
    const player = {
      play: vi.fn(() => undefined),
      pause: vi.fn(() => undefined),
      seekTo: vi.fn(async () => undefined),
      remove: vi.fn(() => undefined),
      addListener: vi.fn(() => ({ remove: vi.fn() })),
    };
    createdPlayers.push(player);
    return player;
  });
  return { createAudioPlayer };
});

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("expo-audio", () => ({
  createAudioPlayer: audioMocks.createAudioPlayer,
}));
vi.mock("react-native-volume-manager", () => ({
  VolumeManager: volumeMocks,
}));

// Vacía la cola de microtareas (las IIFE fire-and-forget del módulo) sin
// avanzar los temporizadores de 400/1500 ms.
const flush = async () => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
  await vi.advanceTimersByTimeAsync(0);
};

const soundSource = (index: number): string =>
  String(audioMocks.createAudioPlayer.mock.calls[index][0]);

let mod: typeof import("./detection-sound");

beforeEach(async () => {
  // Estado nuevo del módulo en cada test (enabled, lastPlayAt,
  // activePlayer, scanPlayer): sin esto los tests se contaminan.
  vi.resetModules();
  createdPlayers.length = 0;
  audioMocks.createAudioPlayer.mockClear();
  volumeMocks.getVolume.mockClear();
  volumeMocks.setVolume.mockClear();
  vi.useFakeTimers();
  mod = await import("./detection-sound");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("playDetectionSound", () => {
  it("no suena si el interruptor está apagado", async () => {
    mod.playDetectionSound("alert");
    await flush();

    expect(audioMocks.createAudioPlayer).not.toHaveBeenCalled();
    expect(volumeMocks.getVolume).not.toHaveBeenCalled();
  });

  it("con el interruptor encendido suena alert y sube el volumen a 1.0", async () => {
    mod.setDetectionSoundEnabled(true);
    mod.playDetectionSound("alert");
    await flush();

    expect(audioMocks.createAudioPlayer).toHaveBeenCalledTimes(1);
    expect(soundSource(0)).toContain("alert");
    expect(createdPlayers[0].play).toHaveBeenCalledTimes(1);
    expect(volumeMocks.getVolume).toHaveBeenCalled();
    expect(volumeMocks.setVolume).toHaveBeenCalledWith(1.0, {
      type: "music",
      showUI: false,
      playSound: false,
    });
  });

  it("descarta un segundo sonido dentro de 400 ms y lo admite pasado ese tiempo", async () => {
    mod.setDetectionSoundEnabled(true);
    mod.playDetectionSound("alert");
    await flush();

    // Sonido en curso: el segundo alert se descarta.
    mod.playDetectionSound("alert");
    await flush();
    expect(audioMocks.createAudioPlayer).toHaveBeenCalledTimes(1);

    // Pasada la ventana audible (400 ms) y el throttle, vuelve a sonar.
    await vi.advanceTimersByTimeAsync(500);
    mod.playDetectionSound("alert");
    await flush();
    expect(audioMocks.createAudioPlayer).toHaveBeenCalledTimes(2);
  });

  it("alert interrumpe un nodetect en curso", async () => {
    mod.setDetectionSoundEnabled(true);
    mod.playDetectionSound("nodetect");
    await flush();
    expect(audioMocks.createAudioPlayer).toHaveBeenCalledTimes(1);
    const nodetectPlayer = createdPlayers[0];

    mod.playDetectionSound("alert");
    await flush();

    expect(audioMocks.createAudioPlayer).toHaveBeenCalledTimes(2);
    expect(soundSource(1)).toContain("alert");
    expect(nodetectPlayer.pause).toHaveBeenCalled();
    expect(nodetectPlayer.remove).toHaveBeenCalled();
  });

  it("error interrumpe un nodetect en curso", async () => {
    mod.setDetectionSoundEnabled(true);
    mod.playDetectionSound("nodetect");
    await flush();

    mod.playDetectionSound("error");
    await flush();

    expect(audioMocks.createAudioPlayer).toHaveBeenCalledTimes(2);
    expect(soundSource(1)).toContain("error");
    expect(createdPlayers[0].pause).toHaveBeenCalled();
    expect(createdPlayers[0].remove).toHaveBeenCalled();
  });

  it("nodetect no interrumpe un alert en curso", async () => {
    mod.setDetectionSoundEnabled(true);
    mod.playDetectionSound("alert");
    await flush();

    mod.playDetectionSound("nodetect");
    await flush();

    expect(audioMocks.createAudioPlayer).toHaveBeenCalledTimes(1);
    expect(createdPlayers[0].pause).not.toHaveBeenCalled();
    expect(createdPlayers[0].remove).not.toHaveBeenCalled();
  });
});

describe("canal de escaneo (scan)", () => {
  it("no suena si el interruptor está apagado", async () => {
    mod.playScanSound();
    await flush();

    expect(audioMocks.createAudioPlayer).not.toHaveBeenCalled();
  });

  it("precarga el sonido en la primera foto y lo reutiliza en las siguientes", async () => {
    mod.setDetectionSoundEnabled(true);

    mod.playScanSound();
    await flush();
    expect(audioMocks.createAudioPlayer).toHaveBeenCalledTimes(1);
    expect(soundSource(0)).toContain("scan");

    mod.playScanSound();
    await flush();
    expect(audioMocks.createAudioPlayer).toHaveBeenCalledTimes(1);
    // seekTo(0) + play(): el patrón de expo-audio para reutilizar un
    // player de efecto corto (antes playFromPositionAsync(0), en ms).
    expect(createdPlayers[0].seekTo).toHaveBeenCalledTimes(1);
    expect(createdPlayers[0].seekTo).toHaveBeenCalledWith(0);
    expect(createdPlayers[0].play).toHaveBeenCalledTimes(1);
  });

  it("un sonido de detección activo bloquea el scan", async () => {
    mod.setDetectionSoundEnabled(true);
    mod.playScanSound();
    await flush();

    // Segunda foto: el scan ya está precargado y suena.
    mod.playScanSound();
    await flush();
    expect(createdPlayers[0].play).toHaveBeenCalledTimes(1);

    mod.playDetectionSound("alert");
    await flush();

    // Con la alerta activa, el scan no se lanza.
    mod.playScanSound();
    await flush();
    expect(createdPlayers[0].play).toHaveBeenCalledTimes(1);
  });
});
