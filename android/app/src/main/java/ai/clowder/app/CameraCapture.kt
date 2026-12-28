package ai.clowder.app

import android.provider.MediaStore
import androidx.core.content.FileProvider
import java.io.File

class CameraFileProvider : FileProvider()

internal enum class CameraCapture(val action: String, val suffix: String) {
    PHOTO(MediaStore.ACTION_IMAGE_CAPTURE, ".jpg"),
    VIDEO(MediaStore.ACTION_VIDEO_CAPTURE, ".mp4");

    companion object {
        fun forInput(capture: Boolean, multiple: Boolean, types: List<String>): CameraCapture? {
            if (!capture || multiple) return null
            return when (types.singleOrNull()) {
                "image/*" -> PHOTO
                "video/*" -> VIDEO
                else -> null
            }
        }
    }
}

// WebView reads asynchronously after the chooser callback, including for image previews.
internal class CameraFiles(cacheDir: File) {
    private val dir = File(cacheDir, "captures")
    private val owned = mutableSetOf<File>()
    private var pending: File? = null

    fun begin(mode: CameraCapture): File {
        check(pending == null)
        dir.mkdirs()
        val cutoff = System.currentTimeMillis() - 60 * 60 * 1000L
        dir.listFiles()?.filter { it.isFile && it.lastModified() < cutoff }?.forEach { it.delete() }
        return File.createTempFile("capture_", mode.suffix, dir).also {
            owned.add(it)
            pending = it
        }
    }

    fun complete(success: Boolean): File? {
        val file = pending ?: return null
        pending = null
        if (success && file.length() > 0) return file
        file.delete()
        owned.remove(file)
        return null
    }

    fun close() {
        pending = null
        owned.forEach { it.delete() }
        owned.clear()
    }
}
