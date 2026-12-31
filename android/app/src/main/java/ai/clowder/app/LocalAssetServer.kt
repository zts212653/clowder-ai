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

        internal fun isSharePath(path: String?) = path?.startsWith(SHARE_PREFIX) == true

        internal val shareHeaders = mapOf(
            "Cache-Control" to "no-store",
            "Content-Disposition" to "attachment",
            "X-Content-Type-Options" to "nosniff",
            "Content-Security-Policy" to "sandbox; default-src 'none'; frame-ancestors 'none'",
        )

        internal fun isAppOrigin(scheme: String?, authority: String?) =
            scheme.equals("http", true) &&
                (authority.equals(HOST, true) || authority.equals("$HOST:80", true))

        internal fun isAppBlobSubframe(scheme: String?, encodedSchemeSpecificPart: String?, mainFrame: Boolean): Boolean {
            if (mainFrame || !scheme.equals("blob", true) || encodedSchemeSpecificPart.isNullOrEmpty()) return false
            val sep = encodedSchemeSpecificPart.indexOf("://")
            if (sep <= 0) return false
            val slash = encodedSchemeSpecificPart.indexOf('/', sep + 3)
            if (slash < 0 || slash == encodedSchemeSpecificPart.lastIndex) return false
            val next = encodedSchemeSpecificPart[slash + 1]
            if (next == '?' || next == '#') return false
            return isAppOrigin(
                encodedSchemeSpecificPart.substring(0, sep),
                encodedSchemeSpecificPart.substring(sep + 3, slash),
            )
        }

        internal fun canOpenExternal(scheme: String?, mainFrame: Boolean, gesture: Boolean) =
            mainFrame && gesture && (scheme.equals("http", true) || scheme.equals("https", true))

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

    fun isAppOrigin(uri: Uri) = isAppOrigin(uri.scheme, uri.encodedAuthority)

    fun intercept(uri: Uri, mainFrame: Boolean): WebResourceResponse? {
        // shouldOverrideUrlLoading does not run for POST navigations.
        if (!isAppOrigin(uri)) return if (mainFrame) notFoundResponse() else null
        val rawPath = uri.path ?: "/"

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

        if (isSharePath(rawPath)) {
            if (mainFrame) return notFoundResponse()
            val stream = shareInbox.openStream(rawPath.removePrefix(SHARE_PREFIX)) ?: return notFoundResponse()
            // File metadata travels in the share event. Never render provider-supplied MIME types.
            return WebResourceResponse("application/octet-stream", null, 200, "OK", shareHeaders, stream)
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
