package ai.clowder.app

import android.content.Context
import android.content.SharedPreferences
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

internal data class UpdateStateSnapshot(
    val status: String,
    val channel: String,
    val currentVersion: String,
    val latestVersion: String? = null,
    val highlights: List<String> = emptyList(),
    val downloadedBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val error: String = "",
)

data class ReadyInstall(
    val file: File,
    val sha256: String,
    val tagName: String,
)

internal interface UpdateKvStore {
    fun getString(key: String): String?
    fun putString(key: String, value: String?)
    fun getLong(key: String): Long
    fun putLong(key: String, value: Long?)
}

private class SharedPrefsKvStore(private val prefs: SharedPreferences) : UpdateKvStore {
    override fun getString(key: String): String? = prefs.getString(key, null)
    override fun getLong(key: String): Long = prefs.getLong(key, 0L)
    override fun putString(key: String, value: String?) {
        prefs.edit().apply { if (value == null) remove(key) else putString(key, value) }.apply()
    }
    override fun putLong(key: String, value: Long?) {
        prefs.edit().apply { if (value == null) remove(key) else putLong(key, value) }.apply()
    }
}

class AppUpdater internal constructor(
    private val currentVersion: String,
    private val updatesDir: File,
    private val store: UpdateKvStore,
    private val transport: UpdateTransport,
    private val verifyArchive: (File) -> String?,
    private val onStateSnapshot: (UpdateStateSnapshot) -> Unit,
    private val onInstallReady: (ReadyInstall) -> Unit,
    private val clockMs: () -> Long = System::currentTimeMillis,
) {
    private companion object {
        const val PREFS_NAME = "clowder_updater"
        const val KEY_CHANNEL = "channel"
        const val KEY_UP_TO_DATE_AT_MS = "up_to_date_at_ms"
        const val KEY_PENDING_INSTALL = "pending_install"
        const val SILENT_THROTTLE_MS = 30L * 60L * 1000L
    }

    constructor(
        context: Context,
        currentVersion: String,
        onStateChanged: (String) -> Unit,
        onInstallReady: (ReadyInstall) -> Unit,
    ) : this(
        currentVersion = currentVersion,
        updatesDir = File(context.cacheDir, "updates"),
        store = SharedPrefsKvStore(context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)),
        transport = HttpUpdateTransport(currentVersion),
        verifyArchive = { ApkArchiveVerifier.verify(context, it) },
        onStateSnapshot = { onStateChanged(encodeUpdateEventJson(it)) },
        onInstallReady = onInstallReady,
    )

    private val executor = Executors.newSingleThreadExecutor()
    private val lock = Any()
    private val generation = AtomicLong(0L)

    private var channel: String = store.getString(KEY_CHANNEL)
        ?.takeIf { it.isNotBlank() }
        ?.let(ApkUpdateLogic::normalizeChannel)
        ?: ApkUpdateLogic.defaultChannelForVersion(currentVersion)
    private var status: String = "idle"
    private var checking: Boolean = false
    private var manualCheck: Boolean = false
    private var installing: Boolean = false
    private var candidate: SelectedAndroidRelease? = null
    private var verified: ReadyInstall? = null
    private var pendingInstall: PendingUpdateInstall? = null
    private var downloadedBytes: Long = 0L
    private var totalBytes: Long = 0L
    private var errorMessage: String = ""
    private var upToDateCheckedAtMs: Long = store.getLong(KEY_UP_TO_DATE_AT_MS)
    @Volatile private var closed = false

    init {
        val keepName = restorePendingInstall()
        synchronized(lock) {
            submitLocked {
                runCatching { ApkUpdateLogic.cleanupStaleFiles(updatesDir, currentVersion, keepName) }
            }
        }
    }

    private fun isValidPending(p: PendingUpdateInstall): Boolean {
        val age = clockMs() - p.savedAtMs
        return ApkUpdateLogic.isSafeApkFileName(p.fileName) &&
            ApkUpdateLogic.isValidSha256(p.sha256) &&
            ApkUpdateLogic.isNewerVersion(currentVersion, p.tagName) &&
            age in -60_000L..ApkUpdateLogic.PENDING_INSTALL_TTL_MS
    }

    private fun restorePendingInstall(): String? {
        val saved = PendingUpdateInstall.decode(store.getString(KEY_PENDING_INSTALL)) ?: return null
        if (!isValidPending(saved) || ApkUpdateLogic.resolvePendingApkFile(updatesDir, saved.fileName) == null) {
            store.putString(KEY_PENDING_INSTALL, null)
            return null
        }
        pendingInstall = saved
        status = if (saved.awaitingPermission) "awaiting_permission" else "ready"
        return saved.fileName
    }

    fun getStateJson(): String = encodeUpdateStateObject(getStateSnapshot()).toString()

    internal fun getStateSnapshot(): UpdateStateSnapshot = synchronized(lock) {
        val latestTag = candidate?.tagName ?: verified?.tagName ?: pendingInstall?.tagName
        UpdateStateSnapshot(
            status = status,
            channel = channel,
            currentVersion = currentVersion,
            latestVersion = latestTag?.let(ApkUpdateLogic::normalizeVersionTag),
            highlights = candidate?.highlights ?: emptyList(),
            downloadedBytes = downloadedBytes,
            totalBytes = totalBytes,
            error = errorMessage,
        )
    }

    fun setChannel(rawChannel: String?) {
        val next = ApkUpdateLogic.normalizeChannel(rawChannel)
        var shouldCancel = false
        synchronized(lock) {
            if (closed || installing || next == channel) return
            channel = next
            generation.incrementAndGet()
            shouldCancel = checking
            checking = false
            manualCheck = false
            candidate = null
            resetArtifactsLocked(clearTotal = true)
            status = "idle"
            upToDateCheckedAtMs = 0L
            store.putString(KEY_CHANNEL, next)
            store.putLong(KEY_UP_TO_DATE_AT_MS, null)
        }
        if (shouldCancel) transport.cancelActive()
        checkForUpdate(manual = true)
    }

    fun checkForUpdate(manual: Boolean) {
        var emitNow = false
        synchronized(lock) {
            if (closed || installing) return
            if (checking) {
                if (!manual || manualCheck) return
                manualCheck = true
                status = "checking"
                errorMessage = ""
                emitNow = true
            } else {
                val now = clockMs()
                if (!manual && upToDateCheckedAtMs > 0L && now - upToDateCheckedAtMs < SILENT_THROTTLE_MS) {
                    return
                }
                val myGen = generation.incrementAndGet()
                val activeChannel = channel
                checking = true
                manualCheck = manual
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
        val isCancelled = { closed || generation.get() != myGen }
        try {
            val releases = transport.fetchReleases(activeChannel, isCancelled)
            val selected = ApkUpdateLogic.selectAndroidRelease(releases, activeChannel)
            val now = clockMs()
            synchronized(lock) {
                if (closed || generation.get() != myGen) return
                val wasManual = manualCheck
                checking = false
                manualCheck = false
                errorMessage = ""
                if (selected != null && ApkUpdateLogic.isNewerVersion(currentVersion, selected.tagName)) {
                    applyDiscoveredReleaseLocked(selected)
                } else {
                    candidate = null
                    resetArtifactsLocked(clearTotal = true)
                    status = if (wasManual) "up_to_date" else "idle"
                    upToDateCheckedAtMs = now
                    store.putLong(KEY_UP_TO_DATE_AT_MS, now)
                }
            }
            emitState()
        } catch (err: Exception) {
            var shouldEmit = false
            synchronized(lock) {
                if (closed || generation.get() != myGen) return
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

    private fun applyDiscoveredReleaseLocked(selected: SelectedAndroidRelease) {
        val sameRelease = candidate == null || (
            candidate!!.tagName == selected.tagName &&
                candidate!!.apkUrl == selected.apkUrl &&
                candidate!!.sha256Url == selected.sha256Url
            )
        val readyFile = verified?.takeIf { sameRelease && it.tagName == selected.tagName && it.file.isFile }?.file
        val pending = pendingInstall?.takeIf { sameRelease && it.tagName == selected.tagName }
        val pendingFile = pending?.let { ApkUpdateLogic.resolvePendingApkFile(updatesDir, it.fileName) }
        val keptFile = readyFile ?: pendingFile

        candidate = selected
        upToDateCheckedAtMs = 0L
        store.putLong(KEY_UP_TO_DATE_AT_MS, null)

        if (keptFile != null) {
            if (readyFile == null) verified = null
            if (pendingFile == null) clearPendingLocked()
            downloadedBytes = keptFile.length()
            totalBytes = keptFile.length()
            status = if (pendingFile != null && pending.awaitingPermission) "awaiting_permission" else "ready"
        } else {
            resetArtifactsLocked(clearTotal = false)
            totalBytes = selected.apkSizeBytes
            status = "available"
        }
    }

    fun startUpdateInstall() {
        var cancelCheck = false
        synchronized(lock) {
            if (closed || installing) return
            val target = candidate
            val local = verified?.takeIf { it.file.isFile } ?: pendingInstall?.let { p ->
                ApkUpdateLogic.resolvePendingApkFile(updatesDir, p.fileName)
                    ?.let { ReadyInstall(it, p.sha256, p.tagName) }
            }
            if (target == null && local == null && pendingInstall == null) return

            val nextStatus = when {
                local != null -> if (pendingInstall?.awaitingPermission == true) "awaiting_permission" else "ready"
                target != null -> "downloading"
                else -> status
            }
            val (wasChecking, myGen) = beginInstallLocked(nextStatus)
            cancelCheck = wasChecking
            if (local == null && target != null) {
                downloadedBytes = 0L
                totalBytes = target.apkSizeBytes
                submitLocked { runDownload(target, myGen) }
            } else {
                submitLocked { runInstall(local, target, myGen) }
            }
        }
        if (cancelCheck) transport.cancelActive()
        emitState()
    }

    fun resumePendingInstall(canInstall: Boolean) {
        var cancelCheck = false
        var emitExpired = false
        synchronized(lock) {
            if (closed || installing) return
            val pending = pendingInstall ?: return
            if (!isValidPending(pending)) {
                clearPendingLocked()
                if (status == "awaiting_permission") {
                    status = "idle"
                    emitExpired = true
                }
                return@synchronized
            }
            if (pending.awaitingPermission && !canInstall) return
            val (wasChecking, myGen) = beginInstallLocked()
            cancelCheck = wasChecking
            val local = ApkUpdateLogic.resolvePendingApkFile(updatesDir, pending.fileName)
                ?.let { ReadyInstall(it, pending.sha256, pending.tagName) }
            submitLocked { runInstall(local, null, myGen) }
        }
        if (cancelCheck) transport.cancelActive()
        if (emitExpired) emitState()
    }

    private fun beginInstallLocked(nextStatus: String? = null): Pair<Boolean, Long> {
        val wasChecking = checking
        val myGen = generation.incrementAndGet()
        checking = false
        manualCheck = false
        installing = true
        errorMessage = ""
        if (nextStatus != null) status = nextStatus
        return wasChecking to myGen
    }

    private fun runInstall(local: ReadyInstall?, fallback: SelectedAndroidRelease?, myGen: Long) {
        val isCancelled = { closed || generation.get() != myGen }
        if (isCancelled()) return

        if (local != null && local.file.isFile && !Files.isSymbolicLink(local.file.toPath())) {
            val actualSha = runCatching { ApkUpdateLogic.computeSha256(local.file) }.getOrNull()
            if (isCancelled()) return
            if (actualSha == local.sha256) {
                verifyAndEmitReady(local.file, local.sha256, local.tagName, myGen)
                return
            }
            local.file.delete()
            if (fallback == null) {
                failInstallLocked(myGen, "Cached update package corrupted")
                return
            }
        } else if (fallback == null) {
            failInstallLocked(myGen, "Update package missing")
            return
        }

        synchronized(lock) {
            if (closed || generation.get() != myGen) return
            resetArtifactsLocked(clearTotal = false)
            status = "downloading"
            totalBytes = fallback.apkSizeBytes
        }
        emitState()
        runDownload(fallback, myGen)
    }

    private fun runDownload(target: SelectedAndroidRelease, myGen: Long) {
        val isCancelled = { closed || generation.get() != myGen }
        try {
            val expectedSha = ApkUpdateLogic.parseSha256Text(
                transport.fetchSha256Text(target.sha256Url, isCancelled),
                target.apkName,
            ) ?: throw IOException("Invalid release SHA-256 checksum")

            val cached = ApkUpdateLogic.resolvePendingApkFile(updatesDir, ApkUpdateLogic.safeApkFileName(target.tagName))
            val finalApk = if (cached != null && runCatching { ApkUpdateLogic.computeSha256(cached) }.getOrNull() == expectedSha) {
                cached
            } else {
                transport.downloadApk(
                    target = target,
                    updatesDir = updatesDir,
                    expectedSha256 = expectedSha,
                    isCancelled = isCancelled,
                    onTotalBytes = { total ->
                        synchronized(lock) {
                            if (!closed && generation.get() == myGen && total > 0L) totalBytes = total
                        }
                    },
                    onProgress = { dl, total ->
                        synchronized(lock) {
                            if (closed || generation.get() != myGen) return@downloadApk
                            downloadedBytes = dl
                            if (total > 0L) totalBytes = total
                            status = "downloading"
                        }
                        emitState()
                    },
                )
            }
            verifyAndEmitReady(finalApk, expectedSha, target.tagName, myGen)
        } catch (err: Exception) {
            failInstallLocked(myGen, err.message ?: "APK download failed")
        }
    }

    private fun verifyAndEmitReady(apkFile: File, expectedSha: String, tagName: String, myGen: Long) {
        val isCancelled = { closed || generation.get() != myGen }
        if (isCancelled()) return
        val verifyErr = verifyArchive(apkFile)
        if (isCancelled()) return
        if (verifyErr != null) {
            apkFile.delete()
            failInstallLocked(myGen, verifyErr)
            return
        }
        val install = ReadyInstall(apkFile, expectedSha, tagName)
        synchronized(lock) {
            if (closed || generation.get() != myGen) return
            installing = false
            verified = install
            clearPendingLocked()
            downloadedBytes = apkFile.length()
            totalBytes = apkFile.length()
            status = "ready"
            errorMessage = ""
        }
        emitState()
        if (!isCancelled()) onInstallReady(install)
    }

    private fun failInstallLocked(myGen: Long, message: String) {
        var shouldEmit = false
        synchronized(lock) {
            if (closed || generation.get() != myGen) return
            installing = false
            verified = null
            clearPendingLocked()
            status = "error"
            errorMessage = message.take(180)
            shouldEmit = true
        }
        if (shouldEmit) emitState()
    }

    fun savePendingInstall(install: ReadyInstall, awaitingPermission: Boolean) {
        synchronized(lock) {
            if (closed) return
            val pending = PendingUpdateInstall(
                fileName = install.file.name,
                sha256 = install.sha256,
                tagName = install.tagName,
                savedAtMs = clockMs(),
                awaitingPermission = awaitingPermission,
            )
            pendingInstall = pending
            store.putString(KEY_PENDING_INSTALL, pending.encode())
            if (awaitingPermission) {
                status = "awaiting_permission"
                errorMessage = ""
            }
        }
        if (awaitingPermission) emitState()
    }

    fun markInstallLaunched() {
        var changed = false
        synchronized(lock) {
            if (closed) return
            clearPendingLocked()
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
            verified = null
            clearPendingLocked()
            status = "error"
            errorMessage = message.take(180)
        }
        emitState()
    }

    fun shutdown() {
        synchronized(lock) {
            closed = true
            generation.incrementAndGet()
            executor.shutdownNow()
        }
        transport.cancelActive()
    }

    private fun resetArtifactsLocked(clearTotal: Boolean) {
        verified = null
        clearPendingLocked()
        downloadedBytes = 0L
        if (clearTotal) totalBytes = 0L
        errorMessage = ""
    }

    private fun clearPendingLocked() {
        if (pendingInstall != null) {
            pendingInstall = null
            store.putString(KEY_PENDING_INSTALL, null)
        }
    }

    private fun submitLocked(task: () -> Unit) {
        if (!closed && !executor.isShutdown) executor.execute(task)
    }

    private fun emitState() = onStateSnapshot(getStateSnapshot())
}
