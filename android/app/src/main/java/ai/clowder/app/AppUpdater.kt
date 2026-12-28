package ai.clowder.app

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors

internal data class ReleaseAssetRecord(
    val name: String,
    val downloadUrl: String,
    val sizeBytes: Long,
)

internal data class ReleaseRecord(
    val tagName: String,
    val body: String,
    val draft: Boolean,
    val prerelease: Boolean,
    val assets: List<ReleaseAssetRecord>,
)

internal data class SelectedAndroidRelease(
    val tagName: String,
    val apkName: String,
    val apkUrl: String,
    val apkSizeBytes: Long,
    val sha256Url: String,
    val highlights: List<String>,
)

internal data class ParsedSemver(
    val major: Int,
    val minor: Int,
    val patch: Int,
    val pre: String,
)

internal object ApkUpdateLogic {
    const val CHANNEL_STABLE = "stable"
    const val CHANNEL_BETA = "beta"
    const val DEFAULT_REPO = "zts212653/clowder-ai"
    const val LATEST_RELEASE_API_URL = "https://api.github.com/repos/$DEFAULT_REPO/releases/latest"
    const val RELEASES_LIST_API_URL = "https://api.github.com/repos/$DEFAULT_REPO/releases?per_page=30"
    const val MAX_APK_BYTES = 128L * 1024L * 1024L
    const val MAX_API_BYTES = 4 * 1024 * 1024
    const val MAX_SHA_BYTES = 4096
    const val MAX_REDIRECTS = 5

    private val describeSuffix = Regex("(-[0-9]+-g[0-9a-f]+(-dirty)?|-dirty)$")
    private val sha256HexRegex = Regex("^[0-9a-f]{64}$")
    private val safeFileChars = Regex("[^A-Za-z0-9._-]")
    private val trustedExactHosts = setOf(
        "github.com",
        "api.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com",
    )

    fun normalizeChannel(raw: String?): String =
        if (raw?.trim()?.equals(CHANNEL_BETA, ignoreCase = true) == true) CHANNEL_BETA else CHANNEL_STABLE

    fun defaultChannelForVersion(currentVersion: String): String =
        if (isPrereleaseVersion(currentVersion)) CHANNEL_BETA else CHANNEL_STABLE

    fun releasesApiUrlForChannel(channel: String): String =
        if (normalizeChannel(channel) == CHANNEL_BETA) RELEASES_LIST_API_URL else LATEST_RELEASE_API_URL

    fun normalizeVersionTag(raw: String): String {
        val trimmed = raw.trim()
        return if (trimmed.startsWith("v", ignoreCase = true)) trimmed.substring(1) else trimmed
    }

    fun isPrereleaseVersion(raw: String): Boolean {
        val norm = describeSuffix.replace(normalizeVersionTag(raw), "")
        val sv = parseSemver(norm) ?: return false
        return sv.pre.isNotEmpty()
    }

    fun parseSemver(raw: String): ParsedSemver? {
        var s = normalizeVersionTag(raw)
        if (s.isEmpty()) return null
        val plusIdx = s.indexOf('+')
        if (plusIdx >= 0) s = s.substring(0, plusIdx)
        val dashIdx = s.indexOf('-')
        val pre = if (dashIdx >= 0) s.substring(dashIdx + 1) else ""
        if (dashIdx >= 0) s = s.substring(0, dashIdx)
        val parts = s.split('.')
        if (parts.size !in 2..3) return null
        val major = parts[0].toIntOrNull() ?: return null
        val minor = parts[1].toIntOrNull() ?: return null
        val patch = if (parts.size == 3) (parts[2].toIntOrNull() ?: return null) else 0
        if (major < 0 || minor < 0 || patch < 0) return null
        return ParsedSemver(major, minor, patch, pre)
    }

    fun compareSemver(a: ParsedSemver, b: ParsedSemver): Int {
        if (a.major != b.major) return a.major.compareTo(b.major)
        if (a.minor != b.minor) return a.minor.compareTo(b.minor)
        if (a.patch != b.patch) return a.patch.compareTo(b.patch)
        if (a.pre.isEmpty() && b.pre.isEmpty()) return 0
        if (a.pre.isEmpty()) return 1
        if (b.pre.isEmpty()) return -1
        return comparePrerelease(a.pre, b.pre)
    }

