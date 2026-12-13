const fs = require("fs");
const path = require("path");
const { withDangerousMod } = require("@expo/config-plugins");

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


// Redirección de la actividad intrusa a la raíz propia (diseño
// final, 2026-12-13). Causa raíz probada con bugreport: el selector
// de compartir entrega el ACTION_SEND dentro de la tarea emisora,
// sin FLAG_ACTIVITY_NEW_TASK (con NEW_DOCUMENT|MULTIPLE_TASK|
// FORWARD_RESULT), y Android crea una segunda MainActivity intrusa
// dentro de esa tarea ajena pese a launchMode singleTask: singleTask
// no impide una instancia en tarea ajena si el intent no pide tarea
// nueva. Procesar en sitio dejaba dos RootLayout vivos en el mismo
// proceso (mismo estado, diálogo pintado dos veces), el mapa muerto
// en la intrusa y atrás revelando la emisora.
//
// Diseño: una sola vía, en caliente y en frío. La intrusa nunca
// emite a JS ni sobrevive: relanza el intent explícito a su propio
// componente con NEW_TASK|CLEAR_TOP|SINGLE_TOP y se cierra con
// finish(). NEW_TASK busca la tarea de la propia afinidad (la de la
// raíz superviviente, si existe; si no, crea una nueva): la intrusa
// vive en la tarea emisora, de otra afinidad, así que CLEAR_TOP
// limpia lo que haya sobre la raíz propia y el intent se entrega a
// esa raíz como onNewIntent (SINGLE_TOP/singleTask), nunca a la
// intrusa. En frío, la actividad creada es raíz de su tarea y
// procesa una vez. Sin bucle: solo redirige la actividad no raíz
// con share; la raíz procesa normal.
//
// No se usa ActivityManager.AppTask.startActivity(): probado en
// bugreport que Android lo rechaza siempre cuando la raíz de la
// tarea destino es la misma MainActivity singleTask (3/3), y el
// plan B de procesar en sitio dejaba la intrusa zombi. Esa rama se
// retiró; no reintroducirla.
//
// Permiso de lectura del CSV: el intent reenviado es copia del
// original (conserva data/type/extras/ClipData), lleva
// FLAG_GRANT_READ_URI_PERMISSION y además se concede el permiso
// explícitamente con grantUriPermission para la URI de data,
// EXTRA_STREAM y ClipData. El destino es el mismo paquete/UID, así
// que el permiso concedido al compartir sobrevive al relanzamiento.
function buildTaskRedirectBlock(indent) {
  const i = indent;
  const i2 = indent + "    ";
  const i3 = indent + "        ";
  const i4 = indent + "            ";
  return [
    i + "if (activity != null && !activity.isTaskRoot && intent.type != null && (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE || intent.action == Intent.ACTION_VIEW)) {",
    i2 + "// OCR_TASK_REDIRECT_CLEAN_20261213: intrusa en tarea ajena.",
    i2 + "// No emitir aquí: entregar a la raíz propia (existente o",
    i2 + "// creada) con NEW_TASK|CLEAR_TOP|SINGLE_TOP y finish().",
    i2 + "val forwardedIntent = Intent(intent).apply {",
    i3 + "component = android.content.ComponentName(activity.packageName, activity.javaClass.name)",
    i3 + "// Fuera los flags que ataban la instancia a la tarea",
    i3 + "// emisora; dentro tarea propia y permiso de lectura.",
    i3 + "flags = (flags and (Intent.FLAG_ACTIVITY_NEW_DOCUMENT or Intent.FLAG_ACTIVITY_MULTIPLE_TASK or Intent.FLAG_ACTIVITY_FORWARD_RESULT or Intent.FLAG_ACTIVITY_PREVIOUS_IS_TOP).inv()) or Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_GRANT_READ_URI_PERMISSION",
    i2 + "}",
    i2 + "// Conceder lectura explícita de las URIs compartidas para",
    i2 + "// que el permiso sobreviva al relanzamiento a la raíz.",
    i2 + "val sharedUris = mutableListOf<android.net.Uri>()",
    i2 + "intent.data?.let { sharedUris.add(it) }",
    i2 + "when (val stream = intent.extras?.get(Intent.EXTRA_STREAM)) {",
    i3 + "is android.net.Uri -> sharedUris.add(stream)",
    i3 + "is ArrayList<*> -> stream.filterIsInstance<android.net.Uri>().forEach { sharedUris.add(it) }",
    i2 + "}",
    i2 + "intent.clipData?.let { clip ->",
    i3 + "for (index in 0 until clip.itemCount) {",
    i4 + "clip.getItemAt(index).uri?.let { sharedUris.add(it) }",
    i3 + "}",
    i2 + "}",
    i2 + "for (uri in sharedUris) {",
    i3 + "try {",
    i4 + "activity.grantUriPermission(activity.packageName, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)",
    i3 + "} catch (error: Exception) {",
    i4 + 'Log.w("OCRShareIntent", "grantUriPermission fallo para URI compartida", error)',
    i3 + "}",
    i2 + "}",
    i2 + "try {",
    i3 + 'Log.i("OCRShareIntent", "decision=redirigir-a-raiz-propia origenTaskId=" + activity.taskId + " isTaskRoot=false action=" + intent.action + " type=" + intent.type + " flags=" + intent.flags)',
    i3 + "// Consumir singleton e intrusa sin emitir: la raíz emitirá",
    i3 + "// una sola vez al recibir el intent (onNewIntent en",
    i3 + "// caliente, onCreate/getShareIntent en frío).",
    i3 + "ExpoShareIntentSingleton.intent = null",
    i3 + "ExpoShareIntentSingleton.isPending = false",
    i3 + "activity.setIntent(Intent())",
    i3 + "activity.startActivity(forwardedIntent)",
    i3 + "activity.finish()",
    i3 + "return",
    i2 + "} catch (error: Exception) {",
    i3 + 'Log.e("OCRShareIntent", "decision=fallo-redirigir-a-raiz-propia origenTaskId=" + activity.taskId + " isTaskRoot=false", error)',
    i2 + "}",
    i2 + "// Último recurso, solo si el lanzamiento ha fallado y no",
    i2 + "// hay raíz ni forma de crearla: procesar en sitio antes",
    i2 + "// que perder el CSV. No es un camino normal ni deja una",
    i2 + "// segunda raíz conviviendo con la propia.",
    i2 + 'Log.w("OCRShareIntent", "decision=procesar-en-sitio-ultimo-recurso taskId=" + activity.taskId + " isTaskRoot=false action=" + intent.action + " type=" + intent.type + " flags=" + intent.flags)',
    i + "}",
  ].join("\n");
}

