package ai.clowder.app

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.URI
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Locale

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

internal data class ApkIdentity(
    val packageName: String,
    val versionCode: Long,
    val activeSigners: Set<String>,
)

internal data class PendingUpdateInstall(
    val fileName: String,
    val sha256: String,
    val tagName: String,
    val savedAtMs: Long,
    val awaitingPermission: Boolean,
) {
    fun encode(): String = listOf(fileName, sha256, tagName, savedAtMs, if (awaitingPermission) 1 else 0).joinToString("\n")

    companion object {
        fun decode(raw: String?): PendingUpdateInstall? {
            val parts = raw?.takeIf { it.isNotBlank() }?.split('\n')?.takeIf { it.size == 5 } ?: return null
            val savedAt = parts[3].toLongOrNull() ?: return null
            return PendingUpdateInstall(parts[0], parts[1], parts[2], savedAt, parts[4] == "1")
        }
    }
}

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
    const val PENDING_INSTALL_TTL_MS = 30L * 60L * 1000L

    private val describeSuffix = Regex("(-[0-9]+-g[0-9a-f]+(-dirty)?|-dirty)$")
    private val sha256HexRegex = Regex("^[0-9a-f]{64}$")
    private val safeFileChars = Regex("[^A-Za-z0-9._-]")
    private val safeApkFileRegex = Regex("^clowder_[A-Za-z0-9._-]+\\.apk$")
    private val encodedPathEscapeRegex = Regex("%2[ef]|%5c", RegexOption.IGNORE_CASE)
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
        if (host !in trustedExactHosts) return false
        val rawPath = uri.rawPath ?: return false
        if (!rawPath.startsWith("/") || rawPath.length <= 1) return false
        if ('\\' in rawPath || encodedPathEscapeRegex.containsMatchIn(rawPath)) return false
        val segments = rawPath.split('/')
        if (segments.any { it == "." || it == ".." }) return false
        val lowerPath = rawPath.lowercase(Locale.ROOT)
        return when (host) {
            "api.github.com" ->
                lowerPath == "/repos/$DEFAULT_REPO/releases" ||
                    lowerPath.startsWith("/repos/$DEFAULT_REPO/releases/")
            "github.com" -> {
                val prefix = "/$DEFAULT_REPO/releases/download/"
                lowerPath.startsWith(prefix) && lowerPath.length > prefix.length
            }
            else -> true
        }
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

    fun isValidSha256(raw: String?): Boolean =
        raw != null && sha256HexRegex.matches(raw.trim().lowercase(Locale.ROOT))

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

    fun isSafeApkFileName(name: String?): Boolean =
        name != null && safeApkFileRegex.matches(name) && !name.contains("..")

    fun resolvePendingApkFile(updatesDir: File, fileName: String?): File? {
        if (!isSafeApkFileName(fileName)) return null
        val file = File(updatesDir, fileName!!)
        if (!file.isFile || Files.isSymbolicLink(file.toPath())) return null
        return file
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

    fun sha256Digests(rawSignatures: List<ByteArray?>?): Set<String> {
        if (rawSignatures.isNullOrEmpty()) return emptySet()
        val digest = MessageDigest.getInstance("SHA-256")
        val out = LinkedHashSet<String>(rawSignatures.size)
        for (raw in rawSignatures) {
            if (raw == null || raw.isEmpty()) return emptySet()
            digest.reset()
            out.add(digest.digest(raw).joinToString("") { "%02x".format(it) })
        }
        return out
    }

    fun verifyApkIdentity(
        archive: ApkIdentity?,
        installed: ApkIdentity?,
        expectedPackageName: String,
    ): String? {
        if (archive == null) return "Invalid APK package"
        if (archive.packageName != expectedPackageName) return "APK package ID mismatch"
        if (installed == null) return "Unable to verify installed app signature"
        if (installed.packageName != expectedPackageName) return "Installed package ID mismatch"
        if (archive.versionCode <= 0L || installed.versionCode <= 0L) return "Invalid APK version code"
        if (archive.versionCode < installed.versionCode) return "APK version downgrade blocked"
        if (archive.activeSigners.isEmpty() || installed.activeSigners.isEmpty()) {
            return "Unable to verify APK signing certificate"
        }
        if (archive.activeSigners != installed.activeSigners) {
            return "APK signing certificate does not match installed app"
        }
        return null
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

    fun cleanupStaleFiles(updatesDir: File, currentVersion: String, keepFileName: String? = null) {
        val files = updatesDir.listFiles() ?: return
        val stalePartCutoff = System.currentTimeMillis() - 60_000L
        for (file in files) {
            if (!file.isFile) continue
            if (file.name.endsWith(".part")) {
                if (file.lastModified() < stalePartCutoff) file.delete()
                continue
            }
            if (keepFileName != null && file.name == keepFileName) continue
            if (file.name.startsWith("clowder_") && file.name.endsWith(".apk")) {
                val cachedVer = file.name.removePrefix("clowder_").removeSuffix(".apk")
                if (parseSemver(cachedVer) == null || !isNewerVersion(currentVersion, cachedVer)) {
                    file.delete()
                }
            }
        }
    }
}

internal object ApkArchiveVerifier {
    fun verify(context: Context, apkFile: File): String? {
        if (!apkFile.isFile || Files.isSymbolicLink(apkFile.toPath())) {
            return "Update package missing"
        }
        val pm = context.packageManager
        val pkg = context.packageName
        val archive = queryPackageInfo(
            onApi33 = { pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.PackageInfoFlags.of(it.toLong())) },
            onLegacy = { pm.getPackageArchiveInfo(apkFile.absolutePath, it) },
        )?.toApkIdentity()
        val installed = queryPackageInfo(
            onApi33 = { pm.getPackageInfo(pkg, PackageManager.PackageInfoFlags.of(it.toLong())) },
            onLegacy = { pm.getPackageInfo(pkg, it) },
        )?.toApkIdentity()
        return ApkUpdateLogic.verifyApkIdentity(archive, installed, pkg)
    }

    @Suppress("DEPRECATION")
    private inline fun queryPackageInfo(
        onApi33: (Int) -> PackageInfo?,
        onLegacy: (Int) -> PackageInfo?,
    ): PackageInfo? = runCatching {
        when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> onApi33(PackageManager.GET_SIGNING_CERTIFICATES)
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.P -> onLegacy(PackageManager.GET_SIGNING_CERTIFICATES)
            else -> onLegacy(PackageManager.GET_SIGNATURES)
        }
    }.getOrNull()

    @Suppress("DEPRECATION")
    private fun PackageInfo.toApkIdentity(): ApkIdentity {
        // Use apkContentsSigners exclusively on API 28+ so rotated retired keys in
        // signingCertificateHistory are never accepted as valid active signers.
        val rawSigs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) signingInfo?.apkContentsSigners else signatures
        return ApkIdentity(
            packageName = packageName.orEmpty(),
            versionCode = PackageInfoCompat.getLongVersionCode(this),
            activeSigners = ApkUpdateLogic.sha256Digests(rawSigs?.map { it?.toByteArray() }),
        )
    }
}