    private fun comparePrerelease(a: String, b: String): Int {
        if (a == b) return 0
        val pa = a.split('.')
        val pb = b.split('.')
        val limit = minOf(pa.size, pb.size)
        for (i in 0 until limit) {
            if (pa[i] == pb[i]) continue
            val na = parseNonNegInt(pa[i])
            val nb = parseNonNegInt(pb[i])
            return when {
                na != null && nb != null -> na.compareTo(nb)
                na != null -> -1
                nb != null -> 1
                else -> pa[i].compareTo(pb[i])
            }
        }
        return pa.size.compareTo(pb.size)
    }

    private fun parseNonNegInt(s: String): Int? {
        if (s.isEmpty() || !s.all { it in '0'..'9' }) return null
        return s.toIntOrNull()
    }

    fun isNewerVersion(current: String, latest: String): Boolean {
        val curNorm = describeSuffix.replace(normalizeVersionTag(current), "")
        val latNorm = normalizeVersionTag(latest)
        if (latNorm.isEmpty() || curNorm == latNorm) return false
        val latSV = parseSemver(latNorm) ?: return curNorm != latNorm
        val curSV = parseSemver(curNorm) ?: return true
        return compareSemver(curSV, latSV) < 0
    }

    fun isTrustedDownloadUrl(rawUrl: String): Boolean {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return false
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
        if (!uri.scheme.equals("https", ignoreCase = true)) return false
        if (!uri.rawUserInfo.isNullOrEmpty()) return false
        if (uri.port != -1 && uri.port != 443) return false
        val host = uri.host?.lowercase(Locale.ROOT)?.trimEnd('.') ?: return false
        return host in trustedExactHosts
    }

    fun selectAndroidRelease(
        releases: List<ReleaseRecord>,
        channel: String,
    ): SelectedAndroidRelease? {
        val normChannel = normalizeChannel(channel)
        var best: SelectedAndroidRelease? = null
        var bestSV: ParsedSemver? = null

        for (rel in releases) {
            val tag = rel.tagName.trim()
            if (rel.draft || tag.isEmpty()) continue
            val sv = parseSemver(tag) ?: continue
            val isPre = rel.prerelease || sv.pre.isNotEmpty()
            if (normChannel != CHANNEL_BETA && isPre) continue

            val apk = pickApkAsset(tag, rel.assets) ?: continue
            if (!isTrustedDownloadUrl(apk.downloadUrl)) continue
            val sha = rel.assets.firstOrNull { it.name.equals("${apk.name}.sha256", ignoreCase = true) }
                ?: continue
            if (!isTrustedDownloadUrl(sha.downloadUrl)) continue

            if (bestSV == null || compareSemver(bestSV, sv) < 0) {
                bestSV = sv
                best = SelectedAndroidRelease(
                    tagName = tag,
                    apkName = apk.name,
                    apkUrl = apk.downloadUrl.trim(),
                    apkSizeBytes = apk.sizeBytes.coerceAtLeast(0L),
                    sha256Url = sha.downloadUrl.trim(),
                    highlights = extractReleaseHighlights(rel.body),
                )
            }
        }
        return best
    }

    private fun pickApkAsset(tag: String, assets: List<ReleaseAssetRecord>): ReleaseAssetRecord? {
        val exactName = "Clowder-AI_${tag}_android.apk"
        assets.firstOrNull { it.name == exactName }?.let { return it }
        val apkCandidates = assets.filter {
            it.name.endsWith(".apk", ignoreCase = true) && !it.name.contains("debug", ignoreCase = true)
        }
        return apkCandidates.singleOrNull()
    }

    fun parseSha256Text(raw: String, expectedFilename: String): String? {
        for (line in raw.lineSequence()) {
            val trimmed = line.trim()
            if (trimmed.isEmpty() || trimmed.startsWith("#")) continue
            val parts = trimmed.split(Regex("\\s+"), limit = 2)
            val hash = parts[0].lowercase(Locale.ROOT)
            if (!sha256HexRegex.matches(hash)) continue
            if (parts.size == 1) return hash
            val fileToken = parts[1].trim().removePrefix("*")
            val baseName = fileToken.substringAfterLast('/').substringAfterLast('\\')
            if (baseName == expectedFilename) return hash
        }
        return null
    }