function replaceNonRootBlockWithRedirect(source) {
  const conditions = [
    "if (!fromNewIntent && activity != null && !activity.isTaskRoot) {",
    "if (activity != null && !activity.isTaskRoot) {",
    // Bloque de redirección anterior (con AppTask.startActivity):
    // misma condición que el diseño final, se sustituye entero.
    "if (activity != null && !activity.isTaskRoot && intent.type != null && (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE || intent.action == Intent.ACTION_VIEW)) {",
  ];
  const present = conditions.filter((c) => countText(source, c) > 0);
  if (present.length !== 1 || countText(source, present[0]) !== 1) {
    throw new Error(
      "No se reconoce un único bloque de actividad no raíz para redirigir. Condiciones presentes: " +
        present.length
    );
  }
  return replaceKotlinIfBlock(
    source,
    present[0],
    (indent) => buildTaskRedirectBlock(indent),
    "redirección a tarea propia"
  );
}

// getShareIntent limpiaba el singleton tras handleShareIntent sin
// mirar si seguía siendo el mismo objeto. Con la redirección en frío,
// la raíz relanzada re-arma el singleton en onCreate con el intent
// relanzado; si la limpieza de la intrusa llegara después, borraría
// ese intent y el CSV se perdería. Solo se limpia por identidad.
function applySingletonIdentityPatch(source) {
  const marker = "OCR_SINGLETON_IDENTITY_CLEAR";
  if (source.includes(marker)) {
    if (
      !source.includes("val handledSingletonIntent = ExpoShareIntentSingleton.intent") ||
      !source.includes("if (ExpoShareIntentSingleton.intent === handledSingletonIntent)")
    ) {
      throw new Error("El parche de identidad del singleton está incompleto.");
    }
    return source;
  }
  const oldBlock =
    "                handleShareIntent(ExpoShareIntentSingleton.intent!!);\n" +
    "                ExpoShareIntentSingleton.intent = null";
  const newBlock =
    "                // " + marker + ": solo limpiar si sigue siendo el\n" +
    "                // mismo objeto; la raíz relanzada puede haber\n" +
    "                // re-armado el singleton con su propio intent.\n" +
    "                val handledSingletonIntent = ExpoShareIntentSingleton.intent\n" +
    "                handleShareIntent(handledSingletonIntent!!)\n" +
    "                if (ExpoShareIntentSingleton.intent === handledSingletonIntent) {\n" +
    "                    ExpoShareIntentSingleton.intent = null\n" +
    "                }";
  return replaceOnce(source, oldBlock, newBlock, "limpieza singleton por identidad");
}

