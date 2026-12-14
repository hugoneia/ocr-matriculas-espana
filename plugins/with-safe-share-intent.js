const fs = require("fs");
const path = require("path");
const { AndroidConfig, withAndroidManifest, withDangerousMod } = require("@expo/config-plugins");

const oldSignature = `        @SuppressLint("Range")
        private fun getFileInfo(uri: Uri): Map<String, String?> {`;

const newSignature = `        @SuppressLint("Range")
        // OCR_SAFE_SHARE_INTENT_PATCH
        private fun getFileInfo(uri: Uri, fallbackMimeType: String? = null): Map<String, String?> {`;

const oldResolverNull = `            if (resolver == null) {
                notifyError("Cannot get resolver (getFileInfo)")
                return mapOf(
                    "contentUri" to uri.toString(),
                    "filePath" to instance?.getAbsolutePath(uri),
                )
            }`;

const newResolverNull = `            if (resolver == null) {
                notifyError("Cannot get resolver (getFileInfo)")
                return mapOf(
                    "contentUri" to uri.toString(),
                    "filePath" to instance?.getAbsolutePath(uri),
                    "mimeType" to (fallbackMimeType ?: "application/octet-stream"),
                )
            }`;

const oldQuery = `            val queryResult: Cursor = resolver.query(uri, null, null, null, null)!!
            queryResult.moveToFirst()
            val fileName = queryResult.getString(queryResult.getColumnIndex(OpenableColumns.DISPLAY_NAME))
            val fileSize = queryResult.getString(queryResult.getColumnIndex(OpenableColumns.SIZE))
            queryResult.close()

            val mimeType = resolver.getType(uri)!!`;

const newQuery = `            var fileName: String? = null
            var fileSize: String? = null
            var queryResult: Cursor? = null

            try {
                queryResult = resolver.query(uri, null, null, null, null)

                if (queryResult != null && queryResult.moveToFirst()) {
                    val nameColumn = queryResult.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeColumn = queryResult.getColumnIndex(OpenableColumns.SIZE)

                    if (nameColumn >= 0) {
                        fileName = queryResult.getString(nameColumn)
                    }

                    if (sizeColumn >= 0) {
                        fileSize = queryResult.getString(sizeColumn)
                    }
                } else {
                    notifyError("Cannot query file metadata for $uri")
                }
            } catch (error: Exception) {
                notifyError("Cannot read file metadata for $uri: \${error.message}")
            } finally {
                try {
                    queryResult?.close()
                } catch (error: Exception) {
                    Log.w(
                        "ExpoShareIntentModule",
                        "Cannot close file metadata cursor for $uri",
                        error
                    )
                }
            }

            val mimeType: String = try {
                resolver.getType(uri)
                    ?: fallbackMimeType
                    ?: "application/octet-stream"
            } catch (error: Exception) {
                notifyError("Cannot resolve MIME type for $uri: \${error.message}")
                fallbackMimeType ?: "application/octet-stream"
            }`;

const oldSend = `                        notifyShareIntent(mapOf( "files" to arrayOf(getFileInfo(uri), "type" to "file")))`;

const newSend = `                        notifyShareIntent(mapOf(
                            "files" to listOf(getFileInfo(uri, intent.type)),
                            "type" to "file"
                        ))`;

const oldMultiple = `                        notifyShareIntent(mapOf( "files" to uris.map { getFileInfo(it) }, "type" to "file"))`;

const newMultiple = `                        notifyShareIntent(mapOf(
                            "files" to uris.map { getFileInfo(it, intent.type) },
                            "type" to "file"
                        ))`;

function replaceOnce(source, oldText, newText, label) {
  const count = source.split(oldText).length - 1;
  if (count !== 1) {
    throw new Error(
      "No se reconoce exactamente una vez el bloque " +
      label + ". Coincidencias: " + count
    );
  }
  return source.replace(oldText, newText);
}

function kotlinBracePairs(source) {
  const stack = [];
  const pairs = new Map();
  let state = "normal";
  let blockDepth = 0;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i], n = source[i + 1], n2 = source[i + 2];
    if (state === "line") { if (c === "\n") state = "normal"; continue; }
    if (state === "block") {
      if (c === "/" && n === "*") { blockDepth += 1; i += 1; }
      else if (c === "*" && n === "/") { blockDepth -= 1; i += 1; if (blockDepth === 0) state = "normal"; }
      continue;
    }
    if (state === "string" || state === "char") {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if ((state === "string" && c === '"' ) || (state === "char" && c === "'")) state = "normal";
      continue;
    }
    if (state === "triple") { if (c === '"' && n === '"' && n2 === '"') { state = "normal"; i += 2; } continue; }
    if (c === "/" && n === "/") { state = "line"; i += 1; continue; }
    if (c === "/" && n === "*") { state = "block"; blockDepth = 1; i += 1; continue; }
    if (c === '"' && n === '"' && n2 === '"') { state = "triple"; i += 2; continue; }
    if (c === '"') { state = "string"; escaped = false; continue; }
    if (c === "'") { state = "char"; escaped = false; continue; }
    if (c === "{") stack.push(i);
    else if (c === "}") { if (!stack.length) throw new Error("Kotlin: llave de cierre sin apertura."); const open = stack.pop(); pairs.set(open, i); }
  }
  if (state === "block" || state === "string" || state === "triple" || state === "char" || stack.length) throw new Error("Kotlin: estructura de llaves o literales incompleta.");
  return pairs;
}

function findMatchingKotlinBrace(source, openIndex) {
  const close = kotlinBracePairs(source).get(openIndex);
  if (close === undefined) throw new Error("Kotlin: no se encuentra la llave de cierre.");
  return close;
}

function replaceKotlinIfBlock(source, condition, replacement, label) {
  const first = source.indexOf(condition);
  if (first < 0 || source.indexOf(condition, first + condition.length) >= 0) throw new Error("No se reconoce una única condición Kotlin: " + label);
  const openIndex = first + condition.lastIndexOf("{");
  const closeIndex = findMatchingKotlinBrace(source, openIndex);
  const lineStart = source.lastIndexOf("\n", first) + 1;
  const indent = source.slice(lineStart, first);
  if (!/^[ \t]*$/.test(indent)) throw new Error("Indentación Kotlin inesperada: " + label);
  return source.slice(0, lineStart) + replacement(indent) + source.slice(closeIndex + 1);
}

function assertBalancedKotlinBraces(source) {
  kotlinBracePairs(source);
  const required = [["class ExpoShareIntentModule", 1], ["ModuleDefinition {", 1], ["OnNewIntent {", 1], ["OnCreate {", 1], ["OnDestroy {", 1]];
  for (const [token, expected] of required) {
    const actual = source.split(token).length - 1;
    if (actual !== expected) throw new Error("Kotlin: " + token + " debe aparecer " + expected + " vez; aparece " + actual);
  }
  return true;
}

function applyNullableTargetFilePatch(source) {
  const marker = "OCR_NONNULL_TARGET_FILE_FOR_STREAM";
  const oldBlock = `            resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(targetFile).use { fileOut ->
                    input.copyTo(fileOut)
                }
            }
            return targetFile.path`;

  const newBlock = `            // ${marker}
            val outputFile = targetFile ?: return null
            resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(outputFile).use { fileOut ->
                    input.copyTo(fileOut)
                }
            }
            return outputFile.path`;

  if (source.includes(marker)) {
    if (
      !source.includes("val outputFile = targetFile ?: return null") ||
      !source.includes("FileOutputStream(outputFile)") ||
      !source.includes("return outputFile.path")
    ) {
      throw new Error("La corrección nullable existente está incompleta.");
    }
    return source;
  }

  const matches = source.split(oldBlock).length - 1;
  if (matches !== 1) {
    throw new Error(
      "Se esperaba exactamente un bloque getDataColumn original; encontrados: " + matches
    );
  }

  return source.replace(oldBlock, newBlock);
}

