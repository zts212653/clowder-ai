package ai.clowder.app

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI

internal interface UpdateTransport {
    fun fetchReleases(channel: String, isCancelled: () -> Boolean): List<ReleaseRecord>
    fun fetchSha256Text(url: String, isCancelled: () -> Boolean): String
    fun downloadApk(
        target: SelectedAndroidRelease,
        updatesDir: File,
        expectedSha256: String,
        isCancelled: () -> Boolean,
        onTotalBytes: (Long) -> Unit,
        onProgress: (Long, Long) -> Unit,
    ): File
    fun cancelActive()
}

internal class HttpUpdateTransport(
    private val currentVersion: String,
    private val openConnection: (URI) -> HttpURLConnection = { it.toURL().openConnection() as HttpURLConnection },
) : UpdateTransport {
    private val connLock = Any()
    private var activeConn: HttpURLConnection? = null
    private var activeIsCancelled: (() -> Boolean)? = null

    override fun fetchReleases(channel: String, isCancelled: () -> Boolean): List<ReleaseRecord> {
        val accept = "application/vnd.github+json"
        val releases = parseGitHubReleases(
            fetchTrustedText(ApkUpdateLogic.releasesApiUrlForChannel(channel), accept, ApkUpdateLogic.MAX_API_BYTES, isCancelled),
        )
        if (channel == ApkUpdateLogic.CHANNEL_STABLE &&
            ApkUpdateLogic.selectAndroidRelease(releases, channel) == null &&
            !isCancelled()
        ) {
            return parseGitHubReleases(
                fetchTrustedText(ApkUpdateLogic.RELEASES_LIST_API_URL, accept, ApkUpdateLogic.MAX_API_BYTES, isCancelled),
            )
        }
        return releases
    }

    override fun fetchSha256Text(url: String, isCancelled: () -> Boolean): String =
        fetchTrustedText(url, "text/plain, */*", ApkUpdateLogic.MAX_SHA_BYTES, isCancelled)

    override fun downloadApk(
        target: SelectedAndroidRelease,
        updatesDir: File,
        expectedSha256: String,
        isCancelled: () -> Boolean,
        onTotalBytes: (Long) -> Unit,
        onProgress: (Long, Long) -> Unit,
    ): File {
        val conn = openTrustedHttps(target.apkUrl, "application/vnd.android.package-archive, */*", 30_000, isCancelled)
        try {
            val contentLen = conn.contentLengthLong.takeIf { it > 0L } ?: target.apkSizeBytes
            if (contentLen > ApkUpdateLogic.MAX_APK_BYTES) throw IOException("APK exceeds maximum allowed size")
            onTotalBytes(contentLen)
            return conn.inputStream.use { stream ->
                ApkUpdateLogic.streamAndVerifyApk(
                    stream, updatesDir, target.tagName, expectedSha256, contentLen,
                    isCancelled = isCancelled, onProgress = onProgress,
                )
            }
        } finally {
            closeConn(conn)
        }
    }

    override fun cancelActive() {
        val conn = synchronized(connLock) {
            val current = activeConn ?: return@synchronized null
            if (activeIsCancelled?.invoke() != true) return@synchronized null
            activeConn = null
            activeIsCancelled = null
            current
        }
        conn?.let { runCatching { it.disconnect() } }
    }

    private fun closeConn(conn: HttpURLConnection) {
        synchronized(connLock) {
            if (activeConn === conn) {
                activeConn = null
                activeIsCancelled = null
            }
        }
        conn.disconnect()
    }

    private fun fetchTrustedText(urlStr: String, accept: String, maxBytes: Int, isCancelled: () -> Boolean): String {
        val conn = openTrustedHttps(urlStr, accept, 20_000, isCancelled)
        try {
            return conn.inputStream.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0
                while (true) {
                    if (isCancelled()) throw IOException("Cancelled")
                    val n = input.read(buf)
                    if (n <= 0) break
                    total += n
                    if (total > maxBytes) throw IOException("Response exceeds size limit")
                    out.write(buf, 0, n)
                }
                out.toString(Charsets.UTF_8.name())
            }
        } finally {
            closeConn(conn)
        }
    }

    private fun openTrustedHttps(
        initialUrl: String,
        accept: String,
        readTimeoutMs: Int,
        isCancelled: () -> Boolean,
    ): HttpURLConnection {
        var currentUrl = initialUrl.trim()
        for (hop in 0..ApkUpdateLogic.MAX_REDIRECTS) {
            if (isCancelled()) throw IOException("Cancelled")
            if (!ApkUpdateLogic.isTrustedDownloadUrl(currentUrl)) throw IOException("Blocked untrusted update URL")
            val parsedUri = runCatching { URI(currentUrl) }.getOrElse { throw IOException("Invalid update URL") }
            val conn = openConnection(parsedUri).apply {
                instanceFollowRedirects = false
                connectTimeout = 12_000
                readTimeout = readTimeoutMs
                requestMethod = "GET"
                setRequestProperty("Accept", accept)
                setRequestProperty("User-Agent", "Clowder-Android/$currentVersion")
            }
            synchronized(connLock) {
                if (isCancelled()) {
                    conn.disconnect()
                    throw IOException("Cancelled")
                }
                activeConn = conn
                activeIsCancelled = isCancelled
            }
            val code = try {
                conn.responseCode
            } catch (err: Exception) {
                closeConn(conn)
                throw err
            }
            if (code in setOf(301, 302, 303, 307, 308)) {
                val loc = conn.getHeaderField("Location")?.trim().orEmpty()
                closeConn(conn)
                if (loc.isEmpty()) throw IOException("Empty redirect location")
                currentUrl = runCatching { parsedUri.resolve(loc).toString() }
                    .getOrElse { throw IOException("Invalid redirect URL") }
                continue
            }
            if (code !in 200..299) {
                closeConn(conn)
                throw IOException("HTTP $code")
            }
            return conn
        }
        throw IOException("Too many redirects")
    }

    private fun parseGitHubReleases(raw: String): List<ReleaseRecord> {
        val trimmed = raw.trimStart()
        val arr = if (trimmed.startsWith("{")) JSONArray().put(JSONObject(trimmed)) else JSONArray(trimmed)
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val assetsArr = obj.optJSONArray("assets")
                val assets = buildList(assetsArr?.length() ?: 0) {
                    if (assetsArr != null) {
                        for (j in 0 until assetsArr.length()) {
                            val a = assetsArr.optJSONObject(j) ?: continue
                            add(ReleaseAssetRecord(a.optString("name", ""), a.optString("browser_download_url", ""), a.optLong("size", 0L)))
                        }
                    }
                }
                add(ReleaseRecord(obj.optString("tag_name", ""), obj.optString("body", ""), obj.optBoolean("draft", false), obj.optBoolean("prerelease", false), assets))
            }
        }
    }
}

internal fun encodeUpdateStateObject(snap: UpdateStateSnapshot): JSONObject {
    val obj = JSONObject()
        .put("status", snap.status)
        .put("channel", snap.channel)
        .put("currentVersion", snap.currentVersion)
    if (snap.latestVersion != null) {
        obj.put("latestVersion", snap.latestVersion)
        val notes = JSONArray()
        snap.highlights.forEach(notes::put)
        obj.put("highlights", notes)
    }
    if (snap.downloadedBytes > 0L) obj.put("downloadedBytes", snap.downloadedBytes)
    if (snap.totalBytes > 0L) obj.put("totalBytes", snap.totalBytes)
    if (snap.error.isNotEmpty()) obj.put("error", snap.error)
    return obj
}

internal fun encodeUpdateEventJson(snap: UpdateStateSnapshot): String =
    JSONObject().put("type", "update_state").put("state", encodeUpdateStateObject(snap)).toString()
