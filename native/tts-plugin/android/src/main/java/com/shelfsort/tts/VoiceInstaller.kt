package com.shelfsort.tts

import android.os.Process
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CancellationException

/**
 * Extracts a sherpa-onnx Piper voice tarball (.tar.bz2, ~64MB) into
 * the voice store:
 *   <voiceRoot>/<voiceId>/{*.onnx, tokens.txt, espeak-ng-data/...}
 *
 * Since 2026-12-14 install() is the primary path: native streaming
 * download to disk + extract. Earlier JS stacks failed on device
 * (thenable-proxy hang, WebView fetch CORS, CapacitorHttp whole-body
 * 64MB base64 bridge transfer never completing); streaming avoids
 * the JS bridge entirely. installFromTarball() remains for a
 * pre-downloaded tarball; JS no longer writes one.
 *
 * Safety: extraction goes to a staging dir and is renamed into place
 * only after validation (model + tokens + espeak-ng-data present), so
 * a failed/interrupted download never leaves a half-installed voice
 * that listInstalled would report. Tar entries are path-checked
 * against zip-slip. The tarball's single top-level folder
 * (vits-piper-<voice>/) is stripped.
 *
 * Progress phases: "connecting", "download" (received/total bytes,
 * throttled ~5/sec), "extract" (received = extracted bytes,
 * throttled ~5/sec, counted per chunk as written — see extract()).
 */
object VoiceInstaller {

    // Cancel state is a set. It is cleared only by the plugin when an
    // install method is entered (clearCancel, before queueing) and by
    // the installing thread in finally — never at install() start,
    // which erased a queued cancel and killed Cancel (2026-12-14).
    private val cancelledVoiceIds =
        java.util.Collections.newSetFromMap(java.util.concurrent.ConcurrentHashMap<String, Boolean>())
    private val connectionLock = Any()
    private var activeConnection: HttpURLConnection? = null
    private var activeVoiceId: String? = null

    /** Abort an in-flight (or queued) install for [voiceId]. */
    fun cancel(voiceId: String) {
        cancelledVoiceIds.add(voiceId)
        val conn = synchronized(connectionLock) {
            if (activeVoiceId == voiceId) activeConnection else null
        }
        // disconnect() from another thread: best effort — a blocked
        // connect/read may still take until its timeout. The JS side
        // no longer waits on this call to reset its UI.
        try { conn?.disconnect() } catch (_: Exception) { }
    }

    /**
     * Drop any stale cancel flag for [voiceId]. Called by the plugin
     * synchronously when an install method is entered, before the
     * work is queued: a cancel issued during the JS download phase
     * (no native install running to clear it in finally) must not
     * poison the next attempt, while a cancel after this point —
     * queued or running — still lands.
     */
    fun clearCancel(voiceId: String) {
        cancelledVoiceIds.remove(voiceId)
    }

    private fun checkCancelled(voiceId: String) {
        if (cancelledVoiceIds.contains(voiceId)) {
            throw CancellationException("Download cancelled")
        }
    }

    /** Register [conn] as active; if already cancelled, kill it now.
     *  Closes the race where cancel() ran before a connection existed
     *  and its disconnect() therefore missed. */
    private fun registerConnection(voiceId: String, conn: HttpURLConnection) {
        val alreadyCancelled = synchronized(connectionLock) {
            activeConnection = conn
            activeVoiceId = voiceId
            cancelledVoiceIds.contains(voiceId)
        }
        if (alreadyCancelled) {
            try { conn.disconnect() } catch (_: Exception) { }
            throw CancellationException("Download cancelled")
        }
    }

    private fun unregisterConnection(conn: HttpURLConnection) {
        synchronized(connectionLock) {
            if (activeConnection === conn) {
                activeConnection = null
                activeVoiceId = null
            }
        }
    }