function validateTaskRedirectPatch(result) {
  const required = [
    "OCR_TASK_REDIRECT_CLEAN_20261213",
    "OCR_SINGLETON_IDENTITY_CLEAR",
    "val forwardedIntent = Intent(intent).apply {",
    "activity.startActivity(forwardedIntent)",
    "activity.grantUriPermission(activity.packageName, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)",
    "Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_GRANT_READ_URI_PERMISSION",
    "decision=redirigir-a-raiz-propia",
    "decision=procesar-en-sitio-ultimo-recurso",
    "procesar-en-raiz",
    "if (ExpoShareIntentSingleton.intent === handledSingletonIntent)",
  ];
  for (const token of required) {
    if (!result.includes(token)) {
      throw new Error("Parche de redirección incompleto: falta " + token);
    }
  }
  const forbidden = [
    "OCR_NON_ROOT_PROCESS_IN_PLACE",
    "OCR_PROCESS_IN_PLACE_NO_FORWARD",
    "OCR_HOT_TASK_FORWARD_TO_EXISTING_TASK",
    // Diseño anterior retirado: AppTask.startActivity() hacia la
    // tarea propia lo rechaza Android siempre (bugreport 3/3).
    "existingTask.startActivity",
    "val existingTask",
    "decision=reenviara-tarea-propia",
    "decision=relanzar-raiz-propia",
    "se procesa el intent en sitio sin reenviar",
    "se procesa en sitio\"",
    ' + " stream=" + streamExtra',
  ];
  for (const token of forbidden) {
    if (result.includes(token)) {
      throw new Error("Parche de redirección incompleto: sigue presente " + token);
    }
  }
  if (countText(result, "activity.finish()") < 1) {
    throw new Error("Parche de redirección incompleto: falta finish() de la intrusa.");
  }
  return true;
}

