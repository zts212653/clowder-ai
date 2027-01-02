package ai.clowder.app

import android.provider.MediaStore
import androidx.core.content.FileProvider
import java.io.File
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.StandardOpenOption
import java.util.concurrent.atomic.AtomicReference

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

internal enum class VisualMediaKind {
    IMAGE,
    VIDEO,
    IMAGE_AND_VIDEO,
}

internal const val MAX_VISUAL_MEDIA_ITEMS = 16

private val IMAGE_EXTENSIONS = setOf(
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".heic", ".heif", ".avif", ".bmp",
)
private val VIDEO_EXTENSIONS = setOf(
    ".mp4", ".mov", ".webm", ".mkv", ".m4v", ".3gp",
)

internal fun visualMediaKindForInput(capture: Boolean, rawTypes: List<String>): VisualMediaKind? {
    if (capture) return null
    val tokens = rawTypes
        .flatMap { it.split(',') }
        .map { it.trim().lowercase() }
        .filter { it.isNotEmpty() }
    if (tokens.isEmpty()) return null
    var hasImage = false
    var hasVideo = false
    for (token in tokens) {
        when {
            token.startsWith("image/") || token in IMAGE_EXTENSIONS -> hasImage = true
            token.startsWith("video/") || token in VIDEO_EXTENSIONS -> hasVideo = true
            else -> return null
        }
    }
    return when {
        hasImage && hasVideo -> VisualMediaKind.IMAGE_AND_VIDEO
        hasImage -> VisualMediaKind.IMAGE
        hasVideo -> VisualMediaKind.VIDEO
        else -> null
    }
}

internal data class VideoRequest(val draftKey: String, val direct: Boolean)
internal fun VideoRequest?.sizeHint(): Long? = if (this?.direct == true) null else MAX_CAMERA_COPY_BYTES

// Consume exactly once, while the click that opened the picker is still fresh.
internal class VideoRequests(private val clock: () -> Long = System::nanoTime) {
    private val next = AtomicReference<Pair<Long, VideoRequest>?>(null)
    fun prepare(key: String?, direct: Boolean) {
        next.set(key?.takeIf { it.length in 1..512 && it.startsWith("mobile:") }?.let {
            clock() to VideoRequest(it, direct)
        })
    }

    fun take(): VideoRequest? = next.getAndSet(null)?.takeIf { clock() - it.first in 0..5_000_000_000L }?.second
}

private const val RETENTION_MS = 60 * 60 * 1000L
private val captureName = Regex("capture_[a-zA-Z0-9_-]+[.]mp4")

// WebView reads asynchronously after the chooser callback, including for image previews.
internal class CameraFiles(cacheDir: File) {
    private val dir = File(cacheDir, "captures")
    private val owned = mutableSetOf<File>()
    private data class Pending(val file: File, val copying: Boolean)
    private var pending: Pending? = null
    val busy get() = pending != null
    private val recovered = mutableMapOf<String, File>()
    // Save only a private basename and its original scope. Never restore a partial stream copy.
    val pendingName get() = pending?.takeIf { !it.copying && it.file.extension == "mp4" }?.file?.name
    fun savedVideos() = recovered.mapValues { it.value.name }

    private fun existing(name: String?): File? {
        if (name == null || !captureName.matches(name)) return null
        val file = File(dir, name)
        return file.takeIf { it.isFile && !Files.isSymbolicLink(it.toPath()) &&
            it.lastModified() >= System.currentTimeMillis() - RETENTION_MS }
    }

    fun restorePending(name: String?): Boolean {
        if (busy) return false
        val file = existing(name) ?: return false
        pending = Pending(file, false)
        owned.add(file)
        return true
    }

    fun remember(key: String, name: String?): Boolean {
        val file = existing(name)?.takeIf { it.length() > 0 } ?: return false
        owned.add(file)
        recovered[key] = file
        return true
    }

    fun recoveredVideo(key: String): File? = existing(recovered[key]?.name)?.takeIf { it.length() > 0 }

    // WebView can silently discard a result when the original input has unmounted.
    // Retain it until that draft accepts that exact recording into its attachment list.
    fun accepted(key: String, name: String) {
        if (recovered[key]?.name == name) recovered.remove(key)
    }

    fun begin(mode: CameraCapture, copying: Boolean = false): File {
        check(pending == null)
        dir.mkdirs()
        val cutoff = System.currentTimeMillis() - RETENTION_MS
        dir.listFiles()?.filter { it.isFile && it.lastModified() < cutoff }?.forEach { it.delete() }
        return File.createTempFile("capture_", mode.suffix, dir).also {
            owned.add(it)
            pending = Pending(it, copying)
        }
    }

    // Only a single, explicitly shared MediaStore video can replace an empty EXTRA_OUTPUT.
    // Never copy to the output granted to the camera: it could still hold that descriptor.
    fun prepareVideoCopy(success: Boolean, address: String?, readGrant: Boolean): File? {
        val file = pending?.file ?: return null
        if (!success || !file.name.endsWith(CameraCapture.VIDEO.suffix) || file.length() != 0L || !readGrant) return null
        if (address == null || !mediaVideo.matches(address)) return null
        complete(false)
        return begin(CameraCapture.VIDEO, copying = true)
    }

    fun complete(success: Boolean): File? {
        val file = pending?.file ?: return null
        pending = null
        if (success && file.length() > 0) return file
        file.delete()
        owned.remove(file)
        return null
    }

    fun close(keepSaved: Boolean = false) {
        if (keepSaved) {
            owned.removeAll(recovered.values.toSet())
            if (pendingName != null) pending?.let { owned.remove(it.file) }
        }
        pending = null
        owned.forEach { it.delete() }
        owned.clear()
    }
}

private val mediaVideo = Regex("content://media/external(?:_primary)?/video/media/[1-9][0-9]{0,18}")
internal const val MAX_CAMERA_COPY_BYTES = 8L shl 20

// Off the UI thread. Opening without CREATE cannot resurrect a file deleted by onDestroy.
internal fun copyCameraVideo(
    target: File,
    canRead: () -> Boolean,
    mimeType: () -> String?,
    open: () -> InputStream?,
    direct: Boolean = false,
): Boolean {
    return try {
        if (!canRead() || mimeType() != "video/mp4") return false
        // Direct transfers have no relay cap. Keep space for the OS and avoid unbounded copies.
        val limit = if (direct) target.usableSpace - (64L shl 20) else MAX_CAMERA_COPY_BYTES
        if (limit <= 0) return false
        val input = open() ?: return false
        input.use {
            Files.newOutputStream(target.toPath(), StandardOpenOption.WRITE).use { out ->
                val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                var size = 0L
                while (true) {
                    val n = input.read(buffer)
                    if (n == -1) break
                    size += n
                    if (n == 0 || size > limit || Thread.currentThread().isInterrupted) return false
                    out.write(buffer, 0, n)
                }
                if (size < 12) return false
            }
        }
        target.inputStream().use { stream ->
            val header = ByteArray(12)
            stream.read(header) == header.size && String(header, 4, 4, Charsets.US_ASCII) == "ftyp"
        }
    } catch (_: Exception) {
        false
    }
}