function countText(source, value) {
  if (typeof source !== "string" || typeof value !== "string") {
    throw new Error("countText requiere dos cadenas de texto.");
  }
  return source.split(value).length - 1;
}
function applySingletonLifecyclePatch(source) {
  const marker = "OCR_PRIMARY_MODULE_LIFECYCLE";

  const oldBlock = `        OnCreate {
            instance = this@ExpoShareIntentModule
        }

        OnDestroy {
            instance = null
        }`;

  // Bloque generado por la versión anterior del parche: conservaba el
  // primer módulo y luego lo anulaba al destruirse su actividad. En el
  // salto A→B, OnCreate(B) se ejecuta antes que OnDestroy(A): B conservaba
  // instance = A y OnDestroy(A) la ponía a null, así que B quedaba sin
  // módulo y el intent moría en la NPE de notifyShareIntent (instance!!).
  const oldPatchedBlock = `        OnCreate {
            // OCR_PRIMARY_MODULE_LIFECYCLE_CREATE
            if (instance == null) {
                instance = this@ExpoShareIntentModule
                Log.i("OCRShareIntent", "Módulo principal registrado")
            } else {
                Log.i("OCRShareIntent", "Se conserva el módulo principal existente")
            }
        }

        OnDestroy {
            // OCR_PRIMARY_MODULE_LIFECYCLE_DESTROY
            if (instance === this@ExpoShareIntentModule) {
                instance = null
                Log.i("OCRShareIntent", "Módulo principal liberado")
            } else {
                Log.i("OCRShareIntent", "Se ignora destrucción de módulo no propietario")
            }
        }`;

  // El módulo más reciente asume instance sin condiciones: OnCreate se
  // ejecuta en orden de creación de actividad, así que el último creado es
  // el vivo. OnDestroy solo libera si el que se destruye es el propietario
  // actual, para que la destrucción de A no anule el módulo de B.
  const newBlock = `        OnCreate {
            // OCR_PRIMARY_MODULE_LIFECYCLE_CREATE
            instance = this@ExpoShareIntentModule
            Log.i("OCRShareIntent", "Módulo principal registrado (actividad más reciente)")
        }

        OnDestroy {
            // OCR_PRIMARY_MODULE_LIFECYCLE_DESTROY
            if (instance === this@ExpoShareIntentModule) {
                instance = null
                Log.i("OCRShareIntent", "Módulo principal liberado")
            } else {
                Log.i("OCRShareIntent", "Se ignora destrucción de módulo no propietario")
            }
        }`;

  if (source.includes(marker)) {
    const valid =
      source.includes("Módulo principal registrado (actividad más reciente)") &&
      source.includes("instance = this@ExpoShareIntentModule") &&
      source.includes("instance === this@ExpoShareIntentModule") &&
      source.includes("Se ignora destrucción de módulo no propietario") &&
      !source.includes("Se conserva el módulo principal existente");

    if (valid) {
      if (source.includes(oldBlock)) {
        throw new Error("Hay un bloque de ciclo de vida antiguo sin transformar.");
      }

      return source;
    }

    // Versión anterior del parche (conservaba el primero): migrar al
    // nuevo bloque en el que el módulo más reciente asume instance.
    if (source.includes(oldPatchedBlock)) {
      return source.replace(oldPatchedBlock, newBlock);
    }

    throw new Error("El parche de ciclo de vida existente está incompleto.");
  }

  const matches = source.split(oldBlock).length - 1;

  if (matches !== 1) {
    throw new Error(
      "Se esperaba exactamente un bloque OnCreate/OnDestroy original; encontrados: " + matches
    );
  }

  return source.replace(oldBlock, newBlock);
}

function applyNotifyNullGuardPatch(source) {
  const marker = "OCR_NOTIFY_NULL_GUARD";

  const oldBlock = `        private fun notifyShareIntent(value: Any) {
            notifyState("pending")
            instance!!.sendEvent("onChange", mapOf("value" to value))
        }
        private fun notifyState(state: String) {
            instance!!.sendEvent("onStateChange", mapOf("value" to state))
        }
        private fun notifyError(message: String) {
            instance!!.sendEvent("onError", mapOf("value" to message))
        }`;

  // Si instance es null no hay módulo vivo al que emitir: se avisa en log
  // en vez de morir en una NPE silenciosa (instance!!) que pierde el
  // intent sin dejar rastro en JS. Con el ciclo de vida endurecido
  // (el módulo más reciente asume instance) este caso no debería darse
  // en el salto A→B; la guarda es defensa en profundidad.
  const newBlock = `        private fun notifyShareIntent(value: Any) {
            // ${marker}: sin módulo no hay a quién emitir; se registra el
            // aviso en vez de morir en una NPE silenciosa (instance!!).
            if (instance == null) {
                Log.w("OCRShareIntent", "notifyShareIntent sin módulo registrado (instance == null); intent no entregado")
                return
            }
            notifyState("pending")
            instance!!.sendEvent("onChange", mapOf("value" to value))
        }
        private fun notifyState(state: String) {
            val current = instance ?: return
            current.sendEvent("onStateChange", mapOf("value" to state))
        }
        private fun notifyError(message: String) {
            val current = instance ?: return
            current.sendEvent("onError", mapOf("value" to message))
        }`;

  if (source.includes(marker)) {
    const valid =
      source.includes("notifyShareIntent sin módulo registrado (instance == null)") &&
      countText(source, "val current = instance ?: return") === 2 &&
      !source.includes(oldBlock);

    if (!valid) {
      throw new Error("La guarda anti-NPE de notify existente está incompleta.");
    }

    return source;
  }

  const matches = source.split(oldBlock).length - 1;

  if (matches !== 1) {
    throw new Error(
      "No se reconoce exactamente un bloque notifyShareIntent/notifyState/notifyError original; encontrados: " + matches
    );
  }

  return source.replace(oldBlock, newBlock);
}