    fun extractReleaseHighlights(body: String, maxItems: Int = 4): List<String> {
        val out = ArrayList<String>(maxItems)
        for (line in body.lineSequence()) {
            val trimmed = line.trim()
            if (!trimmed.startsWith("- ") && !trimmed.startsWith("* ")) continue
            val cleaned = trimmed
                .substring(2)
                .replace(Regex("\\[([^\\]]+)]\\([^)]+\\)"), "$1")
                .replace("**", "")
                .replace("`", "")
                .trim()
            if (cleaned.isEmpty()) continue
            out.add(if (cleaned.length > 140) "${cleaned.take(139)}…" else cleaned)
            if (out.size >= maxItems) break
        }
        return out
    }

    fun safeApkFileName(tagName: String): String {
        val safeTag = safeFileChars.replace(normalizeVersionTag(tagName), "_").trim('_').ifEmpty { "latest" }
        return "clowder_$safeTag.apk"
    }

    fun computeSha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buf = ByteArray(16 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun streamAndVerifyApk(
        input: InputStream,
        updatesDir: File,
        tagName: String,
        expectedSha256: String,
        totalBytes: Long,
        maxBytes: Long = MAX_APK_BYTES,
        isCancelled: () -> Boolean = { false },
        onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
    ): File {
        val expected = expectedSha256.trim().lowercase(Locale.ROOT)
        require(sha256HexRegex.matches(expected)) { "Invalid expected SHA-256" }
        updatesDir.mkdirs()
        val finalName = safeApkFileName(tagName)
        val finalFile = File(updatesDir, finalName)
        val partFile = File.createTempFile("clowder_dl_", ".part", updatesDir)

        val digest = MessageDigest.getInstance("SHA-256")
        var downloaded = 0L
        var lastEmitAt = 0L
        var lastEmitPct = -1
        try {
            FileOutputStream(partFile).use { out ->
                val buf = ByteArray(16 * 1024)
                while (true) {
                    if (isCancelled()) throw IOException("Download cancelled")
                    val n = input.read(buf)
                    if (n <= 0) break
                    downloaded += n
                    if (downloaded > maxBytes) {
                        throw IOException("APK exceeds maximum allowed size")
                    }
                    out.write(buf, 0, n)
                    digest.update(buf, 0, n)
                    val now = System.currentTimeMillis()
                    if (totalBytes > 0L) {
                        val pct = ((downloaded * 100L) / totalBytes).toInt().coerceIn(0, 100)
                        if (pct != lastEmitPct && (pct - lastEmitPct >= 2 || now - lastEmitAt >= 150L || pct == 100)) {
                            lastEmitPct = pct
                            lastEmitAt = now
                            onProgress(downloaded, totalBytes)
                        }
                    } else if (now - lastEmitAt >= 150L) {
                        lastEmitAt = now
                        onProgress(downloaded, 0L)
                    }
                }
            }
            if (isCancelled()) throw IOException("Download cancelled")
            if (downloaded <= 0L) throw IOException("Downloaded APK is empty")
            val actual = digest.digest().joinToString("") { "%02x".format(it) }
            if (actual != expected) {
                throw IOException("SHA-256 mismatch (expected ${expected.take(12)}, got ${actual.take(12)})")
            }
            if (!partFile.renameTo(finalFile)) {
                throw IOException("Failed to commit verified APK")
            }
            updatesDir.listFiles()?.forEach { f ->
                if (f.isFile && f.name != finalName && !f.name.endsWith(".part")) f.delete()
            }
            return finalFile
        } catch (err: Exception) {
            partFile.delete()
            throw err
        }
    }

    fun cleanupStaleFiles(updatesDir: File, currentVersion: String) {
        val files = updatesDir.listFiles() ?: return
        val stalePartCutoff = System.currentTimeMillis() - 60_000L
        for (file in files) {
            if (!file.isFile) continue
            if (file.name.endsWith(".part")) {
                if (file.lastModified() < stalePartCutoff) file.delete()
                continue
            }
            if (file.name.startsWith("clowder_") && file.name.endsWith(".apk")) {
                val cachedVer = file.name.removePrefix("clowder_").removeSuffix(".apk")
                if (parseSemver(cachedVer) == null || !isNewerVersion(currentVersion, cachedVer)) {
                    file.delete()
                }
            }
        }
    }
}

class AppUpdater(
    private val context: Context,
    private val currentVersion: String,
    private val onStateChanged: (String) -> Unit,
    private val onInstallReady: (File) -> Unit,
    private val onResetPendingInstall: () -> Unit,
) {
    private companion object {
        const val PREFS_NAME = "clowder_updater"
        const val KEY_CHANNEL = "channel"
        const val KEY_UP_TO_DATE_AT_MS = "up_to_date_at_ms"
        const val SILENT_THROTTLE_MS = 30L * 60L * 1000L
    }

    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val updatesDir = File(context.cacheDir, "updates")
    private val executor = Executors.newSingleThreadExecutor()
    private val lock = Any()

    private var channel: String = loadChannel()
    private var status: String = "idle"
    private var checking: Boolean = false
    private var manualCheck: Boolean = false
    private var downloading: Boolean = false
    private var generation: Long = 0L
    private var candidate: SelectedAndroidRelease? = null
    private var verifiedApk: File? = null
    private var verifiedSha256: String? = null
    private var downloadedBytes: Long = 0L
    private var totalBytes: Long = 0L
    private var errorMessage: String = ""
    private var upToDateCheckedAtMs: Long = prefs.getLong(KEY_UP_TO_DATE_AT_MS, 0L)
    @Volatile private var activeConn: HttpURLConnection? = null
    @Volatile private var closed = false

    init {
        submitLockedOrIgnore {
            runCatching { ApkUpdateLogic.cleanupStaleFiles(updatesDir, currentVersion) }
        }
    }

    private fun loadChannel(): String {
        val saved = prefs.getString(KEY_CHANNEL, null)
        return if (saved.isNullOrBlank()) {
            ApkUpdateLogic.defaultChannelForVersion(currentVersion)
        } else {
            ApkUpdateLogic.normalizeChannel(saved)
        }
    }

    fun getStateJson(): String = synchronized(lock) { buildStateObjectLocked().toString() }

    fun setChannel(rawChannel: String?) {
        val next = ApkUpdateLogic.normalizeChannel(rawChannel)
        var shouldResetInstall = false
        synchronized(lock) {
            if (closed || downloading) return
            if (next == channel) return
            channel = next
            generation += 1
            checking = false
            manualCheck = false
            candidate = null
            verifiedApk = null
            verifiedSha256 = null
            downloadedBytes = 0L
            totalBytes = 0L
            errorMessage = ""
            upToDateCheckedAtMs = 0L
            prefs.edit().putString(KEY_CHANNEL, next).remove(KEY_UP_TO_DATE_AT_MS).apply()
            activeConn?.let { runCatching { it.disconnect() } }
            shouldResetInstall = true
        }
        if (shouldResetInstall) onResetPendingInstall()
        checkForUpdate(manual = true)
    }

    fun checkForUpdate(manual: Boolean) {
        val activeChannel: String
        val myGen: Long
        var emitNow = false
        synchronized(lock) {
            if (closed || downloading) return
            if (checking) {
                if (manual && !manualCheck) {
                    manualCheck = true
                    status = "checking"
                    errorMessage = ""
                    emitNow = true
                } else {
                    return
                }
            } else {
                val now = System.currentTimeMillis()
                if (!manual && upToDateCheckedAtMs > 0L && now - upToDateCheckedAtMs < SILENT_THROTTLE_MS) {
                    return
                }
                generation += 1
                myGen = generation
                checking = true
                manualCheck = manual
                activeChannel = channel
                if (manual) {
                    status = "checking"
                    errorMessage = ""
                    emitNow = true
                }
                submitLocked { runCheck(activeChannel, myGen) }
            }
        }
        if (emitNow) emitState()
    }

    private fun runCheck(activeChannel: String, myGen: Long) {
        try {
            val rawJson = fetchTrustedText(
                ApkUpdateLogic.releasesApiUrlForChannel(activeChannel),
                accept = "application/vnd.github+json",
                maxBytes = ApkUpdateLogic.MAX_API_BYTES,
            )
            var releases = parseGitHubReleases(rawJson)
            var selected = ApkUpdateLogic.selectAndroidRelease(releases, activeChannel)
            // Fallback to full list if /releases/latest didn't include an Android APK asset.
            if (selected == null && activeChannel == ApkUpdateLogic.CHANNEL_STABLE) {
                val listJson = fetchTrustedText(
                    ApkUpdateLogic.RELEASES_LIST_API_URL,
                    accept = "application/vnd.github+json",
                    maxBytes = ApkUpdateLogic.MAX_API_BYTES,
                )
                releases = parseGitHubReleases(listJson)
                selected = ApkUpdateLogic.selectAndroidRelease(releases, activeChannel)
            }
            val now = System.currentTimeMillis()
            var resetPending = false
            synchronized(lock) {
                if (closed || myGen != generation) return
                val wasManual = manualCheck
                checking = false
                manualCheck = false
                errorMessage = ""
                if (selected != null && ApkUpdateLogic.isNewerVersion(currentVersion, selected.tagName)) {
                    if (candidate?.tagName != selected.tagName) resetPending = true
                    candidate = selected
                    verifiedApk = null
                    verifiedSha256 = null
                    totalBytes = selected.apkSizeBytes
                    downloadedBytes = 0L
                    status = "available"
                    upToDateCheckedAtMs = 0L
                    prefs.edit().remove(KEY_UP_TO_DATE_AT_MS).apply()
                } else {
                    if (candidate != null) resetPending = true
                    candidate = null
                    verifiedApk = null
                    verifiedSha256 = null
                    downloadedBytes = 0L
                    totalBytes = 0L
                    status = if (wasManual) "up_to_date" else "idle"
                    upToDateCheckedAtMs = now
                    prefs.edit().putLong(KEY_UP_TO_DATE_AT_MS, now).apply()
                }
            }
            if (resetPending) onResetPendingInstall()
            emitState()
        } catch (err: Exception) {
            var shouldEmit = false
            synchronized(lock) {
                if (closed || myGen != generation) return
                val wasManual = manualCheck
                checking = false
                manualCheck = false
                if (wasManual) {
                    status = "error"
                    errorMessage = err.message?.take(180) ?: "Update check failed"
                    shouldEmit = true
                }
            }
            if (shouldEmit) emitState()
        }
    }

    fun startUpdateInstall() {
        val target: SelectedAndroidRelease
        val readyFile: File?
        val readySha: String?
        val myGen: Long
        synchronized(lock) {
            if (closed || downloading) return
            target = candidate ?: return
            readyFile = verifiedApk?.takeIf { it.isFile }
            readySha = verifiedSha256
            myGen = generation
            if (readyFile != null && readySha != null) {
                status = "ready"
                errorMessage = ""
            } else {
                checking = false
                manualCheck = false
                downloading = true
                status = "downloading"
                downloadedBytes = 0L
                totalBytes = target.apkSizeBytes
                errorMessage = ""
                submitLocked { runDownload(target, myGen) }
            }
        }
        emitState()

        if (readyFile != null && readySha != null) {
            if (runCatching { ApkUpdateLogic.computeSha256(readyFile) }.getOrNull() == readySha) {
                onInstallReady(readyFile)
            } else {
                synchronized(lock) {
                    verifiedApk = null
                    verifiedSha256 = null
                }
                startUpdateInstall()
            }
        }
    }

    private fun runDownload(target: SelectedAndroidRelease, myGen: Long) {
        try {
            val shaRaw = fetchTrustedText(
                target.sha256Url,
                accept = "text/plain, */*",
                maxBytes = ApkUpdateLogic.MAX_SHA_BYTES,
            )
            val expectedSha = ApkUpdateLogic.parseSha256Text(shaRaw, target.apkName)
                ?: throw IOException("Invalid release SHA-256 checksum")

            val cached = File(updatesDir, ApkUpdateLogic.safeApkFileName(target.tagName))
            val finalApk = if (cached.isFile && runCatching { ApkUpdateLogic.computeSha256(cached) }.getOrNull() == expectedSha) {
                cached
            } else {
                downloadTrustedApk(target, expectedSha, myGen)
            }

            synchronized(lock) {
                if (closed || myGen != generation) return
                downloading = false
                verifiedApk = finalApk
                verifiedSha256 = expectedSha
                downloadedBytes = finalApk.length()
                totalBytes = finalApk.length()
                status = "ready"
                errorMessage = ""
            }
            emitState()
            if (!closed) onInstallReady(finalApk)
        } catch (err: Exception) {
            synchronized(lock) {
                if (closed || myGen != generation) return
                downloading = false
                status = "error"
                errorMessage = err.message?.take(180) ?: "APK download failed"
            }
            emitState()
        }
    }

    fun markAwaitingInstallPermission() {
        synchronized(lock) {
            if (closed) return
            status = "awaiting_permission"
            errorMessage = ""
        }
        emitState()
    }

    fun markInstallLaunched() {
        var changed = false
        synchronized(lock) {
            if (closed) return
            if (status == "awaiting_permission") {
                status = "ready"
                changed = true
            }
        }
        if (changed) emitState()
    }

    fun markInstallFailed(message: String) {
        synchronized(lock) {
            if (closed) return
            verifiedApk = null
            verifiedSha256 = null
            status = "error"
            errorMessage = message.take(180)
        }
        emitState()
    }

    fun shutdown() {
        val connToClose: HttpURLConnection?
        synchronized(lock) {
            closed = true
            generation += 1
            connToClose = activeConn
            activeConn = null
            executor.shutdownNow()
        }
        connToClose?.let { runCatching { it.disconnect() } }
    }

    private fun submitLocked(task: () -> Unit) {
        if (!closed && !executor.isShutdown) {
            executor.execute(task)
        }
    }

    private fun submitLockedOrIgnore(task: () -> Unit) {
        synchronized(lock) { submitLocked(task) }
    }

    private fun downloadTrustedApk(target: SelectedAndroidRelease, expectedSha: String, myGen: Long): File {
        val conn = openTrustedHttps(
            target.apkUrl,
            accept = "application/vnd.android.package-archive, */*",
            readTimeoutMs = 30_000,
        )
        try {
            val contentLen = conn.contentLengthLong.takeIf { it > 0L } ?: target.apkSizeBytes
            if (contentLen > ApkUpdateLogic.MAX_APK_BYTES) {
                throw IOException("APK exceeds maximum allowed size")
            }
            synchronized(lock) {
                if (!closed && myGen == generation) totalBytes = contentLen
            }
            conn.inputStream.use { stream ->
                return ApkUpdateLogic.streamAndVerifyApk(
                    input = stream,
                    updatesDir = updatesDir,
                    tagName = target.tagName,
                    expectedSha256 = expectedSha,
                    totalBytes = contentLen,
                    isCancelled = { closed || synchronized(lock) { myGen != generation } },
                    onProgress = { dl, total ->
                        synchronized(lock) {
                            if (closed || myGen != generation) return@streamAndVerifyApk
                            downloadedBytes = dl
                            if (total > 0L) totalBytes = total
                            status = "downloading"
                        }
                        emitState()
                    },
                )
            }
        } finally {
            clearActiveConn(conn)
            conn.disconnect()
        }
    }

    private fun fetchTrustedText(urlStr: String, accept: String, maxBytes: Int): String {
        val conn = openTrustedHttps(urlStr, accept = accept, readTimeoutMs = 20_000)
        try {
            conn.inputStream.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0
                while (true) {
                    if (closed) throw IOException("Cancelled")
                    val n = input.read(buf)
                    if (n <= 0) break
                    total += n
                    if (total > maxBytes) throw IOException("Response exceeds size limit")
                    out.write(buf, 0, n)
                }
                return out.toString(Charsets.UTF_8.name())
            }
        } finally {
            clearActiveConn(conn)
            conn.disconnect()
        }
    }

