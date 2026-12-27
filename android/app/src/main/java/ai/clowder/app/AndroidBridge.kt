package ai.clowder.app

import android.content.ContentValues
import android.content.Context
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

interface AndroidBridgeHost {
    fun onSetSystemBars(bgColorHex: String, isDark: Boolean)
    fun onOpenQrScanner()
    fun onSetKeepAliveEnabled(enabled: Boolean)
    fun onRequestNotificationPermission()
    fun onOpenBatterySettings()
}

private class ActiveFileSave(
    val filename: String,
    val mimeType: String,
    val tempFile: File,
    val out: FileOutputStream,
)

/**
 * Minimal @JavascriptInterface exposed solely to the local http://clowder.localhost origin.
 * Owns zero protocol or conversation state — WebView remains the single source of truth.
 */
class AndroidBridge(
    private val context: Context,
    private val host: AndroidBridgeHost,
    private val shareInbox: ShareInbox,
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val eventLock = Any()
    private val pendingEvents = ArrayDeque<String>()
    private val activeSaves = ConcurrentHashMap<String, ActiveFileSave>()

    @Volatile
    private var webView: WebView? = null

    private var jsReady: Boolean = false

    @Volatile
    private var safeInsetTopDp: Int = 0

    @Volatile
    private var safeInsetBottomDp: Int = 0

    fun attachWebView(wv: WebView) {
        webView = wv
    }

    fun updateSafeInsets(topDp: Int, bottomDp: Int) {
        if (topDp == safeInsetTopDp && bottomDp == safeInsetBottomDp) return
        safeInsetTopDp = topDp
        safeInsetBottomDp = bottomDp
        emitEvent(
            JSONObject()
                .put("type", "insets_changed")
                .put("top", topDp)
                .put("bottom", bottomDp)
                .toString(),
        )
    }

    fun resetPageReady() {
        synchronized(eventLock) {
            jsReady = false
        }
    }

    fun emitEvent(eventJson: String) {
        val dispatchNow = synchronized(eventLock) {
            if (!jsReady || webView == null) {
                pendingEvents.addLast(eventJson)
                false
            } else {
                true
            }
        }
        if (!dispatchNow) return
        val quoted = JSONObject.quote(eventJson)
        mainHandler.post {
            val wv = webView ?: return@post
            wv.evaluateJavascript("window.__clowderAndroidEvent && window.__clowderAndroidEvent($quoted);", null)
        }
    }

    fun emitStateChanged() {
        val payload = JSONObject()
            .put("type", "state_changed")
            .put("keepAliveEnabled", RelayKeepAliveService.isEnabled(context))
            .put("notificationsGranted", NotificationHelper.isPermissionGranted(context))
            .toString()
        emitEvent(payload)
    }

    fun shutdown() {
        for ((_, save) in activeSaves) {
            runCatching { save.out.close() }
            runCatching { save.tempFile.delete() }
        }
        activeSaves.clear()
        ioExecutor.shutdownNow()
    }

    @JavascriptInterface
    fun getInfo(): String = JSONObject()
        .put("appVersion", BuildConfig.VERSION_NAME)
        .put("versionCode", BuildConfig.VERSION_CODE)
        .put("sdkInt", Build.VERSION.SDK_INT)
        .put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
        .put("keepAliveEnabled", RelayKeepAliveService.isEnabled(context))
        .put("notificationsGranted", NotificationHelper.isPermissionGranted(context))
        .put("canNotify", true)
        .put("safeInsetTop", safeInsetTopDp)
        .put("safeInsetBottom", safeInsetBottomDp)
        .toString()

    @JavascriptInterface
    fun setSystemBars(bgColorHex: String, isDark: Boolean) {
        mainHandler.post { host.onSetSystemBars(bgColorHex, isDark) }
    }

    @JavascriptInterface
    fun openQrScanner() {
        mainHandler.post { host.onOpenQrScanner() }
    }

    @JavascriptInterface
    fun showNotification(payloadJson: String) {
        val obj = runCatching { JSONObject(payloadJson) }.getOrNull() ?: return
        val tag = obj.optString("tag", "clowder")
        val title = obj.optString("title", "")
        val body = obj.optString("body", "")
        val hostId = obj.optString("hostId", "").ifBlank { null }
        val topicId = obj.optString("topicId", "").ifBlank { null }
        NotificationHelper.showAlert(context, tag, title, body, hostId, topicId)
    }

    @JavascriptInterface
    fun clearNotification(tag: String) {
        NotificationHelper.clearAlert(context, tag)
    }

    @JavascriptInterface
    fun setKeepAliveEnabled(enabled: Boolean) {
        mainHandler.post { host.onSetKeepAliveEnabled(enabled) }
    }

    @JavascriptInterface
    fun updateKeepAliveStatus(title: String, subtitle: String) {
        RelayKeepAliveService.updateStatus(context, title, subtitle)
    }

    @JavascriptInterface
    fun requestNotificationPermission() {
        mainHandler.post { host.onRequestNotificationPermission() }
    }

    @JavascriptInterface
    fun openBatteryOptimizationSettings() {
        mainHandler.post { host.onOpenBatterySettings() }
    }

    @JavascriptInterface
    fun drainPendingEvents(): String {
        val arr = JSONArray()
        synchronized(eventLock) {
            while (pendingEvents.isNotEmpty()) {
                val raw = pendingEvents.removeFirst()
                runCatching { arr.put(JSONObject(raw)) }
            }
            jsReady = true
        }
        return arr.toString()
    }

    @JavascriptInterface
    fun releaseSharedFile(token: String) {
        shareInbox.release(token)
    }

    @JavascriptInterface
    fun beginFileSave(requestId: String, filename: String, mimeType: String) {
        ioExecutor.execute {
            runCatching {
                val safeName = sanitizeFilename(filename)
                val tmp = File(context.cacheDir, "dl_$requestId.tmp")
                activeSaves[requestId] = ActiveFileSave(safeName, mimeType.ifBlank { "application/octet-stream" }, tmp, FileOutputStream(tmp))
            }.onFailure { err ->
                emitFileSaveResult(requestId, false, null, err.message ?: "Failed to initialize download")
            }
        }
    }

    @JavascriptInterface
    fun writeFileChunk(requestId: String, base64Chunk: String) {
        ioExecutor.execute {
            val save = activeSaves[requestId] ?: return@execute
            runCatching {
                val bytes = Base64.decode(base64Chunk, Base64.DEFAULT)
                save.out.write(bytes)
            }.onFailure { err ->
                activeSaves.remove(requestId)
                runCatching { save.out.close() }
                runCatching { save.tempFile.delete() }
                emitFileSaveResult(requestId, false, null, err.message ?: "Write failed")
            }
        }
    }

    @JavascriptInterface
    fun finishFileSave(requestId: String) {
        ioExecutor.execute {
            val save = activeSaves.remove(requestId)
            if (save == null) {
                emitFileSaveResult(requestId, false, null, "Download session not found")
                return@execute
            }
            try {
                save.out.flush()
                save.out.close()
                val savedPath = persistToDownloads(save.tempFile, save.filename, save.mimeType)
                emitFileSaveResult(requestId, true, savedPath, null)
            } catch (err: Exception) {
                emitFileSaveResult(requestId, false, null, err.message ?: "Failed to save file")
            } finally {
                runCatching { save.tempFile.delete() }
            }
        }
    }

    private fun persistToDownloads(source: File, filename: String, mimeType: String): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = context.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, filename)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/Clowder")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("Cannot create Downloads entry")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    source.inputStream().use { input -> input.copyTo(out) }
                } ?: throw IllegalStateException("Cannot open Downloads stream")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
                return "Download/Clowder/$filename"
            } catch (err: Exception) {
                runCatching { resolver.delete(uri, null, null) }
                throw err
            }
        }

        @Suppress("DEPRECATION")
        val dir = File(
            Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
            "Clowder",
        ).apply { mkdirs() }
        val target = uniqueFile(dir, filename)
        source.inputStream().use { input ->
            FileOutputStream(target).use { out: OutputStream -> input.copyTo(out) }
        }
        return target.absolutePath
    }

    private fun uniqueFile(dir: File, filename: String): File {
        var candidate = File(dir, filename)
        if (!candidate.exists()) return candidate
        val dot = filename.lastIndexOf('.')
        val stem = if (dot > 0) filename.substring(0, dot) else filename
        val ext = if (dot > 0) filename.substring(dot) else ""
        var n = 1
        while (candidate.exists()) {
            candidate = File(dir, "$stem ($n)$ext")
            n += 1
        }
        return candidate
    }

    private fun sanitizeFilename(raw: String): String =
        raw.replace(Regex("""[/\\:*?"<>|\u0000-\u001F]"""), "_").trim().ifEmpty { "download" }

    private fun emitFileSaveResult(requestId: String, saved: Boolean, path: String?, error: String?) {
        val obj = JSONObject()
            .put("type", "file_save_result")
            .put("requestId", requestId)
            .put("saved", saved)
        if (!path.isNullOrBlank()) obj.put("path", path)
        if (!error.isNullOrBlank()) obj.put("error", error)
        emitEvent(obj.toString())
    }
}