// Actividad trampolín de share-intent (2026-12-14, solución
// definitiva aprobada). Causa raíz probada con vídeo + bugreports:
// el selector de compartir entrega el ACTION_SEND dentro de la
// tarea emisora, sin FLAG_ACTIVITY_NEW_TASK (con
// NEW_DOCUMENT|MULTIPLE_TASK|FORWARD_RESULT), y Android crea una
// segunda MainActivity intrusa dentro de esa tarea ajena pese a
// launchMode singleTask: singleTask no impide una instancia en
// tarea ajena si el intent no pide tarea nueva. Esa intrusa monta
// una segunda superficie React/RootLayout en el mismo proceso,
// contamina el contenedor global de navegación y produce diálogos
// duplicados, mapa muerto tras importar y atrás revelando la
// emisora.
//
// Los intentos de interceptar en MainActivity.onCreate están
// descartados con evidencia en dispositivo: finish() sin
// super.onCreate crashea siempre con SuperNotCalledException, y
// super.onCreate()+finish() tampoco sirve porque en Expo SDK 57
// toda la superficie React se monta dentro de super.onCreate().
//
// La solución es que el SEND nunca llegue a MainActivity desde el
// selector: el único filtro ACTION_SEND CSV del manifiesto vive
// en ShareIntentTrampolineActivity, una actividad Kotlin plana
// (android.app.Activity, sin React, sin setContentView) generada
// por este plugin en el paquete de la app. El selector la crea en
// la tarea emisora, pero al no ser ReactActivity no monta JS, no
// arma el singleton de expo-share-intent (su listener de ciclo de
// vida solo corre en ReactActivity) y no emite nada. Valida que
// es ACTION_SEND con uno de los 4 MIME CSV registrados, reenvía
// una copia explícita a MainActivity con
// NEW_TASK|CLEAR_TOP|SINGLE_TOP y permiso de lectura, y se cierra
// con finish() tras un super.onCreate() normal.
//
// Frío (caso principal, destino cerrada): NEW_TASK crea la tarea
// propia con MainActivity como raíz; el listener arma el
// singleton con el intent y JS lo recoge con getShareIntent tras
// instalar los listeners (parche listener-first), diálogo a la
// primera tras force-stop. Caliente: NEW_TASK busca la tarea de
// la afinidad propia (la trampolín vive en la emisora, de otra
// afinidad), CLEAR_TOP limpia lo que haya sobre la raíz
// superviviente y el intent le llega como onNewIntent, una sola
// vez, a la única superficie React existente. Sin bucle: el
// reenvío es explícito a MainActivity y MainActivity ya no tiene
// filtro SEND, así que nada vuelve a la trampolín.
//
// Permiso de lectura del CSV: los grants de URI de Android son
// por UID, no por actividad, y trampolín y MainActivity comparten
// UID, así que el permiso concedido por el selector sobrevive al
// reenvío. Aun así el intent reenviado es copia del original
// (conserva data/tipo/extras/ClipData), lleva
// FLAG_GRANT_READ_URI_PERMISSION y la trampolín concede el
// permiso explícitamente con grantUriPermission para la URI de
// data, EXTRA_STREAM y ClipData. Se retiran los flags que ataban
// la instancia a la tarea emisora o que contaminarían la tarea
// propia (NEW_DOCUMENT, MULTIPLE_TASK, FORWARD_RESULT,
// PREVIOUS_IS_TOP, CLEAR_TASK, NO_HISTORY, EXCLUDE_FROM_RECENTS,
// TASK_ON_HOME, REORDER_TO_FRONT, LAUNCHED_FROM_HISTORY) y los
// grants que no hacen falta (escritura, persistente, prefijo).
//
// Manifiesto de la trampolín: exported=true (la invoca el
// selector), launchMode standard (cada SEND crea una instancia
// efímera que se cierra en onCreate), taskAffinity propia
// distinta de la de MainActivity, excludeFromRecents y noHistory
// (no deja tarea ni entrada en Recientes), tema translúcido sin
// preview y el mismo label/icono que MainActivity para que la
// única entrada del selector se vea igual que antes. Alcance:
// solo SEND CSV como estaba registrado; sin SEND_MULTIPLE ni
// VIEW nuevos. Los deep-links de scheme/OAuth (VIEW en
// MainActivity) y MAIN/LAUNCHER no se tocan.
//
// expo-share-intent se configura con disableAndroid:true en
// app.config.ts: verificado en 8.0.1 que eso solo salta sus mods
// de manifiesto (filtros SEND en MainActivity y atributos
// launchMode), sin desactivar el módulo nativo, que sigue
// llegando por autolinking (expo-module.config.json). Como
// defensa verificada, el mod de manifiesto de este plugin además
// retira cualquier acción SEND/SEND_MULTIPLE que quedara en
// MainActivity y comprueba que el SEND CSV queda solo en la
// trampolín; si no cuadra, el prebuild falla en vez de generar
// una APK con dos entradas en el selector.
//
// El módulo expo-share-intent ya no redirige ni clasifica por
// actividad actual: a handleShareIntent solo llega la raíz (frío
// por getShareIntent, caliente por onNewIntent). Se conservan el
// singleton, el consumo del intent, la cola de un hueco, el
// diálogo desde estado y los toasts explicativos.
const MODULE_NO_REDIRECT_MARKER = "OCR_NO_REDIRECT_IN_MODULE";
const TRAMPOLINE_ACTIVITY_NAME = ".ShareIntentTrampolineActivity";
const TRAMPOLINE_THEME_NAME = "ShareIntentTrampolineTheme";
const CSV_MIME_TYPES = [
  "text/csv",
  "application/csv",
  "application/vnd.ms-excel",
  "text/comma-separated-values",
];

function buildTrampolineActivity(packageName) {
  return `package ${packageName}

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log

// OCR_SHARE_TRAMPOLINE: actividad trampolín generada por
// plugins/with-safe-share-intent.js. Es la única actividad con
// filtro ACTION_SEND CSV: el selector la crea en la tarea
// emisora, pero al ser una Activity plana sin React no monta JS
// ni arma el singleton de expo-share-intent. Reenvía el CSV a
// MainActivity en la tarea propia y se cierra. No editar a mano:
// se regenera en cada prebuild.
class ShareIntentTrampolineActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val incoming = intent
        Log.i(
            TAG,
            "decision=trampolin-recibido taskId=" + taskId +
                " isTaskRoot=" + isTaskRoot +
                " action=" + incoming?.action +
                " type=" + incoming?.type +
                " flags=" + (incoming?.flags ?: 0)
        )
        try {
            if (incoming != null &&
                incoming.action == Intent.ACTION_SEND &&
                incoming.type != null &&
                incoming.type in CSV_MIME_TYPES
            ) {
                forwardToMainActivity(incoming)
                Log.i(TAG, "decision=trampolin-entregado-a-main origenTaskId=" + taskId)
            } else {
                // Solo se llega aquí por el filtro SEND CSV del
                // manifiesto; cualquier otra cosa se descarta sin
                // abrir la app ni montar React.
                Log.w(
                    TAG,
                    "decision=trampolin-descartado-no-send-csv action=" +
                        incoming?.action + " type=" + incoming?.type
                )
            }
        } catch (error: Exception) {
            Log.e(TAG, "decision=fallo-trampolin origenTaskId=" + taskId, error)
        }
        // Consumir el intent propio y cerrarse siempre: sin
        // setContentView, sin historia y sin entrada en Recientes.
        setIntent(Intent())
        finish()
    }

    private fun forwardToMainActivity(incoming: Intent) {
        val forwardedIntent = Intent(incoming).apply {
            component = ComponentName(
                this@ShareIntentTrampolineActivity,
                MainActivity::class.java
            )
            // El destino ya es explícito; un selector heredado
            // podría desviar la resolución.
            selector = null
            // Fuera los flags que ataban la instancia a la tarea
            // emisora o contaminarían la tarea propia; dentro
            // tarea propia, entrega a la raíz superviviente y
            // permiso de lectura del CSV.
            flags = (flags and REMOVE_FLAGS.inv()) or
                Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_GRANT_READ_URI_PERMISSION
        }
        grantReadPermission(incoming)
        startActivity(forwardedIntent)
    }

    // El grant de URI es por UID y MainActivity comparte UID con
    // esta actividad, así que el permiso del selector ya
    // sobrevive; la concesión explícita es defensa en
    // profundidad para data, EXTRA_STREAM y ClipData.
    private fun grantReadPermission(incoming: Intent) {
        val sharedUris = mutableListOf<Uri>()
        incoming.data?.let { sharedUris.add(it) }
        when (val stream = incoming.extras?.get(Intent.EXTRA_STREAM)) {
            is Uri -> sharedUris.add(stream)
            is ArrayList<*> ->
                stream.filterIsInstance<Uri>().forEach { sharedUris.add(it) }
        }
        incoming.clipData?.let { clip ->
            for (index in 0 until clip.itemCount) {
                clip.getItemAt(index).uri?.let { sharedUris.add(it) }
            }
        }
        for (uri in sharedUris) {
            try {
                grantUriPermission(
                    packageName,
                    uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION
                )
            } catch (error: Exception) {
                Log.w(TAG, "grantUriPermission fallo para URI compartida", error)
            }
        }
    }

    companion object {
        private const val TAG = "OCRShareIntent"

        private val CSV_MIME_TYPES = setOf(
            "text/csv",
            "application/csv",
            "application/vnd.ms-excel",
            "text/comma-separated-values"
        )

        private val REMOVE_FLAGS =
            Intent.FLAG_ACTIVITY_NEW_DOCUMENT or
                Intent.FLAG_ACTIVITY_MULTIPLE_TASK or
                Intent.FLAG_ACTIVITY_FORWARD_RESULT or
                Intent.FLAG_ACTIVITY_PREVIOUS_IS_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TASK or
                Intent.FLAG_ACTIVITY_NO_HISTORY or
                Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS or
                Intent.FLAG_ACTIVITY_TASK_ON_HOME or
                Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
                Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY or
                Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
                Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
    }
}
`;
}

