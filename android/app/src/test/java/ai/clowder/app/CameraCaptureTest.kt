package ai.clowder.app

import android.provider.MediaStore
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
}