    /**
     * @return total installed size in bytes
     * @param onProgress (phase, receivedBytes, totalBytes); phase is
     *        "connecting", then "download", then "extract".
     *        Throttled to ~5/sec during transfer.
     */
    fun install(
        url: String,
        voiceRoot: File,
        voiceId: String,
        onProgress: (phase: String, received: Long, total: Long) -> Unit,
    ): Long {
        voiceRoot.mkdirs()
        val tarball = File(voiceRoot, ".tmp-$voiceId.tar.bz2")
        try {
            // Inside try so finally clears a queued-cancel flag;
            // otherwise every later retry would self-cancel.
            checkCancelled(voiceId)
            download(url, tarball, voiceId, onProgress)
            return installFromTarball(voiceRoot, voiceId, onProgress)
        } finally {
            tarball.delete()
            cancelledVoiceIds.remove(voiceId)
        }
    }

    /**
     * Extract + validate + rename a tarball JS already downloaded to
     * <voiceRoot>/.tmp-<voiceId>.tar.bz2. The tarball is always
     * deleted (finally), success or failure, so a partial/corrupt
     * download never lingers to be mistaken for a fresh one.
     *
     * @return total installed size in bytes
     * @param onProgress (phase, receivedBytes, totalBytes); phase is
     *        "extract", received = extracted bytes, total unknown = 0.
     */
    fun installFromTarball(
        voiceRoot: File,
        voiceId: String,
        onProgress: (phase: String, received: Long, total: Long) -> Unit,
    ): Long {
        voiceRoot.mkdirs()
        val tarball = File(voiceRoot, ".tmp-$voiceId.tar.bz2")
        val staging = File(voiceRoot, ".staging-$voiceId")
        val dest = File(voiceRoot, voiceId)
        try {
            checkCancelled(voiceId)
            check(tarball.isFile && tarball.length() > 0) {
                "Voice tarball missing or empty: ${tarball.absolutePath} " +
                    "(download did not write it)"
            }
            staging.deleteRecursively()
            staging.mkdirs()
            extract(tarball, staging, voiceId, onProgress)
            validate(staging, voiceId)
            dest.deleteRecursively()
            check(staging.renameTo(dest)) { "Could not move voice $voiceId into place" }
            return dest.walkTopDown().filter { it.isFile }.sumOf { it.length() }
        } finally {
            tarball.delete()
            staging.deleteRecursively()
            cancelledVoiceIds.remove(voiceId)
        }
    }