const TRAMPOLINE_STYLES_XML = `<?xml version="1.0" encoding="utf-8"?>
<!-- OCR_SHARE_TRAMPOLINE: tema de la actividad trampolín de
     share-intent, generado por plugins/with-safe-share-intent.js.
     Translúcido, sin preview y sin dim: la trampolín se cierra en
     onCreate y no debe verse nada. No editar a mano. -->
<resources>
    <style name="${TRAMPOLINE_THEME_NAME}" parent="@android:style/Theme.Translucent.NoTitleBar">
        <item name="android:windowDisablePreview">true</item>
        <item name="android:windowNoTitle">true</item>
        <item name="android:windowBackground">@android:color/transparent</item>
        <item name="android:windowIsTranslucent">true</item>
        <item name="android:backgroundDimEnabled">false</item>
    </style>
</resources>
`;

function intentFilterActions(intentFilter) {
  return (intentFilter.action || []).map(
    (action) => action.$ && action.$["android:name"]
  );
}

// Mueve el filtro SEND CSV de MainActivity a la trampolín en el
// manifiesto generado y lo verifica: SEND solo en la trampolín
// (una sola entrada en el selector, con el label/icono de la
// app), sin SEND_MULTIPLE en ninguna actividad, y MainActivity
// conservando MAIN/LAUNCHER y los VIEW de deep-links/OAuth.
// Idempotente: una segunda pasada sobre el mismo manifiesto
// produce el mismo resultado. Si algo no cuadra, lanza y el
// prebuild falla en vez de generar una APK incorrecta.
function applyTrampolineManifest(androidManifest, packageName) {
  const application =
    AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  const mainActivity =
    AndroidConfig.Manifest.getMainActivityOrThrow(androidManifest);
  if (!Array.isArray(application.activity)) {
    application.activity = [];
  }

  // Retirar SEND/SEND_MULTIPLE de MainActivity (defensa por si
  // otro plugin los añadiera; con disableAndroid:true en
  // expo-share-intent no debería haber ninguno). Se conservan el
  // resto de acciones de cada filtro: MAIN/LAUNCHER y VIEW de
  // scheme/OAuth quedan intactos.
  let removedFromMain = 0;
  mainActivity["intent-filter"] = (mainActivity["intent-filter"] || [])
    .map((intentFilter) => {
      const actions = intentFilter.action || [];
      const kept = actions.filter((action) => {
        const name = action.$ && action.$["android:name"];
        const isShare =
          name === "android.intent.action.SEND" ||
          name === "android.intent.action.SEND_MULTIPLE";
        if (isShare) removedFromMain += 1;
        return !isShare;
      });
      return { ...intentFilter, action: kept };
    })
    .filter((intentFilter) => intentFilter.action.length > 0);

  const mainActions = (mainActivity["intent-filter"] || []).flatMap(
    intentFilterActions
  );
  if (!mainActions.includes("android.intent.action.MAIN")) {
    throw new Error(
      "MainActivity ha perdido la acción MAIN en el manifiesto generado."
    );
  }
  if (
    mainActions.includes("android.intent.action.SEND") ||
    mainActions.includes("android.intent.action.SEND_MULTIPLE")
  ) {
    throw new Error(
      "MainActivity sigue teniendo filtro SEND/SEND_MULTIPLE tras la retirada."
    );
  }

  // La tarea de MainActivity es la tarea normal de la app y debe
  // quedar en Recientes tras importar y volver con atrás a la
  // emisora, también en frío (la tarea nace con el intent SEND
  // reenviado por la trampolín). Los atributos efímeros son solo
  // de la trampolín; en MainActivity se fijan a false para que
  // ningún otro plugin ni una pasada anterior los deje puestos.
  mainActivity.$ = mainActivity.$ || {};
  mainActivity.$["android:excludeFromRecents"] = "false";
  mainActivity.$["android:noHistory"] = "false";
  mainActivity.$["android:autoRemoveFromRecents"] = "false";

  // Fuera cualquier trampolín de una pasada anterior y dentro la
  // actual: nunca dos entradas en el selector.
  application.activity = application.activity.filter(
    (activity) =>
      !activity.$ ||
      activity.$["android:name"] !== TRAMPOLINE_ACTIVITY_NAME
  );

  // Mismo label/icono que ve el selector para la app: el de
  // MainActivity si lo declara, si no el de la aplicación.
  const label =
    (mainActivity.$ && mainActivity.$["android:label"]) ||
    (application.$ && application.$["android:label"]) ||
    "@string/app_name";
  const icon =
    (mainActivity.$ && mainActivity.$["android:icon"]) ||
    (application.$ && application.$["android:icon"]) ||
    "@mipmap/ic_launcher";

  application.activity.push({
    $: {
      "android:name": TRAMPOLINE_ACTIVITY_NAME,
      "android:exported": "true",
      "android:launchMode": "standard",
      "android:taskAffinity": packageName + ".share",
      "android:excludeFromRecents": "true",
      "android:noHistory": "true",
      "android:label": label,
      "android:icon": icon,
      "android:theme": "@style/" + TRAMPOLINE_THEME_NAME,
    },
    "intent-filter": [
      {
        action: [{ $: { "android:name": "android.intent.action.SEND" } }],
        category: [
          { $: { "android:name": "android.intent.category.DEFAULT" } },
        ],
        data: CSV_MIME_TYPES.map((mimeType) => ({
          $: { "android:mimeType": mimeType },
        })),
      },
    ],
  });

  // Verificación final sobre todo el manifiesto de la app: el
  // SEND CSV vive solo en la trampolín y no hay SEND_MULTIPLE.
  const sendActivities = application.activity.filter((activity) =>
    (activity["intent-filter"] || [])
      .flatMap(intentFilterActions)
      .includes("android.intent.action.SEND")
  );
  const sendMultipleActivities = application.activity.filter((activity) =>
    (activity["intent-filter"] || [])
      .flatMap(intentFilterActions)
      .includes("android.intent.action.SEND_MULTIPLE")
  );
  if (
    sendActivities.length !== 1 ||
    sendActivities[0].$["android:name"] !== TRAMPOLINE_ACTIVITY_NAME ||
    sendMultipleActivities.length !== 0
  ) {
    throw new Error(
      "El manifiesto generado no deja el SEND solo en la trampolín " +
        "(SEND en " +
        sendActivities.length +
        " actividades, SEND_MULTIPLE en " +
        sendMultipleActivities.length +
        ")."
    );
  }

  return removedFromMain;
}

// Retira del módulo cualquier bloque de actividad no raíz: el
// original de expo-share-intent 8.0.1 (relanzamiento NEW_TASK a
// secas), el de versiones anteriores del parche (proceso en sitio o
// AppTask.startActivity) y el de la versión limpia anterior
// (redirección NEW_TASK|CLEAR_TOP|SINGLE_TOP dentro de
// handleShareIntent). Todos son inalcanzables con la trampolín
// (a MainActivity solo llega la raíz) y clasificar por actividad
// actual solo reintroduce
// la segunda superficie React que se quiere evitar.
function removeNonRootBlock(source) {
  const conditions = [
    "if (activity != null && !activity.isTaskRoot && intent.type != null && (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE || intent.action == Intent.ACTION_VIEW)) {",
    "if (!fromNewIntent && activity != null && !activity.isTaskRoot) {",
    "if (activity != null && !activity.isTaskRoot) {",
  ];
  const present = conditions.filter((c) => countText(source, c) > 0);
  if (present.length === 0) {
    return source;
  }
  if (present.length !== 1 || countText(source, present[0]) !== 1) {
    throw new Error(
      "No se reconoce un único bloque de actividad no raíz para retirar. Condiciones presentes: " +
        present.length
    );
  }
  const condition = present[0];
  const first = source.indexOf(condition);
  const openIndex = first + condition.lastIndexOf("{");
  const closeIndex = findMatchingKotlinBrace(source, openIndex);
  const lineStart = source.lastIndexOf("\n", first) + 1;
  const indent = source.slice(lineStart, first);
  if (!/^[ \t]*$/.test(indent)) {
    throw new Error("Indentación Kotlin inesperada al retirar el bloque no raíz.");
  }
  // Fuera el bloque entero y la línea en blanco que lo seguía, si la hay.
  let end = closeIndex + 1;
  if (source[end] === "\n") end += 1;
  return source.slice(0, lineStart) + source.slice(end);
}


