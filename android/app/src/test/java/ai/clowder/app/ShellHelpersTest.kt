package ai.clowder.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ShellHelpersTest {
    @Test
    fun shareInboxSanitizesUnsafeFilenameCharacters() {
        assertEquals("a_b_c.png", ShareInbox.sanitizeName("a/b\\c.png"))
        assertEquals("report_1_.pdf", ShareInbox.sanitizeName("report:1?.pdf"))
        assertEquals("shared-file", ShareInbox.sanitizeName("   "))
        assertEquals("shared-file", ShareInbox.sanitizeName(""))
    }

    @Test
    fun localAssetPathNormalizerRejectsTraversalAndMapsMimeTypes() {
        assertNull(LocalAssetServer.normalizeAssetPath("/../secret"))
        assertNull(LocalAssetServer.normalizeAssetPath("/assets/../../etc/passwd"))
        assertNull(LocalAssetServer.normalizeAssetPath("/assets/a\\b"))
        assertNull(LocalAssetServer.normalizeAssetPath("/assets/foo\u0000bar"))
        assertEquals("assets/index.js", LocalAssetServer.normalizeAssetPath("/assets//index.js"))
        assertEquals("", LocalAssetServer.normalizeAssetPath("/"))
        assertEquals("application/javascript", LocalAssetServer.guessMimeType("web/assets/app.js"))
        assertEquals("font/woff2", LocalAssetServer.guessMimeType("web/assets/font.woff2"))
        assertEquals("image/webp", LocalAssetServer.guessMimeType("web/emotes/cat.webp"))
        assertEquals("application/manifest+json", LocalAssetServer.guessMimeType("web/site.webmanifest"))
    }
}