function applyPatch(source) {
  let result = source;
  result = applyNullableTargetFilePatch(result);
  result = applySingletonLifecyclePatch(result);
  result = applyNotifyNullGuardPatch(result);

  const baseMarker = "OCR_SAFE_SHARE_INTENT_PATCH";
  const hotMarker = "OCR_NO_RELAUNCH_ON_NEW_INTENT";

  // Actividad no raíz = intrusa en tarea ajena (bugreport
  // 2026-12-13: el selector crea una segunda MainActivity dentro
  // de la tarea emisora pese a singleTask, porque el SEND llega
  // sin NEW_TASK). Procesar en sitio dejaba dos RootLayout y
  // diálogo duplicado; la intrusa entrega el intent a la raíz
  // propia con NEW_TASK|CLEAR_TOP|SINGLE_TOP y se cierra, sin
  // emitir. Ver buildTaskRedirectBlock.
  // El marcador OCR_NO_RELAUNCH_ON_NEW_INTENT se conserva solo como
  // señal de migración de versiones anteriores del parche.

  const handleLogLine =
    'Log.i("OCRShareIntent", "handleShareIntent fromNewIntent=" + fromNewIntent + " taskId=" + (activity?.taskId ?: -1) + " isTaskRoot=" + (activity?.isTaskRoot ?: "no-activity") + " decision=" + (if (activity?.isTaskRoot == true) "procesar-en-raiz" else "evaluar-redireccion") + " flags=" + intent.flags + " action=" + intent.action + " type=" + intent.type)';
  const previousHandleLogLine =
    'Log.i("OCRShareIntent", "handleShareIntent fromNewIntent=" + fromNewIntent + " taskId=" + (activity?.taskId ?: -1) + " isTaskRoot=" + (activity?.isTaskRoot ?: "no-activity") + " flags=" + intent.flags + " action=" + intent.action + " type=" + intent.type)';
  const oldHandleLogLine =
    'Log.i("OCRShareIntent", "handleShareIntent fromNewIntent=" + fromNewIntent + " isTaskRoot=" + (activity?.isTaskRoot ?: "no-activity"))';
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

  const validateHot = () => {
    const valid =
      result.includes(hotMarker) &&
      result.includes("handleShareIntent(intent: Intent, fromNewIntent: Boolean = false)") &&
      result.includes("handleShareIntent(it, fromNewIntent = true)") &&
      result.includes(newIntentLogLine) &&
      result.includes(handleLogLine) &&
      result.includes("OCR_TASK_REDIRECT_CLEAN_20261213") &&
      result.includes("activity.startActivity(forwardedIntent)") &&
      !result.includes("existingTask.startActivity") &&
      !result.includes("OCR_PROCESS_IN_PLACE_NO_FORWARD") &&
      !result.includes("OCR_HOT_TASK_FORWARD_TO_EXISTING_TASK") &&
      !result.includes("handleShareIntent(intent, fromNewIntent = true)");
    if (!valid) {
      throw new Error("La validación del parche de app caliente ha fallado.");
    }
  };

  if (result.includes(hotMarker)) {
    // Migración desde versiones anteriores: el bloque no raíz
    // (proceso en sitio, relanzamiento NEW_TASK a secas o la
    // redirección con AppTask.startActivity) se sustituye entero
    // por el diseño final, y los logs se actualizan con origen y
    // decisión.
    if (!result.includes("OCR_TASK_REDIRECT_CLEAN_20261213")) {
      result = replaceNonRootBlockWithRedirect(result);
    }
    if (result.includes(oldHandleLogLine)) {
      result = result.replace(oldHandleLogLine, handleLogLine);
    }
    if (result.includes(previousHandleLogLine)) {
      result = result.replace(previousHandleLogLine, handleLogLine);
    }
    if (result.includes(oldNewIntentLogLine)) {
      result = result.replace(oldNewIntentLogLine, newIntentLogLine);
    }
    validateHot();
    return result;
  }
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
      "// OCR_NO_RELAUNCH_ON_NEW_INTENT\n" +
      indent +
      (modifier || "") +
      "fun handleShareIntent(intent: Intent, fromNewIntent: Boolean = false) {";
  });

  const activityLine = "val activity = instance?.currentActivity";
  if (countText(result, activityLine) !== 1) {
    throw new Error("No se reconoce una única obtención de currentActivity.");
  }
  const coldCondition = "if (activity != null && !activity.isTaskRoot) {";
  result = replaceKotlinIfBlock(
    result,
    coldCondition,
    indent =>
      indent + handleLogLine + "\n" + buildTaskRedirectBlock(indent),
    "redirección a tarea propia"
  );
  const newIntentPattern =
    /^([ \t]*)OnNewIntent \{\n\1([ \t]+)handleShareIntent\(it\)\n\1\}/gm;

  const newIntentMatches = Array.from(result.matchAll(newIntentPattern));

  if (newIntentMatches.length !== 1) {
    throw new Error(
      "No se reconoce un único bloque OnNewIntent. Coincidencias: " +
      newIntentMatches.length
    );
  }

  result = result.replace(newIntentPattern, function(match, indent, inner) {
    return indent +
      "OnNewIntent {\n" +
      inner +
      newIntentLogLine + "\n" +
      inner +
      "handleShareIntent(it, fromNewIntent = true)\n" +
      indent +
      "}";
  });

  validateHot();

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
// share: raíz -> moveTaskToBack(true) conserva la tarea; no raíz
// -> finish() revela la anterior (moveTaskToBack devolvería false
// y el retorno se perdía). JS lo llama solo cuando se llegó por
// share y el diálogo ya se resolvió.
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

  // 5) moveTaskToBack raíz/no-raíz (migra el bloque anterior).
  const moveBlock = `        // OCR_MOVE_TASK_TO_BACK: raíz -> moveTaskToBack(true) conserva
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
  if (result.includes(moveOldBlock)) {
    result = result.replace(moveOldBlock, moveBlock);
  } else if (!result.includes(moveBlock)) {
    result = replaceOnce(
      result,
      clearConsuming,
      clearConsuming + "\n\n" + moveBlock,
      "moveTaskToBack raíz/no-raíz"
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
    !result.includes("instance?.currentActivity?.moveTaskToBack(true) ?: false");
  if (!valid) {
    throw new Error("La validación de consumo/moveTaskToBack ha fallado.");
  }

  return result;
}

module.exports = function withSafeShareIntent(config) {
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
      validateTaskRedirectPatch(kotlinUpdated);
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

      return config;
    },
  ]);
};
