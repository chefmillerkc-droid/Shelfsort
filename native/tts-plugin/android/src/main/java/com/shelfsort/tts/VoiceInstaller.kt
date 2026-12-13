package com.shelfsort.tts

import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Downloads a sherpa-onnx Piper voice tarball (.tar.bz2, ~64MB) and
 * extracts it into the voice store:
 *   <voiceRoot>/<voiceId>/{*.onnx, tokens.txt, espeak-ng-data/...}
 *
 * Native (not JS) because Android/JS have no bzip2 decoder and pushing
 * ~85MB of base64 through the Capacitor bridge risks OOM. Apache
 * Commons Compress provides pure-Java tar+bzip2.
 *
 * Safety: extraction goes to a staging dir and is renamed into place
 * only after validation (model + tokens + espeak-ng-data present), so
 * a failed/interrupted download never leaves a half-installed voice
 * that listInstalled would report. Tar entries are path-checked
 * against zip-slip. The tarball's single top-level folder
 * (vits-piper-<voice>/) is stripped.
 */
object VoiceInstaller {

    /**
     * @return total installed size in bytes
     * @param onProgress (phase, receivedBytes, totalBytes); phase is
     *        "download" then "extract". Throttled to ~5/sec.
     */
    fun install(
        url: String,
        voiceRoot: File,
        voiceId: String,
        onProgress: (phase: String, received: Long, total: Long) -> Unit,
    ): Long {
        voiceRoot.mkdirs()
        val tarball = File(voiceRoot, ".tmp-$voiceId.tar.bz2")
        val staging = File(voiceRoot, ".staging-$voiceId")
        val dest = File(voiceRoot, voiceId)
        try {
            download(url, tarball, onProgress)
            staging.deleteRecursively()
            staging.mkdirs()
            extract(tarball, staging, onProgress)
            validate(staging, voiceId)
            dest.deleteRecursively()
            check(staging.renameTo(dest)) { "Could not move voice $voiceId into place" }
            return dest.walkTopDown().filter { it.isFile }.sumOf { it.length() }
        } finally {
            tarball.delete()
            staging.deleteRecursively()
        }
    }

    private fun download(
        url: String,
        dest: File,
        onProgress: (String, Long, Long) -> Unit,
    ) {
        var current = url
        var redirects = 0
        while (true) {
            val conn = URL(current).openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 30_000
            conn.readTimeout = 60_000
            conn.setRequestProperty("User-Agent", "ShelfSort-TTS")
            val code = conn.responseCode
            if (code in 300..399) {
                val location = conn.getHeaderField("Location")
                    ?: throw IllegalStateException("Redirect without Location from $current")
                conn.disconnect()
                check(++redirects <= 5) { "Too many redirects downloading voice" }
                current = URL(URL(current), location).toString()
                continue
            }
            check(code == HttpURLConnection.HTTP_OK) {
                "Voice download failed: HTTP $code from $current"
            }
            val total = conn.contentLengthLong
            var received = 0L
            var lastReport = 0L
            conn.inputStream.use { input ->
                FileOutputStream(dest).use { out ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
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
            onProgress("download", received, if (total > 0) total else received)
            return
        }
    }

    private fun extract(
        tarball: File,
        staging: File,
        onProgress: (String, Long, Long) -> Unit,
    ) {
        val stagingCanonical = staging.canonicalPath
        var extracted = 0L
        var lastReport = 0L
        TarArchiveInputStream(
            BufferedInputStream(BZip2CompressorInputStream(FileInputStream(tarball))),
        ).use { tar ->
            var entry = tar.nextEntry
            while (entry != null) {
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
                        FileOutputStream(outFile).use { out -> tar.copyTo(out) }
                        extracted += entry.size
                        val now = System.currentTimeMillis()
                        if (now - lastReport >= 200) {
                            lastReport = now
                            onProgress("extract", extracted, 0)
                        }
                    }
                }
                entry = tar.nextEntry
            }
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
