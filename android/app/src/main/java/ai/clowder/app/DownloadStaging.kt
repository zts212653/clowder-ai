package ai.clowder.app

import java.io.File
import java.nio.file.Files
import java.nio.file.StandardOpenOption.APPEND
import java.util.Base64

/** The JS bridge calls us on its private worker. Only shutdown runs on the UI thread. */
internal class DownloadStaging(private val dir: File, private val limit: Long = 64L shl 20) {
    private data class Save(val file: File, val name: String, val mime: String)

    private val active = mutableMapOf<String, Save>()
    private var closed = false

    companion object {
        private val idPattern = Regex("[A-Za-z0-9_-]{1,64}")
        private const val CHUNK_BYTES = 256 * 1024 // androidBridge.ts
        private var sweptDir: File? = null
    }

    init {
        // Constructed on the main thread. Sweep once, never over another live Activity.
        if (sweptDir != dir) {
            dir.listFiles()?.filter { it.isFile && it.name.startsWith("dl_") && it.name.endsWith(".tmp") }
                ?.forEach { it.delete() }
            sweptDir = dir
        }
    }

    @Synchronized
    fun begin(id: String, name: String, mime: String) {
        check(!closed && idPattern.matches(id)) { "Invalid download request" }
        active.remove(id)?.let {
            it.file.delete()
            error("Duplicate download")
        }
        check(active.size < 4) { "Too many downloads" }
        active[id] = Save(File.createTempFile("dl_", ".tmp", dir), name, mime.ifBlank { "application/octet-stream" })
    }

    @Synchronized
    fun write(id: String, chunk: String) {
        val save = active[id] ?: return
        try {
            require(chunk.length <= (CHUNK_BYTES + 2) / 3 * 4) { "Chunk too large" }
            val bytes = Base64.getDecoder().decode(chunk)
            require(bytes.size <= CHUNK_BYTES && save.file.length() + bytes.size <= limit) { "Download too large" }
            Files.write(save.file.toPath(), bytes, APPEND)
        } catch (e: Exception) {
            active.remove(id)
            save.file.delete()
            throw e
        }
    }

    fun finish(id: String, persist: (File, String, String) -> String): String {
        val save = synchronized(this) { active.remove(id) } ?: error("Download session not found")
        return try {
            persist(save.file, save.name, save.mime)
        } finally {
            save.file.delete()
        }
    }

    @Synchronized
    fun close() {
        closed = true
        active.values.forEach { it.file.delete() }
        active.clear()
    }
}
