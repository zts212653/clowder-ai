package ai.clowder.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class AppUpdaterTest {
    @get:Rule val temp = TemporaryFolder()

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun releaseRecord(tag: String, body: String = "", prerelease: Boolean = tag.contains("-")): ReleaseRecord {
        val apk = "Clowder-AI_${tag}_android.apk"
        val base = "https://github.com/zts212653/clowder-ai/releases/download/$tag"
        return ReleaseRecord(
            tagName = tag,
            body = body,
            draft = false,
            prerelease = prerelease,
            assets = listOf(
                ReleaseAssetRecord(apk, "$base/$apk", 1024L),
                ReleaseAssetRecord("$apk.sha256", "$base/$apk.sha256", 96L),
            ),
        )
    }

    private class MemoryKvStore : UpdateKvStore {
        private val strings = HashMap<String, String>()
        private val longs = HashMap<String, Long>()
        @Synchronized override fun getString(key: String) = strings[key]
        @Synchronized override fun putString(key: String, value: String?) {
            if (value == null) strings.remove(key) else strings[key] = value
        }
        @Synchronized override fun getLong(key: String) = longs[key] ?: 0L
        @Synchronized override fun putLong(key: String, value: Long?) {
            if (value == null) longs.remove(key) else longs[key] = value
        }
    }

    private class FakeTransport(
        var onFetchReleases: (String, () -> Boolean) -> List<ReleaseRecord> = { _, _ -> emptyList() },
        var onFetchSha256: (String, () -> Boolean) -> String = { _, _ -> "" },
        var onDownloadBytes: (SelectedAndroidRelease) -> ByteArray = { "apk-payload".toByteArray() },
    ) : UpdateTransport {
        val cancelCalls = AtomicInteger(0)
        val downloadCalls = AtomicInteger(0)

        override fun fetchReleases(channel: String, isCancelled: () -> Boolean) = onFetchReleases(channel, isCancelled)
        override fun fetchSha256Text(url: String, isCancelled: () -> Boolean) = onFetchSha256(url, isCancelled)
        override fun downloadApk(
            target: SelectedAndroidRelease,
            updatesDir: File,
            expectedSha256: String,
            isCancelled: () -> Boolean,
            onTotalBytes: (Long) -> Unit,
            onProgress: (Long, Long) -> Unit,
        ): File {
            downloadCalls.incrementAndGet()
            val bytes = onDownloadBytes(target)
            onTotalBytes(bytes.size.toLong())
            return ApkUpdateLogic.streamAndVerifyApk(
                input = ByteArrayInputStream(bytes),
                updatesDir = updatesDir,
                tagName = target.tagName,
                expectedSha256 = expectedSha256,
                totalBytes = bytes.size.toLong(),
                isCancelled = isCancelled,
                onProgress = onProgress,
            )
        }
        override fun cancelActive() { cancelCalls.incrementAndGet() }
    }

    private fun waitFor(timeoutMs: Long = 3_000L, predicate: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (System.nanoTime() < deadline) {
            if (predicate()) return
            Thread.sleep(10)
        }
        assertTrue("Timed out waiting for condition", predicate())
    }

    @Test
    fun semverComparisonMatchesReleaseSemantics() {
        assertTrue(ApkUpdateLogic.isNewerVersion("2.1.3-beta.8", "v2.1.3-beta.9"))
        assertTrue(ApkUpdateLogic.isNewerVersion("2.1.3-beta.2", "v2.1.3-beta.10"))
        assertTrue(ApkUpdateLogic.isNewerVersion("2.1.3-beta.9", "v2.1.3"))
        assertFalse(ApkUpdateLogic.isNewerVersion("2.1.3", "v2.1.3-beta.9"))
        assertFalse(ApkUpdateLogic.isNewerVersion("2.1.3-beta.8", "v2.1.3-beta.8"))
        assertFalse(ApkUpdateLogic.isNewerVersion("2.1.3-beta.8-5-gabcdef", "v2.1.3-beta.8"))
        assertTrue(ApkUpdateLogic.isNewerVersion("2.1.3-beta.8-5-gabcdef", "v2.1.3-beta.9"))
        assertTrue(ApkUpdateLogic.isNewerVersion("dev", "v2.1.3"))
        assertEquals("beta", ApkUpdateLogic.defaultChannelForVersion("2.1.3-beta.8"))
        assertEquals("stable", ApkUpdateLogic.defaultChannelForVersion("2.1.3"))
        assertEquals(ApkUpdateLogic.LATEST_RELEASE_API_URL, ApkUpdateLogic.releasesApiUrlForChannel("stable"))
        assertEquals(ApkUpdateLogic.RELEASES_LIST_API_URL, ApkUpdateLogic.releasesApiUrlForChannel("beta"))
    }

    @Test
    fun trustedUrlWhitelistPinsRepoPathsAndBlocksTraversalOrSpoofedHosts() {
        val allowed = listOf(
            "https://api.github.com/repos/zts212653/clowder-ai/releases",
            "https://api.github.com/repos/zts212653/clowder-ai/releases/latest",
            "https://api.github.com/repos/zts212653/clowder-ai/releases?per_page=30",
            "https://github.com/zts212653/clowder-ai/releases/download/v2.1.3/app.apk",
            "https://objects.githubusercontent.com/github-production-release-asset-2e65be/123?response-content-disposition=attachment%3Bfilename%3Dapp%2Eapk",
            "https://release-assets.githubusercontent.com/file.apk",
            "https://github-releases.githubusercontent.com/file.apk",
        )
        for (u in allowed) assertTrue("expected trusted: $u", ApkUpdateLogic.isTrustedDownloadUrl(u))

        val blocked = listOf(
            "",
            "http://github.com/zts212653/clowder-ai/releases/download/v1/a.apk",
            "https://github.com:8443/zts212653/clowder-ai/releases/download/v1/a.apk",
            "https://github.com@evil.example/a.apk",
            "https://github.com/attacker/evil/releases/download/v9/evil.apk",
            "https://github.com/zts212653/clowder-ai/raw/main/evil.apk",
            "https://github.com/zts212653/clowder-ai/releases/download/",
            "https://github.com/zts212653/clowder-ai/releases/download/v1/../../../attacker/evil/releases/download/v9/a.apk",
            "https://github.com/zts212653/clowder-ai/releases/download/v1/%2e%2e/evil.apk",
            "https://github.com/zts212653/clowder-ai/releases/download/v1/a%2fb.apk",
            "https://api.github.com/repos/attacker/evil/releases",
            "https://api.github.com/repos/zts212653/clowder-ai/releases-evil",
            "https://objects.githubusercontent.com/",
            "https://raw.githubusercontent.com/user/repo/main/evil.apk",
            "https://evil-github.com/a.apk",
            "https://github.com.evil.example/a.apk",
            "file:///etc/passwd",
        )
        for (u in blocked) assertFalse("expected blocked: $u", ApkUpdateLogic.isTrustedDownloadUrl(u))
    }

    @Test
    fun verifyApkIdentityFailsClosedAndBlocksDowngradesExtraSignersAndRetiredKeys() {
        val pkg = "ai.clowder.app"
        val k1 = ApkUpdateLogic.sha256Digests(listOf("cert-active-1".toByteArray()))
        val kOld = ApkUpdateLogic.sha256Digests(listOf("cert-retired-0".toByteArray()))
        val kEvil = ApkUpdateLogic.sha256Digests(listOf("cert-evil".toByteArray()))
        val installed = ApkIdentity(pkg, 2_010_309L, k1)

        // Exact signer match with newer or equal versionCode passes.
        assertNull(ApkUpdateLogic.verifyApkIdentity(ApkIdentity(pkg, 2_010_310L, k1), installed, pkg))
        assertNull(ApkUpdateLogic.verifyApkIdentity(ApkIdentity(pkg, 2_010_309L, k1), installed, pkg))

        val rejections = listOf(
            "missing archive" to Pair(null, installed),
            "fail-closed on missing installed info" to Pair(ApkIdentity(pkg, 2_010_310L, k1), null),
            "package ID mismatch" to Pair(ApkIdentity("ai.clowder.evil", 2_010_310L, k1), installed),
            "version downgrade" to Pair(ApkIdentity(pkg, 2_010_308L, k1), installed),
            "non-positive versionCode" to Pair(ApkIdentity(pkg, 0L, k1), installed),
            "empty archive signers" to Pair(ApkIdentity(pkg, 2_010_310L, emptySet()), installed),
            "empty installed signers" to Pair(ApkIdentity(pkg, 2_010_310L, k1), ApkIdentity(pkg, 2_010_309L, emptySet())),
            "retired rotation key" to Pair(ApkIdentity(pkg, 2_010_310L, kOld), installed),
            "multi-signer extra cert" to Pair(ApkIdentity(pkg, 2_010_310L, k1 + kEvil), installed),
            "missing co-signer subset" to Pair(ApkIdentity(pkg, 2_010_310L, k1), ApkIdentity(pkg, 2_010_309L, k1 + kOld)),
        )
        for ((label, pair) in rejections) {
            assertNotNull("expected rejection for $label", ApkUpdateLogic.verifyApkIdentity(pair.first, pair.second, pkg))
        }

        // Digest helper fails closed on null or empty cert entries.
        assertTrue(ApkUpdateLogic.sha256Digests(null).isEmpty())
        assertTrue(ApkUpdateLogic.sha256Digests(emptyList()).isEmpty())
        assertTrue(ApkUpdateLogic.sha256Digests(listOf("ok".toByteArray(), ByteArray(0))).isEmpty())
        assertTrue(ApkUpdateLogic.sha256Digests(listOf("ok".toByteArray(), null)).isEmpty())
    }

    @Test
    fun releaseSelectionRespectsChannelSemverAndRequiresSha256() {
        fun apkAssets(tag: String, includeSha: Boolean = true, host: String = "https://github.com") = buildList {
            val apk = "Clowder-AI_${tag}_android.apk"
            add(ReleaseAssetRecord(apk, "$host/zts212653/clowder-ai/releases/download/$tag/$apk", 10_500_000L))
            if (includeSha) {
                add(ReleaseAssetRecord("$apk.sha256", "$host/zts212653/clowder-ai/releases/download/$tag/$apk.sha256", 92L))
            }
        }

        val releases = listOf(
            ReleaseRecord("v2.1.4-beta.1", "", draft = true, prerelease = true, assets = apkAssets("v2.1.4-beta.1")),
            ReleaseRecord("v2.1.3-beta.10", "", draft = false, prerelease = true, assets = apkAssets("v2.1.3-beta.10", includeSha = false)),
            ReleaseRecord("v2.1.3-beta.9", "### 新功能\n- 手机端自动更新\n- 修复三点按钮", draft = false, prerelease = true, assets = apkAssets("v2.1.3-beta.9")),
            ReleaseRecord("v2.1.2", "", draft = false, prerelease = false, assets = apkAssets("v2.1.2")),
            ReleaseRecord("v2.1.3", "", draft = false, prerelease = false, assets = apkAssets("v2.1.3", host = "https://evil.example")),
        )

        val stablePick = ApkUpdateLogic.selectAndroidRelease(releases, "stable")
        assertNotNull(stablePick)
        assertEquals("v2.1.2", stablePick!!.tagName)

        val betaPick = ApkUpdateLogic.selectAndroidRelease(releases, "beta")
        assertNotNull(betaPick)
        assertEquals("v2.1.3-beta.9", betaPick!!.tagName)
        assertEquals(listOf("手机端自动更新", "修复三点按钮"), betaPick.highlights)
    }

    @Test
    fun sha256ParserValidatesDigestAndFilename() {
        val hex = "a".repeat(64)
        assertEquals(hex, ApkUpdateLogic.parseSha256Text("$hex  Clowder-AI_v2.1.3_android.apk\n", "Clowder-AI_v2.1.3_android.apk"))
        assertEquals(hex, ApkUpdateLogic.parseSha256Text("$hex *dist/Clowder-AI_v2.1.3_android.apk", "Clowder-AI_v2.1.3_android.apk"))
        assertEquals(hex, ApkUpdateLogic.parseSha256Text("  ${hex.uppercase()}  ", "Clowder-AI_v2.1.3_android.apk"))
        assertNull(ApkUpdateLogic.parseSha256Text("$hex  other.apk", "Clowder-AI_v2.1.3_android.apk"))
        assertNull(ApkUpdateLogic.parseSha256Text("not-a-hash  Clowder-AI_v2.1.3_android.apk", "Clowder-AI_v2.1.3_android.apk"))
    }

    @Test
    fun streamAndVerifyApkCommitsOnlyVerifiedFilesSupportsUnknownSizeAndCancellation() {
        val dir = File(temp.root, "updates").apply { mkdirs() }
        val stale = File(dir, "clowder_2.1.2.apk").apply { writeText("old") }
        val payload = "verified-apk-bytes".toByteArray()
        val digest = sha256Hex(payload)

        val progress = mutableListOf<Long>()
        val committed = ApkUpdateLogic.streamAndVerifyApk(
            input = ByteArrayInputStream(payload),
            updatesDir = dir,
            tagName = "v2.1.3-beta.9",
            expectedSha256 = digest,
            totalBytes = 0L,
            onProgress = { dl, _ -> progress.add(dl) },
        )
        assertEquals("clowder_2.1.3-beta.9.apk", committed.name)
        assertTrue(committed.isFile)
        assertFalse(stale.exists())
        assertEquals(digest, ApkUpdateLogic.computeSha256(committed))
        assertTrue(progress.isNotEmpty())

        assertThrows(IOException::class.java) {
            ApkUpdateLogic.streamAndVerifyApk(
                input = ByteArrayInputStream(payload), updatesDir = dir, tagName = "v2.1.3-beta.10",
                expectedSha256 = "0".repeat(64), totalBytes = payload.size.toLong(),
            )
        }
        assertFalse(File(dir, "clowder_2.1.3-beta.10.apk").exists())
        assertTrue(dir.listFiles()!!.none { it.name.endsWith(".part") })

        assertThrows(IOException::class.java) {
            ApkUpdateLogic.streamAndVerifyApk(
                input = ByteArrayInputStream(payload), updatesDir = dir, tagName = "v2.1.3-beta.11",
                expectedSha256 = digest, totalBytes = payload.size.toLong(), isCancelled = { true },
            )
        }
        assertTrue(dir.listFiles()!!.none { it.name.endsWith(".part") })

        assertThrows(IOException::class.java) {
            ApkUpdateLogic.streamAndVerifyApk(
                input = ByteArrayInputStream(ByteArray(64)), updatesDir = dir, tagName = "v2.1.3-beta.12",
                expectedSha256 = digest, totalBytes = 64L, maxBytes = 32L,
            )
        }

        val oldPart = File(dir, "clowder_dl_stale.part").apply {
            writeText("x")
            setLastModified(System.currentTimeMillis() - 120_000L)
        }
        val corruptApk = File(dir, "clowder_not_a_semver.apk").apply { writeText("y") }
        val newerApk = File(dir, "clowder_2.1.3-beta.10.apk").apply { writeText("z") }
        ApkUpdateLogic.cleanupStaleFiles(dir, "2.1.3-beta.9")
        assertFalse(committed.exists())
        assertFalse(oldPart.exists())
        assertFalse(corruptApk.exists())
        assertTrue(newerApk.exists())
    }

    @Test
    fun extractReleaseHighlightsSkipsTablesAndStripsMarkdown() {
        val body = """
            ### 客户端下载
            | 平台 | 安装包 |
            | --- | --- |
            | **Android** | [APK](https://github.com/x) |
            > Linux 说明
            ### 新功能
            - **安卓应用内自更新**：支持 [GitHub Release](https://github.com/x) 校验 `SHA-256`
            - 第二条更新说明
        """.trimIndent()
        assertEquals(
            listOf("安卓应用内自更新：支持 GitHub Release 校验 SHA-256", "第二条更新说明"),
            ApkUpdateLogic.extractReleaseHighlights(body),
        )
    }

    @Test
    fun startUpdateInstallCancelsSilentCheckRunsOffCallerThreadAndPreservesCacheOnRecheck() {
        val dir = File(temp.root, "upd-race").apply { mkdirs() }
        val store = MemoryKvStore()
        val payload = "signed-apk-v10".toByteArray()
        val sha = sha256Hex(payload)
        val rel10 = releaseRecord("v2.1.3-beta.10", "- fix race")
        val rel11 = releaseRecord("v2.1.3-beta.11", "- newer")

        val silentEntered = CountDownLatch(1)
        val releaseSilent = CountDownLatch(1)
        val checkNum = AtomicInteger(0)
        val verifyThread = AtomicReference<Thread>()
        val readyDeliveries = CopyOnWriteArrayList<ReadyInstall>()
        val states = CopyOnWriteArrayList<UpdateStateSnapshot>()
        val transport = FakeTransport(
            onFetchReleases = { _, _ ->
                when (checkNum.incrementAndGet()) {
                    1 -> listOf(rel10)
                    2 -> {
                        silentEntered.countDown()
                        releaseSilent.await(3, TimeUnit.SECONDS)
                        emptyList() // stale silent check returns empty; must NOT clobber download
                    }
                    3 -> listOf(rel10) // same tag re-check must preserve verified cache
                    else -> listOf(rel11) // newer tag invalidates cache
                }
            },
            onFetchSha256 = { _, _ -> "$sha  Clowder-AI_v2.1.3-beta.10_android.apk" },
            onDownloadBytes = { payload },
        )

        val updater = AppUpdater(
            currentVersion = "2.1.3-beta.9",
            updatesDir = dir,
            store = store,
            transport = transport,
            verifyArchive = { verifyThread.set(Thread.currentThread()); null },
            onStateSnapshot = { states.add(it) },
            onInstallReady = { readyDeliveries.add(it) },
        )
        try {
            // 1. Discover v2.1.3-beta.10.
            updater.checkForUpdate(manual = true)
            waitFor { updater.getStateSnapshot().status == "available" }

            // 2. Start silent check, block it mid-flight, then tap Install.
            updater.checkForUpdate(manual = false)
            assertTrue(silentEntered.await(2, TimeUnit.SECONDS))
            val callerThread = Thread.currentThread()
            updater.startUpdateInstall()
            assertEquals("downloading", updater.getStateSnapshot().status)
            assertEquals(1, transport.cancelCalls.get())

            // Release stale silent check: it must NOT overwrite status or wedge downloading.
            releaseSilent.countDown()
            waitFor { readyDeliveries.size == 1 }
            assertEquals("ready", updater.getStateSnapshot().status)
            assertEquals("2.1.3-beta.10", updater.getStateSnapshot().latestVersion)
            assertNotEquals(callerThread, verifyThread.get())
            assertEquals(1, transport.downloadCalls.get())

            // 3. Re-checking the same release keeps verified cache & ready status.
            val statesBeforeRecheck = states.size
            updater.checkForUpdate(manual = false)
            waitFor { checkNum.get() == 3 && states.size > statesBeforeRecheck }
            assertEquals("ready", states.last().status)
            assertEquals("ready", updater.getStateSnapshot().status)

            // 4. Cache-hit startUpdateInstall verifies off caller thread without re-downloading.
            verifyThread.set(null)
            updater.startUpdateInstall()
            waitFor { readyDeliveries.size == 2 }
            assertNotEquals(callerThread, verifyThread.get())
            assertEquals(1, transport.downloadCalls.get())

            // 5. Corrupted local cache triggers automatic re-download when candidate is present.
            readyDeliveries.last().file.writeText("corrupted")
            updater.startUpdateInstall()
            waitFor { readyDeliveries.size == 3 }
            assertEquals(2, transport.downloadCalls.get())

            // 6. Newer release invalidates old cache and transitions to available.
            updater.checkForUpdate(manual = true)
            waitFor { updater.getStateSnapshot().latestVersion == "2.1.3-beta.11" }
            assertEquals("available", updater.getStateSnapshot().status)
        } finally {
            updater.shutdown()
        }
    }

    @Test
    fun failedArchiveVerificationDeletesApkAndBlocksInstallReady() {
        val dir = File(temp.root, "upd-bad-sig").apply { mkdirs() }
        val payload = "tampered-signer-apk".toByteArray()
        val sha = sha256Hex(payload)
        val ready = CopyOnWriteArrayList<ReadyInstall>()
        val transport = FakeTransport(
            onFetchReleases = { _, _ -> listOf(releaseRecord("v2.1.3-beta.10")) },
            onFetchSha256 = { _, _ -> "$sha  Clowder-AI_v2.1.3-beta.10_android.apk" },
            onDownloadBytes = { payload },
        )
        val updater = AppUpdater(
            currentVersion = "2.1.3-beta.9",
            updatesDir = dir,
            store = MemoryKvStore(),
            transport = transport,
            verifyArchive = { "APK version downgrade blocked" },
            onStateSnapshot = {},
            onInstallReady = { ready.add(it) },
        )
        try {
            updater.checkForUpdate(manual = true)
            waitFor { updater.getStateSnapshot().status == "available" }
            updater.startUpdateInstall()
            waitFor { updater.getStateSnapshot().status == "error" }
            assertEquals("APK version downgrade blocked", updater.getStateSnapshot().error)
            assertTrue(ready.isEmpty())
            assertFalse(File(dir, "clowder_2.1.3-beta.10.apk").exists())
        } finally {
            updater.shutdown()
        }
    }

    @Test
    fun pendingInstallSurvivesProcessRecreationResumesOnceAndClearsAfterUpgradeOrTamper() {
        val dir = File(temp.root, "upd-resume").apply { mkdirs() }
        val store = MemoryKvStore()
        var nowMs = 1_000_000L
        val payload = "verified-apk-v10".toByteArray()
        val sha = sha256Hex(payload)
        val apk = File(dir, "clowder_2.1.3-beta.10.apk").apply { writeBytes(payload) }

        // Process 1 saves awaiting_permission before OS kills process on permission toggle.
        val proc1 = AppUpdater(
            currentVersion = "2.1.3-beta.9", updatesDir = dir, store = store,
            transport = FakeTransport(), verifyArchive = { null },
            onStateSnapshot = {}, onInstallReady = {}, clockMs = { nowMs },
        )
        proc1.savePendingInstall(ReadyInstall(apk, sha, "v2.1.3-beta.10"), awaitingPermission = true)
        assertEquals("awaiting_permission", proc1.getStateSnapshot().status)
        proc1.shutdown()

        // Process 2 recreates with same prefs & cache dir.
        val resumed = CopyOnWriteArrayList<ReadyInstall>()
        val verifyThread = AtomicReference<Thread>()
        val proc2 = AppUpdater(
            currentVersion = "2.1.3-beta.9", updatesDir = dir, store = store,
            transport = FakeTransport(),
            verifyArchive = { verifyThread.set(Thread.currentThread()); null },
            onStateSnapshot = {},
            onInstallReady = { resumed.add(it) },
            clockMs = { nowMs },
        )
        try {
            assertEquals("awaiting_permission", proc2.getStateSnapshot().status)
            assertEquals("2.1.3-beta.10", proc2.getStateSnapshot().latestVersion)

            // Returning from Settings without granting permission must NOT auto-resume/loop.
            proc2.resumePendingInstall(canInstall = false)
            Thread.sleep(50)
            assertTrue(resumed.isEmpty())

            // Returning with permission granted verifies off caller thread, resumes once, and retains ready state.
            val caller = Thread.currentThread()
            proc2.resumePendingInstall(canInstall = true)
            waitFor { resumed.size == 1 }
            assertNotEquals(caller, verifyThread.get())
            assertEquals(apk, resumed[0].file)
            assertEquals("ready", proc2.getStateSnapshot().status)
            assertEquals("2.1.3-beta.10", proc2.getStateSnapshot().latestVersion)

            // Second onResume after user cancels system installer must NOT re-trigger.
            proc2.resumePendingInstall(canInstall = true)
            Thread.sleep(50)
            assertEquals(1, resumed.size)

            // Tampered pending APK on disk is rejected and deleted on resume.
            proc2.savePendingInstall(ReadyInstall(apk, sha, "v2.1.3-beta.10"), awaitingPermission = true)
            apk.writeText("tampered-bytes")
            proc2.resumePendingInstall(canInstall = true)
            waitFor { proc2.getStateSnapshot().status == "error" }
            assertFalse(apk.exists())
        } finally {
            proc2.shutdown()
        }

        // After upgrading to v2.1.3-beta.10, stale pending record is silently discarded.
        apk.writeBytes(payload)
        store.putString(
            "pending_install",
            PendingUpdateInstall(apk.name, sha, "v2.1.3-beta.10", nowMs, awaitingPermission = true).encode(),
        )
        val upgraded = AppUpdater(
            currentVersion = "2.1.3-beta.10", updatesDir = dir, store = store,
            transport = FakeTransport(), verifyArchive = { null },
            onStateSnapshot = {}, onInstallReady = {}, clockMs = { nowMs },
        )
        try {
            assertEquals("idle", upgraded.getStateSnapshot().status)
            assertNull(store.getString("pending_install"))
        } finally {
            upgraded.shutdown()
        }

        // Expired pending record (> TTL) is also silently discarded on boot.
        store.putString(
            "pending_install",
            PendingUpdateInstall(apk.name, sha, "v2.1.3-beta.10", nowMs, awaitingPermission = true).encode(),
        )
        val expired = AppUpdater(
            currentVersion = "2.1.3-beta.9", updatesDir = dir, store = store,
            transport = FakeTransport(), verifyArchive = { null },
            onStateSnapshot = {}, onInstallReady = {},
            clockMs = { nowMs + ApkUpdateLogic.PENDING_INSTALL_TTL_MS + 1_000L },
        )
        try {
            assertEquals("idle", expired.getStateSnapshot().status)
            assertNull(store.getString("pending_install"))
        } finally {
            expired.shutdown()
        }
    }

    @Test
    fun httpTransportCancelActiveOnlyDisconnectsCancelledRequests() {
        val shaUrl = "https://github.com/zts212653/clowder-ai/releases/download/v2.1.3/app.apk.sha256"

        fun runCase(cancelBeforeCall: Boolean): Pair<Boolean, Result<String>> {
            val entered = CountDownLatch(1)
            val proceed = CountDownLatch(1)
            val disconnected = AtomicBoolean(false)
            val cancelled = AtomicBoolean(false)
            val transport = HttpUpdateTransport("2.1.3") { uri ->
                object : HttpURLConnection(uri.toURL()) {
                    override fun connect() {}
                    override fun usingProxy() = false
                    override fun getResponseCode(): Int {
                        entered.countDown()
                        proceed.await(3, TimeUnit.SECONDS)
                        return 200
                    }
                    override fun getInputStream(): InputStream = ByteArrayInputStream("ok".toByteArray())
                    override fun disconnect() {
                        if (proceed.count > 0) disconnected.set(true)
                    }
                }
            }
            val outcome = AtomicReference<Result<String>>()
            val worker = Thread { outcome.set(runCatching { transport.fetchSha256Text(shaUrl) { cancelled.get() } }) }
            worker.start()
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            if (cancelBeforeCall) cancelled.set(true)
            transport.cancelActive()
            val wasDisconnected = disconnected.get()
            proceed.countDown()
            worker.join(3_000)
            assertFalse(worker.isAlive)
            return wasDisconnected to outcome.get()
        }

        // Delayed cancelActive() must not kill a live newer request whose predicate is still false.
        val (liveDisc, liveRes) = runCase(cancelBeforeCall = false)
        assertFalse(liveDisc)
        assertEquals("ok", liveRes.getOrThrow())

        // Once the active request's cancellation predicate is true, cancelActive() disconnects it.
        val (staleDisc, staleRes) = runCase(cancelBeforeCall = true)
        assertTrue(staleDisc)
        assertTrue(staleRes.exceptionOrNull() is IOException)
    }
}
