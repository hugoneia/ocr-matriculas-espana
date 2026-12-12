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

const NO_TASK_FALLBACK_MARKER = "OCR_NO_TASK_FALLBACK_PROCESS_IN_PLACE";

// Líneas Kotlin para el caso sin tarea original: se registra el caso y el
// intent se procesa en la actividad actual, sin relanzar. No hay `return`:
// al salir del `if`, handleShareIntent sigue con su flujo normal en la
// actividad actual. El relanzamiento con FLAG_ACTIVITY_NEW_TASK creaba una
// actividad nueva y la carrera OnCreate(B) antes que OnDestroy(A) dejaba
// instance = null, con lo que el intent moría en una NPE silenciosa de
// notifyShareIntent (instance!!). Portado de LPD (c1cf426).
function buildNoTaskFallbackLines(indent) {
  return [
    indent +
      'Log.w("OCRShareIntent", "No se encontró tarea original; se procesa el intent en la actividad actual sin relanzar")',
    indent + "// " + NO_TASK_FALLBACK_MARKER + ": sin return a propósito.",
    indent + "// Al salir de este if, handleShareIntent sigue con su flujo normal",
    indent + "// en la actividad actual, en vez de relanzar con FLAG_ACTIVITY_NEW_TASK.",
  ];
}