    private fun clearActiveConn(conn: HttpURLConnection) {
        synchronized(lock) {
            if (activeConn === conn) activeConn = null
        }
    }

    private fun openTrustedHttps(initialUrl: String, accept: String, readTimeoutMs: Int): HttpURLConnection {
        var currentUrl = initialUrl.trim()
        for (hop in 0..ApkUpdateLogic.MAX_REDIRECTS) {
            if (closed) throw IOException("Cancelled")
            if (!ApkUpdateLogic.isTrustedDownloadUrl(currentUrl)) {
                throw IOException("Blocked untrusted update URL")
            }
            val parsedUri = runCatching { URI(currentUrl) }.getOrElse {
                throw IOException("Invalid update URL")
            }
            val conn = (parsedUri.toURL().openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 12_000
                readTimeout = readTimeoutMs
                requestMethod = "GET"
                setRequestProperty("Accept", accept)
                setRequestProperty("User-Agent", "Clowder-Android/$currentVersion")
            }
            synchronized(lock) {
                if (closed) {
                    conn.disconnect()
                    throw IOException("Cancelled")
                }
                activeConn = conn
            }
            val code = try {
                conn.responseCode
            } catch (err: Exception) {
                clearActiveConn(conn)
                conn.disconnect()
                throw err
            }
            if (code in setOf(301, 302, 303, 307, 308)) {
                val loc = conn.getHeaderField("Location")?.trim().orEmpty()
                clearActiveConn(conn)
                conn.disconnect()
                if (loc.isEmpty()) throw IOException("Empty redirect location")
                currentUrl = runCatching { parsedUri.resolve(loc).toString() }
                    .getOrElse { throw IOException("Invalid redirect URL") }
                continue
            }
            if (code !in 200..299) {
                clearActiveConn(conn)
                conn.disconnect()
                throw IOException("HTTP $code")
            }
            return conn
        }
        throw IOException("Too many redirects")
    }

