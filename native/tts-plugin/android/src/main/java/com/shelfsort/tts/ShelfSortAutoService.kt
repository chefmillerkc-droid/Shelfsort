package com.shelfsort.tts

import android.app.PendingIntent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.annotation.OptIn
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaLibraryService.LibraryParams
import androidx.media3.session.MediaSession
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

/**
 * Android Auto, audiobooks only (Casey 2026-12-14/16): browse
 * downloaded audiobook shelves/series and play/pause/skip from the
 * car stereo. No TTS, no reading.
 *
 * This is a media3 MediaLibraryService with its OWN ExoPlayer,
 * separate from capacitor-plugin-playlist's MediaSessionService
 * (exported=false, no browse tree — Android Auto cannot use it).
 * The app stops this service's playback when a book is opened
 * in-app (ShelfSortAutoPlugin.stopCarPlayback) so the two players
 * never double-play.
 *
 * Browse data + audio files come from CarCatalog: a JS-published
 * snapshot of downloaded audiobooks + the existing cache files.
 * Undownloaded books never appear — the car cannot run Drive auth
 * or downloads, and a tappable dead end helps nobody driving.
 */
@OptIn(UnstableApi::class)
class ShelfSortAutoService : MediaLibraryService() {

    private var session: MediaLibrarySession? = null
    private var player: ExoPlayer? = null
    private val handler = Handler(Looper.getMainLooper())
    private var currentBookId: String? = null

    companion object {
        private const val ROOT_ID = "root"
        private const val CONTINUE_ID = "continue"
        private const val FOLDER_PREFIX = "folder:"
        private const val BOOK_PREFIX = "book:"
        private const val SEP = "\u001F"
        private const val SKIP_MS = 30_000L
        private const val POSITION_SAVE_MS = 5_000L

        // Set while the service is alive so the Capacitor plugin can
        // stop car playback when the app opens a book itself.
        @Volatile
        var activeInstance: ShelfSortAutoService? = null
    }

    private val positionSaver = object : Runnable {
        override fun run() {
            savePosition()
            handler.postDelayed(this, POSITION_SAVE_MS)
        }
    }

