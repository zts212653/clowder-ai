package ai.clowder.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
import java.security.MessageDigest

class AppUpdaterTest {
    @get:Rule val temp = TemporaryFolder()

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
    fun trustedUrlWhitelistBlocksWildcardUserContentDowngradesAndSpoofedHosts() {
        val allowed = listOf(
            "https://api.github.com/repos/zts212653/clowder-ai/releases",
            "https://github.com/zts212653/clowder-ai/releases/download/v2.1.3/app.apk",
            "https://objects.githubusercontent.com/github-production-release-asset/123",
            "https://release-assets.githubusercontent.com/file.apk",
            "https://github-releases.githubusercontent.com/file.apk",
        )
        for (u in allowed) assertTrue("expected trusted: $u", ApkUpdateLogic.isTrustedDownloadUrl(u))

        val blocked = listOf(
            "",
            "http://github.com/a/b",
            "https://github.com:8443/a/b",
            "https://github.com@evil.example/a.apk",
            "https://raw.githubusercontent.com/user/repo/main/evil.apk",
            "https://gist.githubusercontent.com/user/123/raw/evil.apk",
            "https://codeload.github.com/user/repo/zip/main",
            "https://evil-github.com/a.apk",
            "https://github.com.evil.example/a.apk",
            "https://githubusercontent.com/a.apk",
            "https://evil.githubusercontent.com.attacker.test/a.apk",
            "file:///etc/passwd",
        )
        for (u in blocked) assertFalse("expected blocked: $u", ApkUpdateLogic.isTrustedDownloadUrl(u))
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
        val digest = MessageDigest.getInstance("SHA-256").digest(payload).joinToString("") { "%02x".format(it) }

        val progress = mutableListOf<Long>()
        val committed = ApkUpdateLogic.streamAndVerifyApk(
            input = ByteArrayInputStream(payload),
            updatesDir = dir,
            tagName = "v2.1.3-beta.9",
            expectedSha256 = digest,
            totalBytes = 0L, // unknown totalBytes still emits progress on first chunk
            onProgress = { dl, _ -> progress.add(dl) },
        )
        assertEquals("clowder_2.1.3-beta.9.apk", committed.name)
        assertTrue(committed.isFile)
        assertFalse(stale.exists())
        assertEquals(digest, ApkUpdateLogic.computeSha256(committed))
        assertTrue(progress.isNotEmpty())

        // Wrong digest leaves no temp/target file behind.
        assertThrows(IOException::class.java) {
            ApkUpdateLogic.streamAndVerifyApk(
                input = ByteArrayInputStream(payload),
                updatesDir = dir,
                tagName = "v2.1.3-beta.10",
                expectedSha256 = "0".repeat(64),
                totalBytes = payload.size.toLong(),
            )
        }
        assertFalse(File(dir, "clowder_2.1.3-beta.10.apk").exists())
        assertTrue(dir.listFiles()!!.none { it.name.endsWith(".part") })

        // Cancellation aborts cleanly without leaving temp files.
        assertThrows(IOException::class.java) {
            ApkUpdateLogic.streamAndVerifyApk(
                input = ByteArrayInputStream(payload),
                updatesDir = dir,
                tagName = "v2.1.3-beta.11",
                expectedSha256 = digest,
                totalBytes = payload.size.toLong(),
                isCancelled = { true },
            )
        }
        assertTrue(dir.listFiles()!!.none { it.name.endsWith(".part") })

        // Oversized download is rejected immediately.
        assertThrows(IOException::class.java) {
            ApkUpdateLogic.streamAndVerifyApk(
                input = ByteArrayInputStream(ByteArray(64)),
                updatesDir = dir,
                tagName = "v2.1.3-beta.12",
                expectedSha256 = digest,
                totalBytes = 64L,
                maxBytes = 32L,
            )
        }

        // Cleanup removes <= current version APKs, malformed APKs, and old .part files.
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
}
