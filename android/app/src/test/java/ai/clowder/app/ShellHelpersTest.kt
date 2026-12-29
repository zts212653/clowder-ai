package ai.clowder.app

import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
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

    @Test
    fun qrFrameDecoderDecodesHighDensityPairingQrWithStridePadding() {
        val url = "https://clowder.shrc.babelgo.cn/#pair=" + "AbCdEf0123456789_-".repeat(22)
        val matrix = QRCodeWriter().encode(
            url,
            BarcodeFormat.QR_CODE,
            0,
            0,
            mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.L, EncodeHintType.MARGIN to 4),
        )
        val scale = 4
        val width = matrix.width * scale
        val height = matrix.height * scale
        val rowStride = width + 32 // simulate CameraX YUV row alignment padding
        val yBytes = ByteArray(rowStride * (height - 1) + width) { 0xEE.toByte() }
        for (my in 0 until matrix.height) {
            for (mx in 0 until matrix.width) {
                val luma = if (matrix.get(mx, my)) 0x10.toByte() else 0xF0.toByte()
                for (dy in 0 until scale) {
                    val rowOff = (my * scale + dy) * rowStride
                    for (dx in 0 until scale) {
                        yBytes[rowOff + mx * scale + dx] = luma
                    }
                }
            }
        }
        val reader = createQrReader()
        assertEquals(url, decodeQrLuma(reader, yBytes, rowStride, width, height))
        assertNull(decodeQrLuma(reader, ByteArray(4), 4, 4, 4))
        assertNull(decodeQrLuma(reader, yBytes, width - 1, width, height))
    }
}