    private fun download(
        url: String,
        dest: File,
        voiceId: String,
        onProgress: (String, Long, Long) -> Unit,
    ) {
        onProgress("connecting", 0, 0)
        var current = url
        var redirects = 0
        while (true) {
            checkCancelled(voiceId)
            val conn = URL(current).openConnection() as HttpURLConnection
            try {
                registerConnection(voiceId, conn)
                conn.instanceFollowRedirects = false
                conn.connectTimeout = 15_000
                // Stall timeout: 20s without a byte aborts. No silent
                // retry — it doubled the "Connecting…" hang Casey saw;
                // the JS guard deadlines at 30s stall and offers tap-retry.
                conn.readTimeout = 20_000
                conn.setRequestProperty("User-Agent", "ShelfSort-TTS")
                conn.setRequestProperty("Accept-Encoding", "identity")
                val code = conn.responseCode
                if (code in 300..399) {
                    val location = conn.getHeaderField("Location")
                        ?: throw IllegalStateException("Redirect without Location from $current")
                    check(++redirects <= 5) { "Too many redirects downloading voice" }
                    current = URL(URL(current), location).toString()
                    onProgress("connecting", 0, 0)
                    continue
                }
                check(code == HttpURLConnection.HTTP_OK) {
                    "Voice download failed: HTTP $code from $current"
                }
                val total = conn.contentLengthLong
                var received = 0L
                var lastReport = 0L
                onProgress("download", 0, total)
                conn.inputStream.use { input ->
                    FileOutputStream(dest).use { out ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            checkCancelled(voiceId)
                            val read = input.read(buffer)
                            if (read < 0) break
                            out.write(buffer, 0, read)
                            received += read
                            val now = System.currentTimeMillis()
                            if (now - lastReport >= 200) {
                                lastReport = now
                                onProgress("download", received, total)
                            }
                        }
                    }
                }
                checkCancelled(voiceId)
                if (total > 0 && received != total) {
                    throw IOException(
                        "Voice download incomplete: $received of $total bytes",
                    )
                }
                onProgress("download", received, if (total > 0) total else received)
                return
            } finally {
                try { conn.disconnect() } catch (_: Exception) { }
                unregisterConnection(conn)
            }
        }
    }

    private fun extract(
        tarball: File,
        staging: File,
        voiceId: String,
        onProgress: (String, Long, Long) -> Unit,
    ) {
        onProgress("extract", 0, 0)
        val stagingCanonical = staging.canonicalPath
        var extracted = 0L
        var lastReport = 0L
        // Extract speed (device: ~3min for ~64MB, 2026-12-14):
        // bzip2 decode is single-threaded pure-Java (commons-compress)
        // and is the floor — no buffer trick changes that. What we
        // CAN remove: the old stack put an 8KB BufferedInputStream
        // between bzip2 and tar and wrote output unbuffered in 64KB
        // chunks. Now: 256KB buffered compressed input under bzip2,
        // no extra copy layer above it, 256KB copy buffer reused for
        // every entry, 256KB buffered output. Extract thread also
        // runs at foreground priority so Android background CPU
        // throttling doesn't stretch the decode; restored after.
        val buf = ByteArray(256 * 1024)
        Process.setThreadPriority(Process.THREAD_PRIORITY_FOREGROUND)
        try {
        TarArchiveInputStream(
            BZip2CompressorInputStream(
                BufferedInputStream(FileInputStream(tarball), 256 * 1024),
            ),
        ).use { tar ->
            var entry = tar.nextEntry
            while (entry != null) {
                checkCancelled(voiceId)
                // Strip the tarball's top-level folder
                // (vits-piper-en_US-amy-medium/... -> ...).
                val name = entry.name.trimStart('/')
                val relative = name.substringAfter('/', "")
                if (relative.isNotEmpty()) {
                    val outFile = File(staging, relative)
                    check(outFile.canonicalPath.startsWith(stagingCanonical)) {
                        "Unsafe path in voice tarball: ${entry.name}"
                    }
                    if (entry.isDirectory) {
                        outFile.mkdirs()
                    } else {
                        outFile.parentFile?.mkdirs()
                        BufferedOutputStream(FileOutputStream(outFile), 256 * 1024).use { out ->
                            while (true) {
                                // Cancel lands mid-extract too: checked
                                // every chunk, not just per entry.
                                checkCancelled(voiceId)
                                val read = tar.read(buf)
                                if (read < 0) break
                                out.write(buf, 0, read)
                                // Count + report per chunk, NOT per
                                // finished file: the Piper tarball is
                                // one ~60MB .onnx and bzip2-decompressing
                                // it takes >30s, so crediting
                                // entry.size only after the whole file
                                // emitted zero progress and tripped the
                                // JS extract-stall guard on device
                                // (2026-12-14). Throttled ~5/sec like
                                // download.
                                extracted += read
                                val now = System.currentTimeMillis()
                                if (now - lastReport >= 200) {
                                    lastReport = now
                                    onProgress("extract", extracted, 0)
                                }
                            }
                        }
                    }
                }
                entry = tar.nextEntry
            }
        }
        } finally {
            Process.setThreadPriority(Process.THREAD_PRIORITY_DEFAULT)
        }
        onProgress("extract", extracted, extracted)
    }

    private fun validate(dir: File, voiceId: String) {
        val model = dir.listFiles()?.firstOrNull { it.isFile && it.name.endsWith(".onnx") }
        check(model != null) { "Voice $voiceId tarball has no .onnx model" }
        check(File(dir, "tokens.txt").isFile) { "Voice $voiceId tarball has no tokens.txt" }
        check(File(dir, "espeak-ng-data").isDirectory) {
            "Voice $voiceId tarball has no espeak-ng-data/"
        }
    }
}
