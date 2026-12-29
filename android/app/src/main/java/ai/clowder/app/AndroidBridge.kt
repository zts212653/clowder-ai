package ai.clowder.app

import android.content.ContentValues
import android.content.Context
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.UUID

interface AndroidBridgeHost {
    fun onSetSystemBars(bgColorHex: String, isDark: Boolean)
    fun onVideoAccepted(key: String, name: String)
    fun onOpenQrScanner()
    fun onSetKeepAliveEnabled(enabled: Boolean)
    fun onRequestNotificationPermission()
    fun onOpenBatterySettings()
    fun onInstallUpdateApk(install: ReadyInstall)
}

internal class PendingEvents {
    private val entries = ArrayDeque<String>()

    fun add(event: String): String? {
        entries.addLast(event)
        return if (entries.size > 64) entries.removeFirst() else null
    }

    fun drain() = entries.toList().also { entries.clear() }
}

/**
 * Native calls for the bundled mobile shell.
 * Owns zero protocol or conversation state — WebView remains the single source of truth.
 */
class AndroidBridge(
    private val context: Context,
    private val host: AndroidBridgeHost,
    private val shareInbox: ShareInbox,
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val eventLock = Any()
    private val pendingEvents = PendingEvents()
    internal val videoRequests = VideoRequests()

    @JavascriptInterface
    fun prepareVideoCapture(draftKey: String?, direct: Boolean) {
        videoRequests.prepare(draftKey, direct)
    }

    @JavascriptInterface
    fun videoAccepted(key: String?, name: String?) {
        if (key != null && name != null) mainHandler.post { host.onVideoAccepted(key, name) }
    }

    private val downloads = DownloadStaging(context.cacheDir)
    private val updater = AppUpdater(
        context = context,
        currentVersion = BuildConfig.VERSION_NAME,
        onStateChanged = { ev -> emitEvent(ev) },
        onInstallReady = { install -> mainHandler.post { host.onInstallUpdateApk(install) } },
    )

    @Volatile
    private var webView: WebView? = null

    private var jsReady: Boolean = false

    @Volatile
    private var safeInsetTopDp: Int = 0

    @Volatile
    private var safeInsetBottomDp: Int = 0

    fun attachWebView(wv: WebView) {
        // addJavascriptInterface is visible in every frame. Give only the local
        // top document the per-WebView key, before any page script can run.
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
        webView = wv
        RelayKeepAliveService.attach()
        val key = UUID.randomUUID().toString()
        wv.addJavascriptInterface(object {
            @JavascriptInterface
            fun connect(value: String?): AndroidBridge? = if (value == key) this@AndroidBridge else null
        }, "__clowderConnect")
        // Resolve lazily: WebView 124 drops Java objects returned before navigation commits.
        WebViewCompat.addDocumentStartJavaScript(
            wv,
            """
            if (window === top && location.protocol === "http:") {
              let bridge;
              Object.defineProperty(window, '__clowderAndroid', {
                get: () => bridge ||= window.__clowderConnect.connect('$key')
              });
            }
            """.trimIndent(),
            setOf(LocalAssetServer.ORIGIN),
        )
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
        videoRequests.take()
        synchronized(eventLock) {
            jsReady = false
        }
    }

    fun emitEvent(eventJson: String) {
        synchronized(eventLock) {
            if (webView == null) return
            if (!jsReady) {
                pendingEvents.add(eventJson)?.let { dropped ->
                    val files = JSONObject(dropped).optJSONArray("files")
                    if (files != null) for (i in 0 until files.length()) {
                        shareInbox.release(files.getJSONObject(i).getString("token"))
                    }
                }
                return
            }
        }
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
        if (webView != null) RelayKeepAliveService.detach(context)
        webView = null
        mainHandler.removeCallbacksAndMessages(null)
        downloads.close()
        updater.shutdown()
    }

    internal fun savePendingUpdateInstall(install: ReadyInstall, awaitingPermission: Boolean) =
        updater.savePendingInstall(install, awaitingPermission)

    fun resumePendingUpdateInstall(canInstall: Boolean) = updater.resumePendingInstall(canInstall)

    fun markUpdateInstallLaunched() = updater.markInstallLaunched()

    fun markUpdateInstallFailed(message: String) = updater.markInstallFailed(message)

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
        mainHandler.post { RelayKeepAliveService.updateStatus(context, title, subtitle) }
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
    fun getUpdateState(): String = updater.getStateJson()

    @JavascriptInterface
    fun checkForUpdate(manual: Boolean) {
        updater.checkForUpdate(manual)
    }

    @JavascriptInterface
    fun setUpdateChannel(channel: String?) {
        updater.setChannel(channel)
    }

    @JavascriptInterface
    fun startUpdateInstall() {
        updater.startUpdateInstall()
    }

    @JavascriptInterface
    fun drainPendingEvents(): String = synchronized(eventLock) {
        jsReady = true
        pendingEvents.drain().joinToString(",", "[", "]")
    }

    @JavascriptInterface
    fun releaseSharedFile(token: String) {
        shareInbox.release(token)
    }

    private inline fun saveStep(id: String, step: () -> Unit) {
        try {
            step()
        } catch (err: Exception) {
            emitFileSaveResult(id, false, null, err.message ?: "Download failed")
        }
    }

    @JavascriptInterface
    fun beginFileSave(requestId: String, filename: String, mimeType: String) = saveStep(requestId) {
        downloads.begin(requestId, sanitizeFilename(filename), mimeType)
    }

    @JavascriptInterface
    fun writeFileChunk(requestId: String, base64Chunk: String) = saveStep(requestId) {
        downloads.write(requestId, base64Chunk)
    }

    @JavascriptInterface
    fun finishFileSave(requestId: String) = saveStep(requestId) {
        val path = downloads.finish(requestId, ::persistToDownloads)
        emitFileSaveResult(requestId, true, path, null)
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
                // MediaStore can rename duplicate downloads at insertion.
                return "Download/Clowder/${context.queryDisplayName(uri) ?: filename}"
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
