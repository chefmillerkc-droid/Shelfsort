package com.shelfsort.tts

import android.content.Context
import java.io.File
import org.json.JSONObject

/**
 * Shared on-disk state for Android Auto (audiobooks only).
 *
 * The JS side publishes a catalog snapshot of DOWNLOADED audiobooks
 * (src/lib/androidAuto.js) because the car service must browse and
 * play with the WebView not running. Audio bytes are the existing
 * cache files: cache.js NativeBackend stores them in
 * filesDir/shelfsort-cache/<fileName> with an index.json mapping
 * item id -> entry.fileName (Capacitor Directory.Data == filesDir).
 * Nothing is copied for the car.
 *
 * Files (filesDir/shelfsort-auto/):
 *   catalog.json        last published snapshot {books:[...]}
 *   car-positions.json  {id:{positionSec,durationSec,updatedAt}}
 *                       written while the car plays; JS merges it
 *                       back into app positions on launch.
 *   last-played.txt     mediaId for playback resumption.
 */
object CarCatalog {

    data class Book(
        val id: String,
        val title: String,
        val author: String,
        val shelf: String,
        val seriesPath: List<String>,
        val positionSec: Double,
        val durationSec: Double,
        val updatedAt: Long,
    ) {
        /** Folder chain shown in the car: shelf, then series folders. */
        val folderPath: List<String>
            get() = listOf(shelf.ifBlank { "Audiobooks" }) + seriesPath
    }

    private fun dir(context: Context): File =
        File(context.filesDir, "shelfsort-auto").apply { mkdirs() }

    private fun catalogFile(context: Context) = File(dir(context), "catalog.json")
    private fun positionsFile(context: Context) = File(dir(context), "car-positions.json")
    private fun lastPlayedFile(context: Context) = File(dir(context), "last-played.txt")

    fun saveCatalog(context: Context, catalogJson: String) {
        // Validate before persisting so a bad publish cannot wedge
        // the car tree; keep the previous good snapshot on failure.
        JSONObject(catalogJson).getJSONArray("books")
        val tmp = File(dir(context), "catalog.json.part")
        tmp.writeText(catalogJson)
        tmp.renameTo(catalogFile(context))
    }

    fun loadBooks(context: Context): List<Book> {
        val file = catalogFile(context)
        if (!file.exists()) return emptyList()
        return try {
            val arr = JSONObject(file.readText()).getJSONArray("books")
            (0 until arr.length()).map { i ->
                val o = arr.getJSONObject(i)
                val path = o.optJSONArray("seriesPath")
                Book(
                    id = o.getString("id"),
                    title = o.optString("title", "Audiobook"),
                    author = o.optString("author", ""),
                    shelf = o.optString("shelf", "Audiobooks"),
                    seriesPath = if (path == null) emptyList()
                        else (0 until path.length()).map { path.getString(it) },
                    positionSec = o.optDouble("positionSec", 0.0),
                    durationSec = o.optDouble("durationSec", 0.0),
                    updatedAt = o.optLong("updatedAt", 0L),
                )
            }
        } catch (e: Exception) {
            emptyList()
        }
    }

    /**
     * Resolve a book id to its cached audio file, or null when the
     * bytes are not on device (deleted since publish, etc.). Reads
     * the cache index fresh each call — it is small and this keeps
     * the car honest after in-app deletions.
     */
    fun audioFileFor(context: Context, bookId: String): File? {
        val indexFile = File(context.filesDir, "shelfsort-cache/index.json")
        if (!indexFile.exists()) return null
        return try {
            val entry = JSONObject(indexFile.readText())
                .optJSONObject("entries")?.optJSONObject(bookId) ?: return null
            val fileName = entry.optString("fileName", "")
            if (fileName.isBlank()) return null
            val file = File(File(context.filesDir, "shelfsort-cache"), fileName)
            if (file.exists() && file.length() > 0) file else null
        } catch (e: Exception) {
            null
        }
    }

    /** Books whose bytes are actually on device right now. */
    fun playableBooks(context: Context): List<Book> =
        loadBooks(context).filter { audioFileFor(context, it.id) != null }

    fun loadCarPositions(context: Context): JSONObject {
        val file = positionsFile(context)
        if (!file.exists()) return JSONObject()
        return try { JSONObject(file.readText()) } catch (e: Exception) { JSONObject() }
    }

    fun saveCarPosition(
        context: Context,
        bookId: String,
        positionSec: Double,
        durationSec: Double,
    ) {
        try {
            val all = loadCarPositions(context)
            all.put(bookId, JSONObject().apply {
                put("positionSec", positionSec)
                put("durationSec", durationSec)
                put("updatedAt", System.currentTimeMillis())
            })
            val tmp = File(dir(context), "car-positions.json.part")
            tmp.writeText(all.toString())
            tmp.renameTo(positionsFile(context))
            lastPlayedFile(context).writeText(bookId)
        } catch (e: Exception) {
            // Position saving is best-effort; never crash playback.
        }
    }

    fun lastPlayedId(context: Context): String? = try {
        lastPlayedFile(context).takeIf { it.exists() }?.readText()?.trim()?.ifBlank { null }
    } catch (e: Exception) {
        null
    }

    /**
     * Resume position for a book: whichever of the JS-published
     * position and the car's own last position is newer.
     */
    fun resumePositionSec(context: Context, book: Book): Double {
        val car = loadCarPositions(context).optJSONObject(book.id)
        val carAt = car?.optLong("updatedAt", 0L) ?: 0L
        return if (car != null && carAt > book.updatedAt) {
            car.optDouble("positionSec", book.positionSec)
        } else {
            book.positionSec
        }
    }
}