    private fun parseGitHubReleases(raw: String): List<ReleaseRecord> {
        val trimmed = raw.trimStart()
        val arr = if (trimmed.startsWith("{")) JSONArray().put(JSONObject(trimmed)) else JSONArray(trimmed)
        val out = ArrayList<ReleaseRecord>(arr.length())
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val assetsArr = obj.optJSONArray("assets")
            val assets = ArrayList<ReleaseAssetRecord>(assetsArr?.length() ?: 0)
            if (assetsArr != null) {
                for (j in 0 until assetsArr.length()) {
                    val a = assetsArr.optJSONObject(j) ?: continue
                    assets.add(
                        ReleaseAssetRecord(
                            name = a.optString("name", ""),
                            downloadUrl = a.optString("browser_download_url", ""),
                            sizeBytes = a.optLong("size", 0L),
                        ),
                    )
                }
            }
            out.add(
                ReleaseRecord(
                    tagName = obj.optString("tag_name", ""),
                    body = obj.optString("body", ""),
                    draft = obj.optBoolean("draft", false),
                    prerelease = obj.optBoolean("prerelease", false),
                    assets = assets,
                ),
            )
        }
        return out
    }

    private fun buildStateObjectLocked(): JSONObject {
        val obj = JSONObject()
            .put("status", status)
            .put("channel", channel)
            .put("currentVersion", currentVersion)
        candidate?.let { rel ->
            obj.put("latestVersion", ApkUpdateLogic.normalizeVersionTag(rel.tagName))
            val notes = JSONArray()
            for (h in rel.highlights) notes.put(h)
            obj.put("highlights", notes)
        }
        if (downloadedBytes > 0L) obj.put("downloadedBytes", downloadedBytes)
        if (totalBytes > 0L) obj.put("totalBytes", totalBytes)
        if (errorMessage.isNotEmpty()) obj.put("error", errorMessage)
        return obj
    }

    private fun emitState() {
        val stateObj = synchronized(lock) { buildStateObjectLocked() }
        val ev = JSONObject()
            .put("type", "update_state")
            .put("state", stateObj)
            .toString()
        onStateChanged(ev)
    }
}