// getShareIntent limpiaba el singleton tras handleShareIntent sin
// mirar si seguía siendo el mismo objeto. Con la trampolín, la
// raíz creada en frío re-arma el singleton en onCreate con el
// intent entregado; una limpieza tardía de otro objeto lo
// borraría y el CSV se perdería. Solo se limpia por identidad.
function applySingletonIdentityPatch(source) {
  const marker = "OCR_SINGLETON_IDENTITY_CLEAR";
  if (source.includes(marker)) {
    if (
      !source.includes("val handledSingletonIntent = ExpoShareIntentSingleton.intent") ||
      !source.includes("if (ExpoShareIntentSingleton.intent === handledSingletonIntent)")
    ) {
      throw new Error("El parche de identidad del singleton está incompleto.");
    }
    // Migrar el comentario de la versión con redirección en el
    // módulo para converger al mismo resultado.
    return source.replace(
      "                // mismo objeto; la raíz relanzada puede haber\n" +
        "                // re-armado el singleton con su propio intent.",
      "                // mismo objeto; la raíz puede haber re-armado el\n" +
        "                // singleton con su propio intent."
    );
  }
  const oldBlock =
    "                handleShareIntent(ExpoShareIntentSingleton.intent!!);\n" +
    "                ExpoShareIntentSingleton.intent = null";
  const newBlock =
    "                // " + marker + ": solo limpiar si sigue siendo el\n" +
    "                // mismo objeto; la raíz puede haber re-armado el\n" +
    "                // singleton con su propio intent.\n" +
    "                val handledSingletonIntent = ExpoShareIntentSingleton.intent\n" +
    "                handleShareIntent(handledSingletonIntent!!)\n" +
    "                if (ExpoShareIntentSingleton.intent === handledSingletonIntent) {\n" +
    "                    ExpoShareIntentSingleton.intent = null\n" +
    "                }";
  return replaceOnce(source, oldBlock, newBlock, "limpieza singleton por identidad");
}

function validateNoModuleRedirect(result) {
  const required = [
    MODULE_NO_REDIRECT_MARKER,
    "OCR_SINGLETON_IDENTITY_CLEAR",
    "handleShareIntent(intent: Intent, fromNewIntent: Boolean = false)",
    "handleShareIntent(it, fromNewIntent = true)",
    "if (ExpoShareIntentSingleton.intent === handledSingletonIntent)",
  ];
  for (const token of required) {
    if (!result.includes(token)) {
      throw new Error("Parche sin redirección en el módulo incompleto: falta " + token);
    }
  }
  const forbidden = [
    // Redirección retirada: el SEND entra por la trampolín.
    "OCR_TASK_REDIRECT_CLEAN_20261213",
    "OCR_NON_ROOT_PROCESS_IN_PLACE",
    "OCR_PROCESS_IN_PLACE_NO_FORWARD",
    "OCR_HOT_TASK_FORWARD_TO_EXISTING_TASK",
    "val forwardedIntent",
    "activity.startActivity(forwardedIntent)",
    "existingTask.startActivity",
    "val existingTask",
    "decision=redirigir-a-raiz-propia",
    "decision=reenviara-tarea-propia",
    "decision=relanzar-raiz-propia",
    "decision=procesar-en-sitio-ultimo-recurso",
    "se procesa el intent en sitio sin reenviar",
    // Clasificación por actividad actual en handleShareIntent: a
    // este módulo solo llega la raíz. moveTaskToBack sí mira
    // isTaskRoot, pero con `current`, no con `activity`.
    "!activity.isTaskRoot",
    "activity?.isTaskRoot",
    "val activity = instance?.currentActivity",
    ' + " stream=" + streamExtra',
  ];
  for (const token of forbidden) {
    if (result.includes(token)) {
      throw new Error("Parche sin redirección en el módulo incompleto: sigue presente " + token);
    }
  }
  return true;
}


