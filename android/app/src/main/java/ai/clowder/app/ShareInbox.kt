package ai.clowder.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

data class StagedShareStream(
    val stream: InputStream,
    val mimeType: String,
)

data class StagedShareFile(
    val token: String,
    val file: File,
    val name: String,
    val mimeType: String,
    val size: Long,
)

/**
 * Safely copies incoming ACTION_SEND / ACTION_SEND_MULTIPLE content:// URIs into
 * private cache immediately while temporary URI permissions are still valid, then
 * serves them once over http://clowder.localhost/__android_share/<token>.
 */
class ShareInbox(private val context: Context) {
    companion object {
        private const val MAX_FILES_PER_SHARE = 10
        private const val MAX_FILE_BYTES = 25L * 1024L * 1024L
        private const val DIR_NAME = "shared_inbox"

        internal fun sanitizeName(raw: String): String =
            raw.replace(Regex("""[/\\:*?"<>|\u0000-\u001F]"""), "_").trim().ifEmpty { "shared-file" }
    }

    private val staged = ConcurrentHashMap<String, StagedShareFile>()

    init {
        val dir = File(context.cacheDir, DIR_NAME)
        if (dir.exists()) {
            dir.listFiles()?.forEach { it.delete() }
        }
    }

    fun extractShareEventJson(intent: Intent?): String? {
        val action = intent?.action ?: return null
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return null

        val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
        val uris = collectUris(intent, action)
        val files = ArrayList<StagedShareFile>()
        for (uri in uris.take(MAX_FILES_PER_SHARE)) {
            stageUri(uri, intent.type)?.let { files.add(it) }
        }

        if (text.isEmpty() && subject.isEmpty() && files.isEmpty()) return null

        val json = JSONObject().put("type", "share")
        if (text.isNotEmpty()) json.put("text", text)
        if (subject.isNotEmpty()) json.put("subject", subject)
        if (files.isNotEmpty()) {
            val arr = JSONArray()
            for (f in files) {
                arr.put(
                    JSONObject()
                        .put("token", f.token)
                        .put("name", f.name)
                        .put("mimeType", f.mimeType)
                        .put("size", f.size),
                )
            }
            json.put("files", arr)
        }
        return json.toString()
    }

    fun openStream(token: String): StagedShareStream? {
        val entry = staged[token] ?: return null
        if (!entry.file.exists()) {
            staged.remove(token)
            return null
        }
        return try {
            StagedShareStream(FileInputStream(entry.file), entry.mimeType)
        } catch (_: Exception) {
            null
        }
    }

    fun release(token: String) {
        staged.remove(token)?.file?.delete()
    }

    private fun collectUris(intent: Intent, action: String): List<Uri> {
        val out = LinkedHashSet<Uri>()
        if (action == Intent.ACTION_SEND) {
            getParcelableUri(intent, Intent.EXTRA_STREAM)?.let { out.add(it) }
        } else {
            getParcelableUriList(intent, Intent.EXTRA_STREAM).forEach { out.add(it) }
        }
        val clip = intent.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { out.add(it) }
            }
        }
        return out.toList()
    }

    @Suppress("DEPRECATION")
    private fun getParcelableUri(intent: Intent, key: String): Uri? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(key, Uri::class.java)
        } else {
            intent.getParcelableExtra(key)
        }

    @Suppress("DEPRECATION")
    private fun getParcelableUriList(intent: Intent, key: String): List<Uri> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(key, Uri::class.java).orEmpty()
        } else {
            intent.getParcelableArrayListExtra<Uri>(key).orEmpty()
        }

    private fun stageUri(uri: Uri, fallbackMime: String?): StagedShareFile? {
        val resolver = context.contentResolver
        val mime = resolver.getType(uri)?.takeIf { it.isNotBlank() }
            ?: fallbackMime?.takeIf { it.isNotBlank() && !it.endsWith("/*") }
            ?: "application/octet-stream"
        val name = queryDisplayName(uri) ?: defaultNameForMime(mime)
        val dir = File(context.cacheDir, DIR_NAME).apply { mkdirs() }
        val token = UUID.randomUUID().toString().replace("-", "")
        val target = File(dir, token)
        return try {
            var total = 0L
            resolver.openInputStream(uri)?.use { input ->
                target.outputStream().use { output ->
                    val buf = ByteArray(16 * 1024)
                    while (true) {
                        val read = input.read(buf)
                        if (read <= 0) break
                        total += read
                        if (total > MAX_FILE_BYTES) {
                            target.delete()
                            return null
                        }
                        output.write(buf, 0, read)
                    }
                }
            } ?: return null
            if (total <= 0L) {
                target.delete()
                return null
            }
            val item = StagedShareFile(token, target, sanitizeName(name), mime, total)
            staged[token] = item
            item
        } catch (_: Exception) {
            target.delete()
            null
        }
    }

    private fun queryDisplayName(uri: Uri): String? = try {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0)?.takeIf { it.isNotBlank() } else null
        }
    } catch (_: Exception) {
        null
    }

    private fun defaultNameForMime(mime: String): String = when {
        mime.startsWith("image/png") -> "shared.png"
        mime.startsWith("image/webp") -> "shared.webp"
        mime.startsWith("image/") -> "shared.jpg"
        mime == "application/pdf" -> "shared.pdf"
        mime.startsWith("text/") -> "shared.txt"
        else -> "shared-file"
    }
}