function applyNoTaskFallbackPatch(source) {
  if (source.includes(NO_TASK_FALLBACK_MARKER)) {
    if (source.includes("activity.startActivity(newIntent)")) {
      throw new Error(
        "El relanzamiento de respaldo sigue presente tras el parche de proceso en sitio."
      );
    }
    return source;
  }

  const oldFallbackPattern =
    /^([ \t]*)Log\.w\("OCRShareIntent", "No se encontró tarea original; se conserva el relanzamiento de respaldo"\)\n\1val newIntent = Intent\(intent\)\.apply \{\n\1    addFlags\(Intent\.FLAG_ACTIVITY_NEW_TASK\)\n\1\}\n\1activity\.startActivity\(newIntent\)\n\1activity\.finish\(\)\n\1return$/m;

  const matches = source.match(
    new RegExp(oldFallbackPattern.source, "gm")
  );
  if (!matches || matches.length !== 1) {
    throw new Error(
      "No se reconoce exactamente un relanzamiento de respaldo; encontrados: " +
        (matches ? matches.length : 0)
    );
  }

  return source.replace(oldFallbackPattern, (match, indent) =>
    buildNoTaskFallbackLines(indent).join("\n")
  );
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

function applyPatch(source) {
  let result = source;
  result = applyNullableTargetFilePatch(result);
  result = applySingletonLifecyclePatch(result);
  result = applyNotifyNullGuardPatch(result);

  const baseMarker = "OCR_SAFE_SHARE_INTENT_PATCH";
  const hotMarker = "OCR_NO_RELAUNCH_ON_NEW_INTENT";

  function buildDirectTaskDispatch(indent) {
    return [
      indent + "if (!fromNewIntent && activity != null && !activity.isTaskRoot) {",
      indent + "    // OCR_HOT_TASK_FORWARD_TO_EXISTING_TASK",
      indent + "    val existingTask = try {",
      indent + "        val manager = activity.getSystemService(android.content.Context.ACTIVITY_SERVICE) as? android.app.ActivityManager",
      indent + "        manager?.appTasks?.firstOrNull { task ->",
      indent + "            task.taskInfo.id != activity.taskId &&",
      indent + "                task.taskInfo.baseActivity?.className == activity.javaClass.name",
      indent + "        }",
      indent + "    } catch (error: Exception) {",
      indent + '        Log.w("OCRShareIntent", "No se pudieron consultar las tareas de OCR", error)',
      indent + "        null",
      indent + "    }",
      indent + "    if (existingTask != null) {",
      indent + "        val forwardedIntent = Intent(intent).apply {",
      indent + "            component = android.content.ComponentName(activity.packageName, activity.javaClass.name)",
      indent + "            flags = (flags and (Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NEW_DOCUMENT or Intent.FLAG_ACTIVITY_MULTIPLE_TASK).inv()) or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP",
      indent + "        }",
      indent + "        try {",
      indent + '            Log.i("OCRShareIntent", "Reenviando Intent a la tarea original: origen=" + activity.taskId + " destino=" + existingTask.taskInfo.id)',
      indent + "            existingTask.startActivity(activity, forwardedIntent, null)",
      indent + '            Log.i("OCRShareIntent", "Intent entregado a la tarea original")',
      indent + "            activity.finish()",
      indent + "            return",
      indent + "        } catch (error: Exception) {",
      indent + '            Log.e("OCRShareIntent", "No se pudo reenviar el Intent a la tarea original", error)',
      indent + "        }",
      indent + "    }",
      ...buildNoTaskFallbackLines(indent + "    "),
      indent + "}"
    ].join("\n");
  }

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

  if (result.includes(hotMarker)) {
    const hotValid =
      result.includes("handleShareIntent(intent: Intent, fromNewIntent: Boolean = false)") &&
      result.includes("handleShareIntent(it, fromNewIntent = true)") &&
      result.includes("OnNewIntent recibido") &&
      result.includes("handleShareIntent(ExpoShareIntentSingleton.intent!!);");
    if (!hotValid) throw new Error("El parche de app caliente existente está incompleto.");
    const forwardMarker = "OCR_HOT_TASK_FORWARD_TO_EXISTING_TASK";
    const forwardIsValid = () =>
      result.includes("existingTask.startActivity(activity, forwardedIntent, null)") &&
      result.includes("Intent.FLAG_ACTIVITY_CLEAR_TOP") &&
      result.includes("Intent.FLAG_ACTIVITY_SINGLE_TOP") &&
      result.includes("android.content.ComponentName(activity.packageName, activity.javaClass.name)");
    if (result.includes(forwardMarker)) {
      if (!forwardIsValid()) throw new Error("El reenvío nativo a la tarea original está incompleto.");
      result = applyNoTaskFallbackPatch(result);
      if (
        !result.includes(NO_TASK_FALLBACK_MARKER) ||
        result.includes("activity.startActivity(newIntent)")
      ) {
        throw new Error("El fallback sin tarea original sigue relanzando.");
      }
      return result;
    }
    result = replaceKotlinIfBlock(
      result,
      "if (!fromNewIntent && activity != null && !activity.isTaskRoot) {",
      indent => buildDirectTaskDispatch(indent),
      "reenvío en caliente"
    );
    if (!result.includes(forwardMarker) || !forwardIsValid()) throw new Error("Falló la validación del reenvío a la tarea original.");
    if (
      !result.includes(NO_TASK_FALLBACK_MARKER) ||
      result.includes("activity.startActivity(newIntent)")
    ) {
      throw new Error("El fallback sin tarea original sigue relanzando.");
    }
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
      indent + 'Log.i("OCRShareIntent", "handleShareIntent fromNewIntent=" + fromNewIntent + " isTaskRoot=" + (activity?.isTaskRoot ?: "no-activity"))\n' +
      buildDirectTaskDispatch(indent),
    "desvío de arranque"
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
      'Log.i("OCRShareIntent", "OnNewIntent recibido")\n' +
      inner +
      "handleShareIntent(it, fromNewIntent = true)\n" +
      indent +
      "}";
  });

  const hotValid =
    result.includes(hotMarker) &&
    result.includes("handleShareIntent(intent: Intent, fromNewIntent: Boolean = false)") &&
    result.includes("!fromNewIntent && activity != null && !activity.isTaskRoot") &&
    result.includes("handleShareIntent(it, fromNewIntent = true)") &&
    result.includes("OnNewIntent recibido") &&
    result.includes("handleShareIntent(ExpoShareIntentSingleton.intent!!);") &&
    result.includes(NO_TASK_FALLBACK_MARKER) &&
    !result.includes("activity.startActivity(newIntent)") &&
    result.includes("activity.finish()") &&
    result.includes("OCR_HOT_TASK_FORWARD_TO_EXISTING_TASK") &&
    result.includes("existingTask.startActivity(activity, forwardedIntent, null)") &&
    !result.includes("handleShareIntent(intent, fromNewIntent = true)");

  if (!hotValid) {
    throw new Error("La validación final del parche de app caliente ha fallado.");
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

// moveTaskToBack para el retorno en un atras tras importar por
// share: con singleTask, LPD/OCR vive en su propia tarea y atras
// recorria la pila JS interna (dialogo, detalle, pestanas) sin
// llegar a la app anterior. JS lo llama solo cuando se llego por
// share y el dialogo ya se resolvio; la tarea conserva su estado.
function applyMoveTaskToBackPatch(source) {
  const marker = "OCR_MOVE_TASK_TO_BACK";
  if (source.includes(marker)) {
    if (!source.includes('Function("moveTaskToBack")')) {
      throw new Error("El parche moveTaskToBack existente esta incompleto.");
    }
    return source;
  }
  const anchor = `        Function("clearShareIntent") { _: String ->
            ExpoShareIntentSingleton.intent = null
        }`;
  const matches = source.split(anchor).length - 1;
  if (matches !== 1) {
    throw new Error(
      "No se reconoce exactamente un bloque clearShareIntent; encontrados: " + matches
    );
  }
  const addition = anchor + `

        // OCR_MOVE_TASK_TO_BACK
        Function("moveTaskToBack") {
            instance?.currentActivity?.moveTaskToBack(true) ?: false
        }`;
  return source.replace(anchor, addition);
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

      const kotlinUpdated = applyMoveTaskToBackPatch(applyPatch(kotlinOriginal));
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