function applyPatch(source) {
  let result = source;
  result = applyNullableTargetFilePatch(result);
  result = applySingletonLifecyclePatch(result);
  result = applyNotifyNullGuardPatch(result);

  const baseMarker = "OCR_SAFE_SHARE_INTENT_PATCH";

  // Sin redirección ni clasificación por actividad actual en el
  // módulo (2026-12-14): el SEND entra por la actividad
  // trampolín sin React, nunca por MainActivity desde el selector
  // (ver buildTrampolineActivity). A handleShareIntent solo llega la
  // raíz: en frío por getShareIntent tras armar el singleton, en
  // caliente por onNewIntent. Aquí solo se procesa y se registra.
  // El marcador OCR_NO_RELAUNCH_ON_NEW_INTENT de versiones
  // anteriores se retira al migrar; ya no señala ningún camino.
  const handleLogLine =
    'Log.i("OCRShareIntent", "handleShareIntent fromNewIntent=" + fromNewIntent + " action=" + intent.action + " type=" + intent.type + " flags=" + intent.flags)';
  const previousHandleLogLines = [
    'Log.i("OCRShareIntent", "handleShareIntent fromNewIntent=" + fromNewIntent + " taskId=" + (activity?.taskId ?: -1) + " isTaskRoot=" + (activity?.isTaskRoot ?: "no-activity") + " decision=" + (if (activity?.isTaskRoot == true) "procesar-en-raiz" else "evaluar-redireccion") + " flags=" + intent.flags + " action=" + intent.action + " type=" + intent.type)',
    'Log.i("OCRShareIntent", "handleShareIntent fromNewIntent=" + fromNewIntent + " taskId=" + (activity?.taskId ?: -1) + " isTaskRoot=" + (activity?.isTaskRoot ?: "no-activity") + " flags=" + intent.flags + " action=" + intent.action + " type=" + intent.type)',
    'Log.i("OCRShareIntent", "handleShareIntent fromNewIntent=" + fromNewIntent + " isTaskRoot=" + (activity?.isTaskRoot ?: "no-activity"))',
  ];
  const newIntentLogLine =
    'Log.i("OCRShareIntent", "OnNewIntent recibido action=" + it.action + " type=" + it.type + " flags=" + it.flags)';
  const oldNewIntentLogLine = 'Log.i("OCRShareIntent", "OnNewIntent recibido")';

  const baseValid =
    result.includes("fallbackMimeType: String? = null") &&
    result.includes("getFileInfo(uri, intent.type)") &&
    result.includes("getFileInfo(it, intent.type)") &&
    !result.includes("resolver.query(uri, null, null, null, null)!!") &&
    !result.includes("resolver.getType(uri)!!");

  if (result.includes(baseMarker)) {
    if (!baseValid) {
      throw new Error("El parche base Kotlin está incompleto.");
    }
  } else {
    result = replaceOnce(result, oldSignature, newSignature, "firma getFileInfo");
    result = replaceOnce(result, oldResolverNull, newResolverNull, "resolver nulo");
    result = replaceOnce(result, oldQuery, newQuery, "consulta de metadatos");
    result = replaceOnce(result, oldSend, newSend, "ACTION_SEND");
    result = replaceOnce(result, oldMultiple, newMultiple, "ACTION_SEND_MULTIPLE");
  }

  if (!result.includes(baseMarker) ||
      !result.includes("fallbackMimeType: String? = null") ||
      !result.includes("getFileInfo(uri, intent.type)") ||
      !result.includes("getFileInfo(it, intent.type)") ||
      result.includes("resolver.query(uri, null, null, null, null)!!") ||
      result.includes("resolver.getType(uri)!!")) {
    throw new Error("La validación del parche base ha fallado.");
  }

  // 1) Fuera el bloque de actividad no raíz, venga de la versión
  //    que venga (original, parche anterior o versión limpia).
  result = removeNonRootBlock(result);

  // 2) Fuera la clasificación por actividad actual y su log: el
  //    log nuevo no mira la actividad, solo el intent recibido.
  for (const previousLogLine of previousHandleLogLines) {
    if (result.includes(previousLogLine)) {
      result = result.replace(previousLogLine, handleLogLine);
    }
  }
  const activityLinePattern =
    /^[ \t]*val activity = instance\?\.currentActivity[ \t]*\n/gm;
  const activityLineMatches = Array.from(result.matchAll(activityLinePattern));
  if (activityLineMatches.length > 1) {
    throw new Error("Se reconoce más de una obtención de currentActivity.");
  }
  result = result.replace(activityLinePattern, "");

  // 3) Firma con fromNewIntent (solo para el log de origen) y
  //    marcador del diseño sin redirección en el módulo.
  const signatureWithParam =
    "fun handleShareIntent(intent: Intent, fromNewIntent: Boolean = false) {";
  if (result.includes(signatureWithParam)) {
    if (countText(result, signatureWithParam) !== 1) {
      throw new Error("No se reconoce una única función handleShareIntent.");
    }
    // Migrar el comentario de la versión con puerta en
    // MainActivity para converger al mismo resultado.
    result = result.replace(
      MODULE_NO_REDIRECT_MARKER + ": la puerta intrusa vive en MainActivity.",
      MODULE_NO_REDIRECT_MARKER +
        ": el SEND entra por la trampolín, no por MainActivity."
    );
    if (!result.includes(MODULE_NO_REDIRECT_MARKER)) {
      const oldMarkerPattern =
        /^([ \t]*)\/\/ OCR_NO_RELAUNCH_ON_NEW_INTENT[ \t]*\n(?=[ \t]*(?:private[ \t]+)?fun handleShareIntent\()/m;
      if (oldMarkerPattern.test(result)) {
        result = result.replace(
          oldMarkerPattern,
          "$1// " + MODULE_NO_REDIRECT_MARKER + ": el SEND entra por la trampolín, no por MainActivity.\n"
        );
      } else {
        const signaturePattern =
          /^([ \t]*)((?:private[ \t]+)?fun handleShareIntent\(intent: Intent, fromNewIntent: Boolean = false\) \{)/m;
        if (!signaturePattern.test(result)) {
          throw new Error("No se reconoce la firma de handleShareIntent.");
        }
        result = result.replace(
          signaturePattern,
          "$1// " + MODULE_NO_REDIRECT_MARKER + ": el SEND entra por la trampolín, no por MainActivity.\n$1$2"
        );
      }
    }
    if (!result.includes(handleLogLine)) {
      throw new Error("Falta el log de handleShareIntent sin actividad.");
    }
  } else {
    const signaturePattern =
      /^([ \t]*)(private[ \t]+)?fun handleShareIntent\(intent: Intent\)[ \t]*\{/gm;
    const signatureMatches = Array.from(result.matchAll(signaturePattern));
    if (signatureMatches.length !== 1) {
      throw new Error(
        "No se reconoce una única función handleShareIntent. Coincidencias: " +
        signatureMatches.length
      );
    }
    result = result.replace(signaturePattern, function(match, indent, modifier) {
      return indent +
        "// " + MODULE_NO_REDIRECT_MARKER + ": el SEND entra por la trampolín, no por MainActivity.\n" +
        indent +
        (modifier || "") +
        signatureWithParam + "\n" +
        indent + "    " + handleLogLine;
    });
  }

  // 4) OnNewIntent: log visible en release y origen en el log de
  //    handleShareIntent. La raíz recibe aquí el share en caliente
  //    tras la entrega de la trampolín.
  if (result.includes(oldNewIntentLogLine)) {
    result = result.replace(oldNewIntentLogLine, newIntentLogLine);
  }
  // Normalizar la indentación del bloque ya parcheado (versiones
  // anteriores lo dejaban a 4 espacios) para converger al mismo
  // resultado venga de la versión que venga.
  result = result.replace(
    /^([ \t]*)OnNewIntent \{\n[ \t]+(Log\.i\("OCRShareIntent", "OnNewIntent recibido[^\n]*)\n[ \t]+handleShareIntent\(it, fromNewIntent = true\)\n[ \t]*\}/gm,
    function(match, indent, logLine) {
      const inner = indent + "    ";
      return (
        indent + "OnNewIntent {\n" +
        inner + logLine + "\n" +
        inner + "handleShareIntent(it, fromNewIntent = true)\n" +
        indent + "}"
      );
    }
  );
  if (!result.includes("handleShareIntent(it, fromNewIntent = true)")) {
    const newIntentPattern =
      /^([ \t]*)OnNewIntent \{\n[ \t]+handleShareIntent\(it\)\n[ \t]*\}/gm;
    const newIntentMatches = Array.from(result.matchAll(newIntentPattern));
    if (newIntentMatches.length !== 1) {
      throw new Error(
        "No se reconoce un único bloque OnNewIntent. Coincidencias: " +
        newIntentMatches.length
      );
    }
    result = result.replace(newIntentPattern, function(match, indent) {
      const inner = indent + "    ";
      return indent +
        "OnNewIntent {\n" +
        inner +
        newIntentLogLine + "\n" +
        inner +
        "handleShareIntent(it, fromNewIntent = true)\n" +
        indent +
        "}";
    });
  }

  const valid =
    result.includes(MODULE_NO_REDIRECT_MARKER) &&
    result.includes(signatureWithParam) &&
    result.includes(handleLogLine) &&
    result.includes(newIntentLogLine) &&
    result.includes("handleShareIntent(it, fromNewIntent = true)") &&
    !result.includes("OCR_NO_RELAUNCH_ON_NEW_INTENT") &&
    !result.includes("handleShareIntent(intent, fromNewIntent = true)");
  if (!valid) {
    throw new Error("La validación del parche sin redirección ha fallado.");
  }

  return result;
}


function applyListenerPatch(source) {
  const marker = "OCR_SHARE_INTENT_LISTENER_FIRST";

  if (source.includes(marker)) {
    const markerIndex = source.indexOf(marker);
    const onChangeIndex = source.indexOf('addListener("onChange"');
    const onErrorIndex = source.indexOf('addListener("onError"');
    const readyIndex = source.indexOf("setIsReady(true);", markerIndex);
    const refreshIndex = source.indexOf("refreshShareIntent();", markerIndex);

    if (
      onChangeIndex < 0 ||
      onErrorIndex < 0 ||
      markerIndex < onChangeIndex ||
      markerIndex < onErrorIndex ||
      readyIndex >= 0 ||
      refreshIndex < 0 ||
      refreshIndex - markerIndex > 160
    ) {
      throw new Error("El parche JavaScript existente está incompleto o alterado.");
    }

    const mountEffect = source.match(
      /useEffect\(\(\) => \{\s*if \(options\.disabled\)\s*return;[\s\S]*?\}, \[url, options\.disabled\]\);/
    );

    if (!mountEffect || mountEffect[0].includes("refreshShareIntent();")) {
      throw new Error("El efecto inicial del hook no tiene el estado esperado.");
    }

    return source;
  }

  const mountPattern =
    /useEffect\(\(\) => \{\s*if \(options\.disabled\)\s*return;\s*options\.debug &&\s*console\.debug\("useShareIntent\[mount\]", getScheme\(options\), options\);\s*refreshShareIntent\(\);\s*\}, \[url, options\.disabled\]\);/;

  const matches = source.match(mountPattern);
  if (!matches || matches.length !== 1) {
    throw new Error(
      "No se reconoce exactamente el efecto inicial de useShareIntent."
    );
  }

  let updated = source.replace(
    mountPattern,
    (block) => block.replace(/\s*refreshShareIntent\(\);/, "")
  );

  const readyMatches = updated.match(/setIsReady\(true\);/g) || [];
  if (readyMatches.length !== 1) {
    throw new Error(
      "No se reconoce exactamente una llamada setIsReady(true)."
    );
  }

  const onChangeIndex = updated.indexOf('addListener("onChange"');
  const onErrorIndex = updated.indexOf('addListener("onError"');
  const readyIndex = updated.indexOf("setIsReady(true);");

  if (
    onChangeIndex < 0 ||
    onErrorIndex < 0 ||
    readyIndex < onChangeIndex ||
    readyIndex < onErrorIndex
  ) {
    throw new Error(
      "Los listeners no están instalados antes de setIsReady(true)."
    );
  }

  updated = updated.replace(
    "setIsReady(true);",
    "setIsReady(true);\n        // OCR_SHARE_INTENT_LISTENER_FIRST\n        refreshShareIntent();"
  );

  const markerIndex = updated.indexOf(marker);
  const refreshIndex = updated.indexOf("refreshShareIntent();", markerIndex);

  if (
    markerIndex < 0 ||
    refreshIndex < markerIndex ||
    refreshIndex - markerIndex > 160
  ) {
    throw new Error("No se pudo validar el orden listener-first.");
  }

  const finalMount = updated.match(
    /useEffect\(\(\) => \{\s*if \(options\.disabled\)\s*return;[\s\S]*?\}, \[url, options\.disabled\]\);/
  );

  if (!finalMount || finalMount[0].includes("refreshShareIntent();")) {
    throw new Error("El efecto de montaje todavía recupera la intención prematuramente.");
  }

  return updated;
}

// Consumo del intent + moveTaskToBack.
//
// Consumo: clearShareIntent solo anulaba el singleton, pero
// activity.intent seguía siendo el ACTION_SEND. Al recrearse la
// actividad, el listener de ciclo de vida re-armaba el singleton
// desde activity.intent y el refresh de JS re-emitía el CSV ya
// importado/cancelado. Ahora, tras emitir (notifyShareIntent) y en
// clearShareIntent, se consume de verdad: singleton a null,
// isPending a false y activity.setIntent(Intent()).
//
// moveTaskToBack para el retorno en un atrás tras importar por
// share: siempre moveTaskToBack(true), nunca finish(). La rama
// anterior terminaba la actividad si no era raíz de su tarea y
// la app desaparecía sin quedar abierta en Recientes; con la
// trampolín MainActivity vive en su propia tarea y atrás debe
// revelar la emisora conservando la tarea destino y su estado,
// también en frío. moveTaskToBack(true) mueve la tarea entera
// aunque la actividad no sea la raíz (nonRoot=true), y antes se
// limpia excludeFromRecents de la propia tarea para que quede
// en Recientes aunque el intent raíz naciera como SEND. JS lo
// llama solo cuando se llegó por share y el diálogo ya se
// resolvió.
function applyConsumeAndMovePatch(source) {
  let result = source;

  // 1) Helper de consumo en el companion, tras notifyError parcheado.
  const notifyErrorBlock = `        private fun notifyError(message: String) {
            val current = instance ?: return
            current.sendEvent("onError", mapOf("value" to message))
        }`;
  const consumeHelper = notifyErrorBlock + `

        // OCR_CONSUME_SHARE_INTENT: consumir de verdad el intent ya
        // emitido para que una recreación de actividad no lo re-arme
        // desde activity.intent ni el refresh lo re-emita.
        private fun consumeShareIntent() {
            ExpoShareIntentSingleton.intent = null
            ExpoShareIntentSingleton.isPending = false
            try {
                instance?.currentActivity?.setIntent(Intent())
            } catch (error: Exception) {
                Log.w("OCRShareIntent", "No se pudo consumir el intent de la actividad", error)
            }
        }`;
  if (!result.includes("OCR_CONSUME_SHARE_INTENT")) {
    result = replaceOnce(
      result,
      notifyErrorBlock,
      consumeHelper,
      "helper de consumo del intent"
    );
  }

  // 2) Consumir tras emitir en notifyShareIntent.
  const notifyEmitBlock = `            notifyState("pending")
            instance!!.sendEvent("onChange", mapOf("value" to value))
        }`;
  const notifyEmitConsumed = `            notifyState("pending")
            instance!!.sendEvent("onChange", mapOf("value" to value))
            consumeShareIntent()
        }`;
  if (!result.includes(notifyEmitConsumed)) {
    result = replaceOnce(
      result,
      notifyEmitBlock,
      notifyEmitConsumed,
      "consumo tras emitir"
    );
  }

  // 3) Log de origen en getShareIntent (frío/refresh).
  const getShareIntentBlock = `            if (ExpoShareIntentSingleton.intent?.type != null) {
                handleShareIntent(ExpoShareIntentSingleton.intent!!);`;
  const getShareIntentLogged = `            if (ExpoShareIntentSingleton.intent?.type != null) {
                Log.i("OCRShareIntent", "getShareIntent: emitiendo intent del singleton (origen frío/refresh)")
                handleShareIntent(ExpoShareIntentSingleton.intent!!);`;
  // La limpieza por identidad (OCR_SINGLETON_IDENTITY_CLEAR)
  // reescribe la llamada handleShareIntent del singleton, así que
  // el bloque logueado exacto puede no estar: basta la línea de log.
  if (
    !result.includes(getShareIntentLogged) &&
    !result.includes("getShareIntent: emitiendo intent del singleton")
  ) {
    result = replaceOnce(
      result,
      getShareIntentBlock,
      getShareIntentLogged,
      "log de origen getShareIntent"
    );
  }

  // 4) clearShareIntent consume también el intent de la actividad.
  const clearOriginal = `        Function("clearShareIntent") { _: String ->
            ExpoShareIntentSingleton.intent = null
        }`;
  const clearConsuming = `        Function("clearShareIntent") { _: String ->
            // OCR_CONSUME_SHARE_INTENT_CLEAR
            consumeShareIntent()
        }`;
  if (!result.includes(clearConsuming)) {
    result = replaceOnce(
      result,
      clearOriginal,
      clearConsuming,
      "clearShareIntent consumiendo"
    );
  }

  // 5) moveTaskToBack sin finish() (migra los bloques anteriores:
  // el simple y el raíz/no-raíz que terminaba la actividad).
  const moveBlock = `        // OCR_MOVE_TASK_TO_BACK: siempre moveTaskToBack(true),
        // nunca finish(): atrás tras importar revela la emisora y
        // la tarea destino queda abierta en Recientes con su
        // estado, también si la actividad no fuera la raíz.
        Function("moveTaskToBack") {
            val current = instance?.currentActivity
            if (current == null) {
                Log.w("OCRShareIntent", "moveTaskToBack sin actividad actual")
                false
            } else {
                try {
                    val activityManager = current.getSystemService(android.app.ActivityManager::class.java)
                    activityManager?.appTasks?.firstOrNull { it.taskInfo.id == current.taskId }?.setExcludeFromRecents(false)
                } catch (error: Exception) {
                    Log.w("OCRShareIntent", "setExcludeFromRecents(false) fallo", error)
                }
                val moved = current.moveTaskToBack(true)
                Log.i("OCRShareIntent", "moveTaskToBack taskId=" + current.taskId + " isTaskRoot=" + current.isTaskRoot + " resultado=" + moved)
                moved
            }
        }`;
  const movePreviousBlock = `        // OCR_MOVE_TASK_TO_BACK: raíz -> moveTaskToBack(true) conserva
        // la tarea; no raíz -> finish() revela la actividad anterior.
        Function("moveTaskToBack") {
            val current = instance?.currentActivity
            if (current == null) {
                Log.w("OCRShareIntent", "moveTaskToBack sin actividad actual")
                false
            } else if (current.isTaskRoot) {
                val moved = current.moveTaskToBack(true)
                Log.i("OCRShareIntent", "moveTaskToBack raíz taskId=" + current.taskId + " resultado=" + moved)
                moved
            } else {
                Log.i("OCRShareIntent", "moveTaskToBack no raíz taskId=" + current.taskId + "; finish()")
                current.finish()
                true
            }
        }`;
  const moveOldBlock = `        // OCR_MOVE_TASK_TO_BACK
        Function("moveTaskToBack") {
            instance?.currentActivity?.moveTaskToBack(true) ?: false
        }`;
  if (result.includes(movePreviousBlock)) {
    result = result.replace(movePreviousBlock, moveBlock);
  } else if (result.includes(moveOldBlock)) {
    result = result.replace(moveOldBlock, moveBlock);
  } else if (!result.includes(moveBlock)) {
    result = replaceOnce(
      result,
      clearConsuming,
      clearConsuming + "\n\n" + moveBlock,
      "moveTaskToBack sin finish"
    );
  }

  const valid =
    result.includes("OCR_CONSUME_SHARE_INTENT") &&
    result.includes("private fun consumeShareIntent()") &&
    countText(result, "consumeShareIntent()") === 3 &&
    result.includes("instance?.currentActivity?.setIntent(Intent())") &&
    result.includes("ExpoShareIntentSingleton.isPending = false") &&
    result.includes("OCR_CONSUME_SHARE_INTENT_CLEAR") &&
    result.includes("getShareIntent: emitiendo intent del singleton") &&
    result.includes(moveBlock) &&
    !result.includes("current.finish()") &&
    !result.includes("instance?.currentActivity?.moveTaskToBack(true) ?: false");
  if (!valid) {
    throw new Error("La validación de consumo/moveTaskToBack ha fallado.");
  }

  return result;
}

module.exports = function withSafeShareIntent(config) {
  const packageName = config.android && config.android.package;
  if (!packageName) {
    throw new Error(
      "Falta android.package en la config; no se puede generar la trampolín de share-intent."
    );
  }

  // Manifiesto: el filtro SEND CSV vive solo en la trampolín y
  // MainActivity conserva MAIN/LAUNCHER, VIEW de scheme/OAuth y
  // singleTask (ver applyTrampolineManifest).
  config = withAndroidManifest(config, (config) => {
    const removed = applyTrampolineManifest(config.modResults, packageName);
    console.log(
      "[OCR] Trampolín de share-intent en el manifiesto (SEND solo en " +
        TRAMPOLINE_ACTIVITY_NAME +
        (removed > 0
          ? ", retiradas " + removed + " acciones SEND de MainActivity"
          : "") +
        ")"
    );
    return config;
  });

  return withDangerousMod(config, [
    "android",
    async (config) => {
      const projectRoot = config.modRequest.projectRoot;
      const target = path.join(
        projectRoot,
        "node_modules",
        "expo-share-intent",
        "android",
        "src",
        "main",
        "java",
        "expo",
        "modules",
        "shareintent",
        "ExpoShareIntentModule.kt"
      );

      if (!fs.existsSync(target)) {
        throw new Error("No se encuentra ExpoShareIntentModule.kt: " + target);
      }

      const hookTarget = path.join(
        projectRoot,
        "node_modules",
        "expo-share-intent",
        "build",
        "useShareIntent.js"
      );

      if (!fs.existsSync(hookTarget)) {
        throw new Error("No se encuentra useShareIntent.js compilado: " + hookTarget);
      }

      // Leer y validar ambos archivos antes de escribir ninguno.
      const kotlinOriginal = fs.readFileSync(target, "utf8");
      const hookOriginal = fs.readFileSync(hookTarget, "utf8");

      let kotlinUpdated = applyConsumeAndMovePatch(applyPatch(kotlinOriginal));
      kotlinUpdated = applySingletonIdentityPatch(kotlinUpdated);
      validateNoModuleRedirect(kotlinUpdated);
      assertBalancedKotlinBraces(kotlinUpdated);
      const hookUpdated = applyListenerPatch(hookOriginal);

      // Preparar todos los temporales antes de sustituir archivos.
      const writes = [
        { target, original: kotlinOriginal, updated: kotlinUpdated },
        { target: hookTarget, original: hookOriginal, updated: hookUpdated },
      ].filter((item) => item.updated !== item.original);

      const staged = [];
      const committed = [];
      const transactionId = `${process.pid}-${Date.now()}`;

      try {
        // Primera fase: preparar todos los temporales.
        for (let index = 0; index < writes.length; index += 1) {
          const item = writes[index];
          const temporary =
            `${item.target}.lpd-tmp-${transactionId}-${index}`;

          const stagedItem = { ...item, temporary };
          staged.push(stagedItem);

          fs.writeFileSync(temporary, item.updated, {
            encoding: "utf8",
            flag: "wx",
          });
        }

        // Segunda fase: sustituir mediante rename atómico.
        for (const item of staged) {
          fs.renameSync(item.temporary, item.target);
          item.temporary = null;
          committed.push(item);
        }
      } catch (error) {
        // Restaurar los archivos sustituidos, en orden inverso.
        for (const item of [...committed].reverse()) {
          const restoreTemporary =
            `${item.target}.lpd-restore-${transactionId}`;

          try {
            fs.writeFileSync(restoreTemporary, item.original, {
              encoding: "utf8",
              flag: "wx",
            });

            fs.renameSync(restoreTemporary, item.target);
          } catch (restoreError) {
            console.error(
              "[OCR] Error restaurando archivo:",
              item.target,
              restoreError
            );

            try {
              if (fs.existsSync(restoreTemporary)) {
                fs.unlinkSync(restoreTemporary);
              }
            } catch (cleanupError) {
              console.error(
                "[OCR] Error limpiando temporal de restauración:",
                restoreTemporary,
                cleanupError
              );
            }
          }
        }

        // Limpiar todos los temporales de preparación restantes.
        for (const item of staged) {
          if (item.temporary && fs.existsSync(item.temporary)) {
            try {
              fs.unlinkSync(item.temporary);
            } catch (cleanupError) {
              console.error(
                "[OCR] Error limpiando temporal:",
                item.temporary,
                cleanupError
              );
            }
          }
        }

        throw error;
      }

      console.log(
        kotlinUpdated === kotlinOriginal
          ? "[OCR] Parche Kotlin ya estaba aplicado"
          : "[OCR] Parche Kotlin aplicado"
      );

      console.log(
        hookUpdated === hookOriginal
          ? "[OCR] Parche listener-first JavaScript ya estaba aplicado"
          : "[OCR] Parche listener-first JavaScript aplicado"
      );

      // Actividad trampolín y su tema en el proyecto Android
      // generado. Se escriben solo si cambian (idempotente entre
      // prebuilds sobre el mismo android/).
      const platformProjectRoot = config.modRequest.platformProjectRoot;
      const trampolineTarget = path.join(
        platformProjectRoot,
        "app",
        "src",
        "main",
        "java",
        ...packageName.split("."),
        "ShareIntentTrampolineActivity.kt"
      );
      const stylesTarget = path.join(
        platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
        "values",
        "ocr_share_trampoline_styles.xml"
      );
      const generatedFiles = [
        { target: trampolineTarget, contents: buildTrampolineActivity(packageName) },
        { target: stylesTarget, contents: TRAMPOLINE_STYLES_XML },
      ];
      for (const file of generatedFiles) {
        const current = fs.existsSync(file.target)
          ? fs.readFileSync(file.target, "utf8")
          : null;
        if (current !== file.contents) {
          fs.mkdirSync(path.dirname(file.target), { recursive: true });
          fs.writeFileSync(file.target, file.contents, "utf8");
          console.log("[OCR] Generado " + path.basename(file.target));
        } else {
          console.log("[OCR] Ya estaba generado " + path.basename(file.target));
        }
      }

      return config;
    },
  ]);
};