    override fun onCreate() {
        super.onCreate()
        activeInstance = this
        val exo = ExoPlayer.Builder(this)
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
                    .build(),
                /* handleAudioFocus= */ true,
            )
            .setHandleAudioBecomingNoisy(true)
            .setSeekBackIncrementMs(SKIP_MS)
            .setSeekForwardIncrementMs(SKIP_MS)
            .build()
        player = exo
        exo.addListener(object : Player.Listener {
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying) {
                    handler.removeCallbacks(positionSaver)
                    handler.postDelayed(positionSaver, POSITION_SAVE_MS)
                } else {
                    handler.removeCallbacks(positionSaver)
                    savePosition()
                }
            }

            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                savePosition()
                currentBookId = mediaItem?.mediaId
                    ?.removePrefix(BOOK_PREFIX)
                    ?.takeIf { mediaItem.mediaId.startsWith(BOOK_PREFIX) }
            }

            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_ENDED) savePosition()
            }
        })

        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
        val sessionActivity = launchIntent?.let {
            PendingIntent.getActivity(
                this, 0, it,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
        }
        val builder = MediaLibrarySession.Builder(this, exo, LibraryCallback())
        if (sessionActivity != null) builder.setSessionActivity(sessionActivity)
        session = builder.build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? =
        session

    override fun onDestroy() {
        savePosition()
        handler.removeCallbacks(positionSaver)
        session?.release()
        session = null
        player?.release()
        player = null
        if (activeInstance === this) activeInstance = null
        super.onDestroy()
    }

    /** Called from the Capacitor plugin (main thread). */
    fun stopCarPlayback() {
        savePosition()
        player?.pause()
    }

    private fun savePosition() {
        val exo = player ?: return
        val bookId = currentBookId ?: return
        val durationSec = if (exo.duration == C.TIME_UNSET) 0.0 else exo.duration / 1000.0
        CarCatalog.saveCarPosition(
            this, bookId, exo.currentPosition / 1000.0, durationSec,
        )
    }

    // --- MediaItem construction -----------------------------------

    private fun browsableItem(id: String, title: String, subtitle: String = ""): MediaItem =
        MediaItem.Builder()
            .setMediaId(id)
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle(title)
                    .setSubtitle(subtitle.ifBlank { null })
                    .setIsBrowsable(true)
                    .setIsPlayable(false)
                    .setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_AUDIO_BOOKS)
                    .build()
            )
            .build()

    private fun bookItem(book: CarCatalog.Book): MediaItem =
        MediaItem.Builder()
            .setMediaId(BOOK_PREFIX + book.id)
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle(book.title)
                    .setArtist(book.author.ifBlank { null })
                    .setAlbumTitle(book.seriesPath.lastOrNull() ?: book.shelf)
                    .setIsBrowsable(false)
                    .setIsPlayable(true)
                    .setMediaType(MediaMetadata.MEDIA_TYPE_AUDIO_BOOK)
                    .build()
            )
            .build()

    /** Book item with the real file URI attached, ready to play. */
    private fun playableItem(book: CarCatalog.Book): MediaItem? {
        val file = CarCatalog.audioFileFor(this, book.id) ?: return null
        return bookItem(book).buildUpon()
            .setUri(Uri.fromFile(file))
            .build()
    }

    private fun folderId(path: List<String>) = FOLDER_PREFIX + path.joinToString(SEP)

    private fun childrenOf(parentId: String): List<MediaItem> {
        val books = CarCatalog.playableBooks(this)
        if (parentId == ROOT_ID) {
            val out = mutableListOf<MediaItem>()
            val continuing = books.filter { CarCatalog.resumePositionSec(this, it) > 30 }
            if (continuing.isNotEmpty()) {
                out += browsableItem(CONTINUE_ID, "Continue listening",
                    "${continuing.size} in progress")
            }
            // Top-level folders = shelf (Audiobooks / Local), unless
            // everything is one shelf, in which case go straight to
            // its series folders — one less tap in the car.
            val shelves = books.map { it.folderPath.first() }.distinct()
            if (shelves.size == 1) {
                out += folderChildren(books, listOf(shelves.first()))
            } else {
                for (shelf in shelves.sorted()) {
                    val count = books.count { it.folderPath.first() == shelf }
                    out += browsableItem(folderId(listOf(shelf)), shelf, "$count audiobooks")
                }
            }
            if (out.isEmpty()) {
                out += browsableItem("empty", "No downloaded audiobooks",
                    "Download audiobooks in ShelfSort first")
            }
            return out
        }
        if (parentId == CONTINUE_ID) {
            return books
                .filter { CarCatalog.resumePositionSec(this, it) > 30 }
                .sortedByDescending { it.updatedAt }
                .map { bookItem(it) }
        }
        if (parentId.startsWith(FOLDER_PREFIX)) {
            val path = parentId.removePrefix(FOLDER_PREFIX).split(SEP)
            return folderChildren(books, path)
        }
        return emptyList()
    }

    /** Subfolders + loose books directly under [path]. */
    private fun folderChildren(books: List<CarCatalog.Book>, path: List<String>): List<MediaItem> {
        val under = books.filter { it.folderPath.take(path.size) == path }
        val subfolders = under
            .filter { it.folderPath.size > path.size }
            .groupBy { it.folderPath[path.size] }
        val out = mutableListOf<MediaItem>()
        for ((name, inFolder) in subfolders.toSortedMap()) {
            out += browsableItem(folderId(path + name), name, "${inFolder.size} audiobooks")
        }
        out += under.filter { it.folderPath.size == path.size }.map { bookItem(it) }
        return out
    }

    private fun bookForMediaId(mediaId: String): CarCatalog.Book? {
        if (!mediaId.startsWith(BOOK_PREFIX)) return null
        val id = mediaId.removePrefix(BOOK_PREFIX)
        return CarCatalog.loadBooks(this).firstOrNull { it.id == id }
    }

    private inner class LibraryCallback : MediaLibrarySession.Callback {

        override fun onGetLibraryRoot(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<MediaItem>> =
            Futures.immediateFuture(
                LibraryResult.ofItem(browsableItem(ROOT_ID, "ShelfSort"), params)
            )

        override fun onGetChildren(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            parentId: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
            val all = childrenOf(parentId)
            val from = (page * pageSize).coerceIn(0, all.size)
            val to = (from + pageSize).coerceIn(from, all.size)
            return Futures.immediateFuture(
                LibraryResult.ofItemList(ImmutableList.copyOf(all.subList(from, to)), params)
            )
        }

        override fun onGetItem(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            mediaId: String,
        ): ListenableFuture<LibraryResult<MediaItem>> {
            val book = bookForMediaId(mediaId)
            return Futures.immediateFuture(
                if (book != null) LibraryResult.ofItem(bookItem(book), null)
                else LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE)
            )
        }

        override fun onSearch(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<Void>> {
            val results = searchBooks(query)
            session.notifySearchResultChanged(browser, query, results.size, params)
            return Futures.immediateFuture(LibraryResult.ofVoid(params))
        }

        override fun onGetSearchResult(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
            val all = searchBooks(query).map { bookItem(it) }
            val from = (page * pageSize).coerceIn(0, all.size)
            val to = (from + pageSize).coerceIn(from, all.size)
            return Futures.immediateFuture(
                LibraryResult.ofItemList(ImmutableList.copyOf(all.subList(from, to)), params)
            )
        }

        private fun searchBooks(query: String): List<CarCatalog.Book> {
            val q = query.trim().lowercase()
            if (q.isBlank()) return emptyList()
            return CarCatalog.playableBooks(this@ShelfSortAutoService).filter {
                it.title.lowercase().contains(q) ||
                    it.author.lowercase().contains(q) ||
                    it.seriesPath.any { seg -> seg.lowercase().contains(q) }
            }
        }

        override fun onAddMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
        ): ListenableFuture<MutableList<MediaItem>> {
            val resolved = mediaItems.mapNotNull { item ->
                bookForMediaId(item.mediaId)?.let { playableItem(it) }
            }.toMutableList()
            return Futures.immediateFuture(resolved)
        }

        override fun onSetMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
            startIndex: Int,
            startPositionMs: Long,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val resolved = mediaItems.mapNotNull { item ->
                bookForMediaId(item.mediaId)?.let { playableItem(it) }
            }
            // Resume where Casey left off unless the controller
            // asked for a specific nonzero position.
            var resumeMs = startPositionMs
            if (resumeMs == C.TIME_UNSET || resumeMs <= 0) {
                val first = resolved.getOrNull(startIndex.coerceAtLeast(0))
                val book = first?.let { bookForMediaId(it.mediaId) }
                resumeMs = book?.let {
                    (CarCatalog.resumePositionSec(this@ShelfSortAutoService, it) * 1000).toLong()
                } ?: 0L
            }
            return Futures.immediateFuture(
                MediaSession.MediaItemsWithStartPosition(
                    resolved, startIndex.coerceAtLeast(0), resumeMs,
                )
            )
        }

        override fun onPlaybackResumption(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            isForPlayback: Boolean,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val lastId = CarCatalog.lastPlayedId(this@ShelfSortAutoService)
            val book = lastId?.let { id ->
                CarCatalog.loadBooks(this@ShelfSortAutoService).firstOrNull { it.id == id }
            }
            val item = book?.let { playableItem(it) }
            return if (book != null && item != null) {
                Futures.immediateFuture(
                    MediaSession.MediaItemsWithStartPosition(
                        listOf(item), 0,
                        (CarCatalog.resumePositionSec(this@ShelfSortAutoService, book) * 1000).toLong(),
                    )
                )
            } else {
                Futures.immediateFuture(
                    MediaSession.MediaItemsWithStartPosition(emptyList(), 0, 0L)
                )
            }
        }
    }
}
