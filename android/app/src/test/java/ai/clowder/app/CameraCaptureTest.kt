package ai.clowder.app

import android.provider.MediaStore
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class CameraCaptureTest {
    @get:Rule val cache = TemporaryFolder()

    @Test
    fun onlyDedicatedSingleCaptureInputsOpenCamera() {
        val modes = mapOf("image/*" to MediaStore.ACTION_IMAGE_CAPTURE, "video/*" to MediaStore.ACTION_VIDEO_CAPTURE)
        for ((type, action) in modes) {
            assertEquals(action, CameraCapture.forInput(true, false, listOf(type))?.action)
            assertNull(CameraCapture.forInput(false, false, listOf(type)))
            assertNull(CameraCapture.forInput(true, true, listOf(type)))
        }
        for (types in listOf(emptyList(), listOf("*/*"), listOf("audio/*"), modes.keys.toList())) {
            assertNull(CameraCapture.forInput(true, false, types))
        }
    }

    @Test
    fun onlyNonCaptureVisualMediaInputsRouteToPhotoPicker() {
        assertEquals(VisualMediaKind.IMAGE, visualMediaKindForInput(false, listOf("image/*")))
        assertEquals(VisualMediaKind.IMAGE, visualMediaKindForInput(false, listOf("image/png", "image/jpeg", "image/webp")))
        assertEquals(VisualMediaKind.IMAGE, visualMediaKindForInput(false, listOf("image/png,image/jpeg,image/webp,image/gif")))
        assertEquals(VisualMediaKind.IMAGE, visualMediaKindForInput(false, listOf(".png", ".jpg")))
        assertEquals(VisualMediaKind.VIDEO, visualMediaKindForInput(false, listOf("video/*")))
        assertEquals(VisualMediaKind.IMAGE_AND_VIDEO, visualMediaKindForInput(false, listOf("image/*", "video/*")))
        assertNull(visualMediaKindForInput(true, listOf("image/*")))
        assertNull(visualMediaKindForInput(true, listOf("video/*")))
        for (types in listOf(
            emptyList(),
            listOf(""),
            listOf("*/*"),
            listOf("application/pdf"),
            listOf(".zip", "application/zip"),
            listOf("image/*", "application/pdf"),
            listOf("image/*", "*/*"),
        )) {
            assertNull(visualMediaKindForInput(false, types))
        }
    }

    @Test
    fun cancelledOrEmptyResultsAreDiscardedAndSuccessfulFilesSurviveUntilWebViewCloses() {
        val files = CameraFiles(cache.root)
        val photo = files.begin(CameraCapture.PHOTO)
        assertEquals("jpg", photo.extension)
        assertThrows(IllegalStateException::class.java) { files.begin(CameraCapture.VIDEO) }
        photo.writeText("photo")
        assertEquals(photo, files.complete(true))
        assertNull(files.complete(true))
        val cancelled = files.begin(CameraCapture.VIDEO)
        cancelled.writeText("partial")
        assertNull(files.complete(false))
        assertFalse(cancelled.exists())
        val empty = files.begin(CameraCapture.PHOTO)
        assertNull(files.complete(true))
        assertFalse(empty.exists())
        val video = files.begin(CameraCapture.VIDEO)
        assertNotEquals(cancelled, video)
        assertEquals("mp4", video.extension)
        video.writeText("video")
        assertEquals(video, files.complete(true))
        assertEquals("photo", photo.readText())
        assertTrue(video.exists())
        val unfinished = files.begin(CameraCapture.PHOTO)
        files.close()
        assertFalse(photo.exists())
        assertFalse(video.exists())
        assertFalse(unfinished.exists())
    }

    private val media = "content://media/external/video/media/123"
    private val video = byteArrayOf(0, 0, 0, 16) + "ftypmp42".toByteArray() + ByteArray(256)

    @Test
    fun onlyAnEmptySuccessfulVideoWithAnExplicitGrantCanFallBack() {
        val files = CameraFiles(cache.root)
        files.begin(CameraCapture.PHOTO)
        assertNull(files.prepareVideoCopy(true, media, true))
        assertNull(files.complete(true))
        val old = files.begin(CameraCapture.VIDEO)
        assertNull(files.prepareVideoCopy(false, media, true))
        assertNull(files.prepareVideoCopy(true, media, false))
        for (bad in listOf(null, "", "file:///video.mp4", "https://host/video.mp4",
            "content://ai.clowder.app.camera/captures/video.mp4", "content://media/private/123",
            "content://media/external/images/media/1", "content://other/video/media/1",
            "$media?extra", "$media#fragment", "$media/..", "$media%2F1")) {
            assertNull(files.prepareVideoCopy(true, bad, true))
        }
        assertNull(files.complete(false))
        assertFalse(old.exists())
        val normal = files.begin(CameraCapture.VIDEO)
        normal.writeBytes(video)
        assertNull(files.prepareVideoCopy(true, media, true))
        assertEquals(normal, files.complete(true))
        assertNull(files.prepareVideoCopy(true, media, true))
    }

    @Test
    fun copyToFreshPrivateFileOrDiscardAllPartialBytes() {
        val files = CameraFiles(cache.root)
        fun attempt(grant: Boolean = true, type: String? = "video/mp4", open: () -> java.io.InputStream?): java.io.File? {
            val original = files.begin(CameraCapture.VIDEO)
            val target = files.prepareVideoCopy(true, media, true)!!
            assertNotEquals(original, target)
            assertFalse(original.exists())
            val ok = copyCameraVideo(target, { grant }, { type }, open)
            val result = files.complete(ok)
            assertEquals(ok, target.exists())
            assertEquals(if (ok) target else null, result)
            return result
        }
        assertNull(attempt(false) { throw AssertionError("read without grant") })
        assertNull(attempt(type = "image/jpeg") { throw AssertionError("wrong type") })
        assertNull(attempt { throw SecurityException() })
        assertNull(attempt {
            object : java.io.ByteArrayInputStream(video) {
                override fun read(b: ByteArray, off: Int, len: Int): Int {
                    if (pos != 0) throw java.io.IOException("interrupted after header")
                    return super.read(b, off, 16)
                }
            }
        })
        assertNull(attempt { null })
        assertNull(attempt { ByteArray(0).inputStream() })
        assertNull(attempt { ByteArray(200).inputStream() })
        val full = video.copyOf(MAX_CAMERA_COPY_BYTES.toInt() + 1)
        assertNull(attempt { full.inputStream() })
        assertEquals(MAX_CAMERA_COPY_BYTES, attempt { full.inputStream(0, full.size - 1) }!!.length())
        assertArrayEquals(video, attempt { video.inputStream() }!!.readBytes())
        files.begin(CameraCapture.VIDEO)
        val target = files.prepareVideoCopy(true, media.replace("external", "external_primary"), true)!!
        files.close()
        assertFalse(copyCameraVideo(target, { true }, { "video/mp4" }, video::inputStream))
        assertFalse(target.exists())
        assertTrue(target.parentFile!!.listFiles()!!.isEmpty())
    }

    @Test
    fun directHintIsShortLivedAndNeverLeaksToTheNextPicker() {
        var clock = 0L
        val requests = VideoRequests { clock }
        assertEquals(MAX_CAMERA_COPY_BYTES, requests.take().sizeHint())
        requests.prepare("mobile:h:t", true)
        assertNull(requests.take().sizeHint())
        assertEquals(MAX_CAMERA_COPY_BYTES, requests.take().sizeHint())
        requests.prepare("mobile:h:t", false)
        assertEquals(MAX_CAMERA_COPY_BYTES, requests.take().sizeHint())
        requests.prepare("mobile:h:t", true)
        clock += 6_000_000_000L
        assertNull(requests.take())
        requests.prepare("", true)
        assertNull(requests.take())
        requests.prepare(null, true)
        assertNull(requests.take())
    }

    @Test
    fun directCopyCanExceedRelayLimit() {
        val files = CameraFiles(cache.root)
        val payload = video.copyOf(MAX_CAMERA_COPY_BYTES.toInt() + 1)
        files.begin(CameraCapture.VIDEO)
        val target = files.prepareVideoCopy(true, media, true)!!
        assertNull(files.pendingName)
        assertTrue(copyCameraVideo(target, { true }, { "video/mp4" }, payload::inputStream, direct = true))
        assertArrayEquals(payload, files.complete(true)!!.readBytes())
        files.close()
    }

    @Test
    fun recreateWhileRecordingAndRecoverOnlyInTheOriginalDraft() {
        val first = CameraFiles(cache.root)
        val old = first.begin(CameraCapture.VIDEO)
        val name = first.pendingName
        first.close(keepSaved = true)
        assertTrue(old.exists())
        val next = CameraFiles(cache.root)
        for (bad in listOf(null, "", "../captures/$name", old.path, "capture_fake.jpg")) {
            assertFalse(next.restorePending(bad))
        }
        assertTrue(next.restorePending(name))
        old.writeBytes(video)
        val clip = next.complete(true)!!
        val draft = "mobile:one:topic"
        assertTrue(next.remember(draft, clip.name))
        val saved = next.savedVideos()
        next.close(keepSaved = true)
        val restored = CameraFiles(cache.root)
        saved.forEach { (key, value) -> assertTrue(restored.remember(key, value)) }
        assertNull(restored.recoveredVideo("mobile:two:topic"))
        assertNull(restored.recoveredVideo("mobile:one:else"))
        restored.accepted("mobile:two:topic", clip.name)
        restored.accepted(draft, "old.mp4")
        restored.begin(CameraCapture.VIDEO)
        restored.complete(false)
        assertArrayEquals(video, restored.recoveredVideo(draft)!!.readBytes())
        val replacement = restored.begin(CameraCapture.VIDEO)
        replacement.writeBytes(video)
        assertTrue(restored.remember(draft, restored.complete(true)!!.name))
        restored.accepted(draft, clip.name)
        assertEquals(replacement, restored.recoveredVideo(draft))
        restored.accepted(draft, replacement.name)
        assertNull(restored.recoveredVideo(draft))
        restored.close()
        assertFalse(clip.exists())
    }

    @Test
    fun neverResurrectACancelledStaleOrPartialRecording() {
        val files = CameraFiles(cache.root)
        val cancelled = files.begin(CameraCapture.VIDEO)
        cancelled.writeBytes(video)
        assertNull(files.complete(false))
        assertFalse(files.restorePending(cancelled.name))
        val stale = files.begin(CameraCapture.VIDEO)
        stale.writeBytes(video)
        files.complete(true)
        assertTrue(stale.setLastModified(System.currentTimeMillis() - 7_200_000L))
        assertFalse(files.restorePending(stale.name))
        assertFalse(files.remember("mobile:h:t", stale.name))
        files.begin(CameraCapture.VIDEO)
        val copy = files.prepareVideoCopy(true, media, true)!!
        copy.writeBytes(video)
        assertNull(files.pendingName)
        files.close(keepSaved = true)
        assertFalse(copy.exists())
    }
}
