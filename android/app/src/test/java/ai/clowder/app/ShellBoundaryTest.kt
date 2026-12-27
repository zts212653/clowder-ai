package ai.clowder.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.Base64

class ShellBoundaryTest {
    @get:Rule val cache = TemporaryFolder()

    @Test
    fun serviceNeedsAnExplicitStartAndLiveOwner() {
        val start = RelayKeepAliveService.ACTION_START
        assertTrue(RelayKeepAliveService.shouldRun(start, 1, true))
        assertFalse(RelayKeepAliveService.shouldRun(start, 0, true))
        assertFalse(RelayKeepAliveService.shouldRun(start, 1, false))
        for (action in listOf(null, "", RelayKeepAliveService.ACTION_STOP)) {
            assertFalse(RelayKeepAliveService.shouldRun(action, 1, true))
        }
    }

    @Test
    fun onlyGesturesInTheMainFrameCanOpenWebLinks() {
        for (scheme in listOf("http", "HTTPS")) {
            assertTrue(LocalAssetServer.canOpenExternal(scheme, true, true))
            assertFalse(LocalAssetServer.canOpenExternal(scheme, false, true))
            assertFalse(LocalAssetServer.canOpenExternal(scheme, true, false))
        }
        for (scheme in listOf(null, "", "intent", "file", "content", "tel", "data", "javascript")) {
            assertFalse(LocalAssetServer.canOpenExternal(scheme, true, true))
        }
    }

    @Test
    fun sharesAreAttachmentsOnTheExactLocalOrigin() {
        val host = LocalAssetServer.HOST
        assertTrue(LocalAssetServer.isAppOrigin("http", host))
        assertTrue(LocalAssetServer.isAppOrigin("HTTP", "$host:80"))
        assertFalse(LocalAssetServer.isAppOrigin("https", host))
        for (authority in listOf(null, "", "$host:81", "user@$host", "$host.example")) {
            assertFalse(LocalAssetServer.isAppOrigin("http", authority))
        }
        val headers = LocalAssetServer.shareHeaders
        assertEquals("attachment", headers["Content-Disposition"])
        assertEquals("nosniff", headers["X-Content-Type-Options"])
        assertEquals("sandbox; default-src 'none'; frame-ancestors 'none'", headers["Content-Security-Policy"])
    }

    @Test
    fun pendingEventsEvictOldestAndDrainOnceInOrder() {
        val queue = PendingEvents()
        repeat(64) { assertNull(queue.add("$it")) }
        assertEquals("0", queue.add("64"))
        assertEquals((1..64).map(Int::toString), queue.drain())
        assertTrue(queue.drain().isEmpty())
    }

    @Test
    fun tempFilesBelongToOneLiveRequestOnly() {
        val stale = cache.newFile("dl_last.tmp")
        val other = cache.newFile("other.tmp")
        val saves = DownloadStaging(cache.root)
        assertFalse(stale.exists())
        fun begin(id: String) = saves.begin(id, "file", "")
        for (id in listOf("", "a/b", "a\\b", "..", "x".repeat(65))) {
            assertThrows(IllegalStateException::class.java) { begin(id) }
        }
        begin("dl_123_1")
        assertThrows(IllegalStateException::class.java) { begin("dl_123_1") }
        assertEquals(listOf(other), cache.root.listFiles()!!.toList())
        repeat(4) { begin("dl_$it") }
        assertThrows(IllegalStateException::class.java) { begin("dl_4") }
        DownloadStaging(cache.root).close()
        assertEquals(5, cache.root.listFiles()!!.size)
        saves.close()
        assertThrows(IllegalStateException::class.java) { begin("late") }
        assertEquals(listOf(other), cache.root.listFiles()!!.toList())
    }

    @Test
    fun exactChunkPlusTailPersistsOnceAndFailuresLeaveNoPartialFile() {
        val chunk = ByteArray(256 * 1024) { 42 }
        val base64 = Base64.getEncoder()
        val saves = DownloadStaging(cache.root, chunk.size + 1L)
        val id = "dl_123_1"
        fun begin() = saves.begin(id, "a.txt", "")
        begin()
        saves.write(id, base64.encodeToString(chunk))
        saves.write(id, "YQ==")
        assertEquals("a.txt", saves.finish(id) { file, name, mime ->
            assertEquals("application/octet-stream", mime)
            assertTrue((chunk + 'a'.code.toByte()).contentEquals(file.readBytes()))
            name
        })
        for (bad in listOf("!", base64.encodeToString(chunk + 1.toByte()), "A".repeat(350000))) {
            begin()
            assertThrows(IllegalArgumentException::class.java) { saves.write(id, bad) }
        }
        begin()
        saves.write(id, base64.encodeToString(chunk))
        assertThrows(IllegalArgumentException::class.java) { saves.write(id, "YWI=") }
        assertThrows(IllegalStateException::class.java) { saves.finish(id) { _, _, _ -> "partial" } }
        begin()
        assertThrows(IllegalStateException::class.java) { saves.finish(id) { _, _, _ -> error("disk full") } }
        assertTrue(cache.root.listFiles()!!.isEmpty())
    }
}
