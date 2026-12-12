const { AndroidConfig, withAndroidManifest } = require("@expo/config-plugins");

/**
 * Pone android:launchMode="singleTask" en MainActivity.
 * Mismo plugin ya probado en license-plate-detector (LPD).
 *
 * OCR no declaraba launchMode, así que Android usaba el estándar:
 * cada vez que LPD (o el selector de compartir) entregaba un CSV a
 * OCR ya en ejecución, se creaba una SEGUNDA MainActivity de OCR
 * apilada sobre la tarea de la app que compartía, en vez de
 * reutilizar la existente. El usuario lo veía como "la interfaz de
 * LPD por encima de OCR, como dos copias": al pulsar atrás se
 * deshacía la pila actividad a actividad y, al recrearse una de
 * ellas, Router podía intentar navegar antes de montar el Root
 * Layout y cerrar la app.
 *
 * Con singleTask, Android reutiliza la MainActivity existente (o crea
 * su propia tarea en frío) y entrega el ACTION_SEND por onNewIntent,
 * que es el camino que ya procesa expo-share-intent con el parche de
 * with-safe-share-intent (listener-first + cola persistente). El
 * reenvío nativo a la tarea original de ese parche queda como defensa
 * por si una actividad no raíz recibiera el intent por otra vía; no
 * se retira para no tocar un flujo probado.
 *
 * La clave android.activityLaunchMode no existe en el esquema de Expo
 * (verificado en LPD) y se ignoraría en silencio, por eso hace falta
 * este plugin de manifest.
 */
module.exports = function withMainActivitySingleTask(config) {
  return withAndroidManifest(config, (config) => {
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(
      config.modResults
    );

    mainActivity.$["android:launchMode"] = "singleTask";

    return config;
  });
};
