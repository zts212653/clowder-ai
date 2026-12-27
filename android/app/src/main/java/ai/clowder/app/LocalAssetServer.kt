package ai.clowder.app

import android.content.Context
import android.net.Uri
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.IOException

/**
 * Serves the bundled React mobile shell from APK assets under the fixed virtual
 * Secure Context origin http://clowder.localhost/ so Web Crypto & IndexedDB
 * stay persistent while direct LAN ws:// tunnels work without mixed-content blocks.
 */
class LocalAssetServer(
    private val context: Context,
    private val shareInbox: ShareInbox,
) {
    companion object {
        const val HOST = "clowder.localhost"
        const val ORIGIN = "http://$HOST"
        private const val ASSETS_ROOT = "web"
        private const val SHARE_PREFIX = "/__android_share/"

        internal fun normalizeAssetPath(rawPath: String): String? {
            val segments = rawPath.split('/').filter { it.isNotEmpty() }
            val clean = ArrayList<String>(segments.size)
            for (seg in segments) {
                if (seg == "." || seg == ".." || seg.contains('\\') || seg.contains('\u0000')) {
                    return null
                }
                clean.add(seg)
            }
            return clean.joinToString("/")
        }

        internal fun guessMimeType(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
            "html", "htm" -> "text/html"
            "js", "mjs" -> "application/javascript"
            "css" -> "text/css"
            "json" -> "application/json"
            "webmanifest" -> "application/manifest+json"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "ico" -> "image/x-icon"
            "woff2" -> "font/woff2"
            "woff" -> "font/woff"
            "ttf" -> "font/ttf"
            "txt" -> "text/plain"
            else -> "application/octet-stream"
        }
    }

    fun isAppOrigin(uri: Uri?): Boolean {
        if (uri == null) return false
        return uri.scheme.equals("http", ignoreCase = true) &&
            uri.host.equals(HOST, ignoreCase = true) &&
            (uri.port == -1 || uri.port == 80)
    }

    fun intercept(uri: Uri?): WebResourceResponse? {
        if (!isAppOrigin(uri)) return null
        val rawPath = uri?.path ?: "/"

        if (rawPath == "/api/v1/health") {
            val payload = """{"mode":"relay","android":true}""".toByteArray(Charsets.UTF_8)
            return WebResourceResponse(
                "application/json",
                "UTF-8",
                200,
                "OK",
                mapOf("Cache-Control" to "no-store"),
                ByteArrayInputStream(payload),
            )
        }

        if (rawPath.startsWith(SHARE_PREFIX)) {
            val token = Uri.decode(rawPath.removePrefix(SHARE_PREFIX)).trim()
            val staged = shareInbox.openStream(token)
                ?: return notFoundResponse()
            return WebResourceResponse(
                staged.mimeType,
                null,
                200,
                "OK",
                mapOf(
                    "Cache-Control" to "no-store",
                    "Access-Control-Allow-Origin" to ORIGIN,
                ),
                staged.stream,
            )
        }

        val normalized = normalizeAssetPath(rawPath) ?: return notFoundResponse()
        val assetPath = if (normalized.isEmpty()) "$ASSETS_ROOT/index.html" else "$ASSETS_ROOT/$normalized"

        openAsset(assetPath)?.let { stream ->
            return WebResourceResponse(
                guessMimeType(assetPath),
                if (isTextMime(guessMimeType(assetPath))) "UTF-8" else null,
                200,
                "OK",
                mapOf("Cache-Control" to cacheHeaderFor(assetPath)),
                stream,
            )
        }

        // SPA fallback for extensionless client routes; missing static files return 404.
        val lastSeg = normalized.substringAfterLast('/')
        if (!lastSeg.contains('.')) {
            openAsset("$ASSETS_ROOT/index.html")?.let { stream ->
                return WebResourceResponse(
                    "text/html",
                    "UTF-8",
                    200,
                    "OK",
                    mapOf("Cache-Control" to "no-cache"),
                    stream,
                )
            }
        }
        return notFoundResponse()
    }

    private fun openAsset(path: String) = try {
        context.assets.open(path)
    } catch (_: IOException) {
        null
    }

    private fun cacheHeaderFor(assetPath: String): String =
        if (assetPath.contains("/assets/")) "public, max-age=31536000, immutable" else "no-cache"

    private fun isTextMime(mime: String): Boolean =
        mime.startsWith("text/") ||
            mime == "application/javascript" ||
            mime == "application/json" ||
            mime == "application/manifest+json" ||
            mime == "image/svg+xml"

    private fun notFoundResponse(): WebResourceResponse = WebResourceResponse(
        "text/plain",
        "UTF-8",
        404,
        "Not Found",
        mapOf("Cache-Control" to "no-store"),
        ByteArrayInputStream("Not Found".toByteArray(Charsets.UTF_8)),
    )
}
