package com.shelfsort.tts

import android.content.Intent
import android.os.Build
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig
import org.json.JSONArray
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors

/**
 * ShelfSortTts — offline neural TTS (Piper VITS via sherpa-onnx).
 *
 * JS contract (src/lib/tts.js):
 *   getInfo()                          -> {available, engine}
 *   listInstalled()                    -> {voices:[{id,sizeBytes}]}
 *   installVoiceTarball({voiceId})     -> {voiceId,sizeBytes}
 *        Extracts filesDir/tts-voices/.tmp-<voiceId>.tar.bz2, which
 *        JS fetch + Capacitor Filesystem downloaded/wrote (the
 *        native HttpURLConnection download never connected on
 *        Casey's phone, build #36). Emits 'downloadProgress' events
 *        {voiceId,phase:'extract',receivedBytes,totalBytes,fraction}
 *        and rejects "<exception class>: <message>".
 *   installVoice({voiceId,url})        -> {voiceId,sizeBytes}
 *        Legacy native download+extract. Retained, but JS never
 *        calls it — no silent fallback masking the fetch error.
 *   deleteVoice({voiceId})             -> {}
 *   loadVoice({voiceId})               -> {voiceId,sampleRate}
 *   synthesize({text,voiceId,speed})   -> {uri,durationMs,sampleRate}
 *        uri is an absolute WAV file path in cacheDir; pass to play().
 *   play({uri,pitch})                  -> {} (resolves when playback
 *        STARTS; completion arrives as 'playbackEnded' /
 *        'playbackError' events so JS can prefetch the next sentence)
 *   pausePlayback() / resumePlayback() / stop() -> {}
 *
 * Synthesis uses OfflineTts.generate() (whole-sentence samples), NOT
 * generateWithCallback: the Kotlin-lambda JNI callback path is a known
 * crash risk and sentence-at-a-time latency is fine with JS prefetch.
 * Pitch is applied at playback via MediaPlayer PlaybackParams (Piper
 * has no pitch knob); speed is a synthesis parameter.
 *
 * Voices live in filesDir/tts-voices/<voiceId>/ — deliberately outside
 * the 1.5GB book cache so book eviction never deletes a voice.
 */
@CapacitorPlugin(name = "ShelfSortTts")
class ShelfSortTtsPlugin : Plugin() {

    // Synthesis is CPU-heavy and OfflineTts is not thread-safe: one
    // dedicated thread. Downloads/extracts get their own thread so a
    // voice install never blocks speech.
    private val synthExecutor = Executors.newSingleThreadExecutor()
    private val ioExecutor = Executors.newSingleThreadExecutor()
    // Downloads get a cached pool, NOT the single io thread: a wedged
    // install must not queue listInstalled/delete/retry behind it
    // (Casey: stuck Connecting + dead Cancel, 2026-12-14).
    private val downloadExecutor = Executors.newCachedThreadPool()
    private val installingVoiceIds =
        java.util.Collections.newSetFromMap(java.util.concurrent.ConcurrentHashMap<String, Boolean>())

    @Volatile private var tts: OfflineTts? = null
    @Volatile private var loadedVoiceId: String? = null

    override fun load() {
        TtsPlaybackService.listener = object : TtsPlaybackService.Listener {
            override fun onEnded() {
                notifyListeners("playbackEnded", JSObject())
            }
            override fun onError(message: String) {
                val data = JSObject()
                data.put("message", message)
                notifyListeners("playbackError", data)
            }
        }
    }

    override fun handleOnDestroy() {
        sendServiceAction(TtsPlaybackService.ACTION_STOP)
        synthExecutor.execute { unloadVoice() }
        super.handleOnDestroy()
    }

    // -- helpers -------------------------------------------------------

    private fun voiceRoot(): File = File(context.filesDir, "tts-voices")

    private fun voiceDir(voiceId: String): File {
        require(voiceId.matches(Regex("[A-Za-z0-9_.-]+"))) { "Bad voice id: $voiceId" }
        return File(voiceRoot(), voiceId)
    }

    private fun modelFile(dir: File): File? =
        dir.listFiles()?.firstOrNull { it.isFile && it.name.endsWith(".onnx") }

    private fun isInstalled(dir: File): Boolean =
        dir.isDirectory && modelFile(dir) != null &&
            File(dir, "tokens.txt").isFile &&
            File(dir, "espeak-ng-data").isDirectory

    private fun dirSize(dir: File): Long =
        dir.walkTopDown().filter { it.isFile }.sumOf { it.length() }

    private fun sendServiceAction(action: String, uri: String? = null, pitch: Float = 1f) {
        val intent = Intent(context, TtsPlaybackService::class.java).apply {
            this.action = action
            if (uri != null) putExtra(TtsPlaybackService.EXTRA_URI, uri)
            putExtra(TtsPlaybackService.EXTRA_PITCH, pitch)
        }
        if (action == TtsPlaybackService.ACTION_PLAY &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
        ) {
            context.startForegroundService(intent)
        } else {
            // PAUSE/RESUME/STOP target the already-running service;
            // startService on a stopped service just creates it and the
            // action is a no-op there.
            context.startService(intent)
        }
    }

    /** Must run on synthExecutor. */
    private fun ensureVoiceLoaded(voiceId: String): OfflineTts {
        val existing = tts
        if (existing != null && loadedVoiceId == voiceId) return existing
        unloadVoice()
        val dir = voiceDir(voiceId)
        val model = modelFile(dir)
            ?: throw IllegalStateException("Voice $voiceId is not downloaded")
        val tokens = File(dir, "tokens.txt")
        val dataDir = File(dir, "espeak-ng-data")
        require(tokens.isFile && dataDir.isDirectory) {
            "Voice $voiceId is incomplete (missing tokens.txt or espeak-ng-data)"
        }
        val config = OfflineTtsConfig(
            model = OfflineTtsModelConfig(
                vits = OfflineTtsVitsModelConfig(
                    model = model.absolutePath,
                    tokens = tokens.absolutePath,
                    dataDir = dataDir.absolutePath,
                ),
                numThreads = 2,
                debug = false,
                provider = "cpu",
            ),
        )
        val created = OfflineTts(assetManager = null, config = config)
        tts = created
        loadedVoiceId = voiceId
        return created
    }

    /** Must run on synthExecutor. */
    private fun unloadVoice() {
        try { tts?.free() } catch (_: Exception) { /* native already gone */ }
        tts = null
        loadedVoiceId = null
    }

    private fun notifyInstallProgress(
        voiceId: String, phase: String, received: Long, total: Long,
    ) {
        val data = JSObject()
        data.put("voiceId", voiceId)
        data.put("phase", phase)
        data.put("receivedBytes", received)
        data.put("totalBytes", total)
        data.put(
            "fraction",
            // -1 = indeterminate (connecting/extracting):
            // JS shows the phase label instead of a fake 0%.
            if (phase == "download" && total > 0) {
                received.toDouble() / total.toDouble()
            } else -1.0,
        )
        notifyListeners("downloadProgress", data)
    }

    // -- plugin methods ------------------------------------------------

    @PluginMethod
    fun getInfo(call: PluginCall) {
        val ret = JSObject()
        ret.put("available", true)
        ret.put("engine", "sherpa-onnx/piper")
        call.resolve(ret)
    }

    @PluginMethod
    fun listInstalled(call: PluginCall) {
        ioExecutor.execute {
            try {
                val voices = JSONArray()
                voiceRoot().listFiles()
                    ?.filter { isInstalled(it) }
                    ?.sortedBy { it.name }
                    ?.forEach { dir ->
                        val entry = JSObject()
                        entry.put("id", dir.name)
                        entry.put("sizeBytes", dirSize(dir))
                        voices.put(entry)
                    }
                val ret = JSObject()
                ret.put("voices", voices)
                call.resolve(ret)
            } catch (e: Exception) {
                call.reject(e.message ?: "listInstalled failed", e)
            }
        }
    }

    @PluginMethod
    fun installVoiceTarball(call: PluginCall) {
        val voiceId = call.getString("voiceId")
        if (voiceId.isNullOrEmpty()) {
            call.reject("installVoiceTarball needs voiceId")
            return
        }
        if (!installingVoiceIds.add(voiceId)) {
            call.reject(
                "java.lang.IllegalStateException: " +
                    "Voice $voiceId is already installing",
            )
            return
        }
        // Drop a stale cancel from the JS download phase before
        // queueing; a cancel from here on (queued or running) lands.
        VoiceInstaller.clearCancel(voiceId)
        downloadExecutor.execute {
            try {
                val dest = voiceDir(voiceId)
                if (isInstalled(dest)) {
                    // Already installed: drop the redundant tarball.
                    File(voiceRoot(), ".tmp-$voiceId.tar.bz2").delete()
                    val ret = JSObject()
                    ret.put("voiceId", voiceId)
                    ret.put("sizeBytes", dirSize(dest))
                    call.resolve(ret)
                    return@execute
                }
                val size = VoiceInstaller.installFromTarball(
                    voiceRoot(), voiceId,
                ) { phase, received, total ->
                    notifyInstallProgress(voiceId, phase, received, total)
                }
                val ret = JSObject()
                ret.put("voiceId", voiceId)
                ret.put("sizeBytes", size)
                call.resolve(ret)
            } catch (e: Exception) {
                // Exception class + message, always: a bare message
                // (or none) is what made build #36 undiagnosable.
                call.reject("${e.javaClass.name}: ${e.message ?: "no message"}", e)
            } finally {
                installingVoiceIds.remove(voiceId)
            }
        }
    }

    @PluginMethod
    fun installVoice(call: PluginCall) {
        val voiceId = call.getString("voiceId")
        val url = call.getString("url")
        if (voiceId.isNullOrEmpty() || url.isNullOrEmpty()) {
            call.reject("installVoice needs voiceId and url")
            return
        }
        if (!installingVoiceIds.add(voiceId)) {
            call.reject(
                "java.lang.IllegalStateException: " +
                    "Voice $voiceId is already downloading",
            )
            return
        }
        VoiceInstaller.clearCancel(voiceId)
        downloadExecutor.execute {
            try {
                val dest = voiceDir(voiceId)
                if (isInstalled(dest)) {
                    val ret = JSObject()
                    ret.put("voiceId", voiceId)
                    ret.put("sizeBytes", dirSize(dest))
                    call.resolve(ret)
                    return@execute
                }
                val size = VoiceInstaller.install(url, voiceRoot(), voiceId) { phase, received, total ->
                    notifyInstallProgress(voiceId, phase, received, total)
                }
                val ret = JSObject()
                ret.put("voiceId", voiceId)
                ret.put("sizeBytes", size)
                call.resolve(ret)
            } catch (e: Exception) {
                call.reject("${e.javaClass.name}: ${e.message ?: "no message"}", e)
            } finally {
                installingVoiceIds.remove(voiceId)
            }
        }
    }

    @PluginMethod
    fun cancelInstallVoice(call: PluginCall) {
        val voiceId = call.getString("voiceId")
        if (voiceId.isNullOrEmpty()) {
            call.reject("cancelInstallVoice needs voiceId")
            return
        }
        VoiceInstaller.cancel(voiceId)
        call.resolve()
    }

    @PluginMethod
    fun deleteVoice(call: PluginCall) {
        val voiceId = call.getString("voiceId")
        if (voiceId.isNullOrEmpty()) {
            call.reject("deleteVoice needs voiceId")
            return
        }
        ioExecutor.execute {
            try {
                if (loadedVoiceId == voiceId) {
                    // Unload on the synth thread before deleting files.
                    synthExecutor.submit { unloadVoice() }.get()
                }
                voiceDir(voiceId).deleteRecursively()
                call.resolve()
            } catch (e: Exception) {
                call.reject(e.message ?: "deleteVoice failed", e)
            }
        }
    }

    @PluginMethod
    fun loadVoice(call: PluginCall) {
        val voiceId = call.getString("voiceId")
        if (voiceId.isNullOrEmpty()) {
            call.reject("loadVoice needs voiceId")
            return
        }
        synthExecutor.execute {
            try {
                val engine = ensureVoiceLoaded(voiceId)
                val ret = JSObject()
                ret.put("voiceId", voiceId)
                ret.put("sampleRate", engine.sampleRate())
                call.resolve(ret)
            } catch (e: Exception) {
                call.reject(e.message ?: "loadVoice failed", e)
            }
        }
    }

    @PluginMethod
    fun synthesize(call: PluginCall) {
        val text = call.getString("text")?.trim()
        val voiceId = call.getString("voiceId")
        val speed = (call.getFloat("speed") ?: 1f).coerceIn(0.5f, 2.5f)
        if (text.isNullOrEmpty() || voiceId.isNullOrEmpty()) {
            call.reject("synthesize needs text and voiceId")
            return
        }
        synthExecutor.execute {
            try {
                val engine = ensureVoiceLoaded(voiceId)
                val audio = engine.generate(text = text, sid = 0, speed = speed)
                val wav = writeWav(audio.samples, audio.sampleRate)
                val ret = JSObject()
                ret.put("uri", wav.absolutePath)
                ret.put("sampleRate", audio.sampleRate)
                ret.put(
                    "durationMs",
                    if (audio.sampleRate > 0) {
                        audio.samples.size * 1000L / audio.sampleRate
                    } else 0L,
                )
                call.resolve(ret)
            } catch (e: Exception) {
                call.reject(e.message ?: "Synthesis failed", e)
            }
        }
    }

    @PluginMethod
    fun play(call: PluginCall) {
        val uri = call.getString("uri")
        if (uri.isNullOrEmpty()) {
            call.reject("play needs uri")
            return
        }
        val pitch = (call.getFloat("pitch") ?: 1f).coerceIn(0.5f, 1.5f)
        try {
            sendServiceAction(TtsPlaybackService.ACTION_PLAY, uri, pitch)
            call.resolve()
        } catch (e: Exception) {
            call.reject(e.message ?: "Playback failed to start", e)
        }
    }

    @PluginMethod
    fun pausePlayback(call: PluginCall) {
        sendServiceAction(TtsPlaybackService.ACTION_PAUSE)
        call.resolve()
    }

    @PluginMethod
    fun resumePlayback(call: PluginCall) {
        sendServiceAction(TtsPlaybackService.ACTION_RESUME)
        call.resolve()
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        sendServiceAction(TtsPlaybackService.ACTION_STOP)
        call.resolve()
    }

    // -- WAV writing ---------------------------------------------------
    // Sentence clips are small (a few hundred KB); cacheDir, pruned to
    // the newest 40 so a long listening session cannot bloat storage.

    private fun writeWav(samples: FloatArray, sampleRate: Int): File {
        val dir = File(context.cacheDir, "tts-audio").apply { mkdirs() }
        dir.listFiles()
            ?.sortedByDescending { it.lastModified() }
            ?.drop(40)
            ?.forEach { it.delete() }
        val file = File(dir, "clip-${System.nanoTime()}.wav")
        val pcm = ByteBuffer.allocate(samples.size * 2).order(ByteOrder.LITTLE_ENDIAN)
        for (s in samples) {
            val v = (s.coerceIn(-1f, 1f) * 32767f).toInt()
            pcm.putShort(v.toShort())
        }
        FileOutputStream(file).use { out ->
            out.write(wavHeader(pcm.array().size, sampleRate))
            out.write(pcm.array())
        }
        return file
    }

    private fun wavHeader(dataBytes: Int, sampleRate: Int): ByteArray {
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
        header.put("RIFF".toByteArray(Charsets.US_ASCII))
        header.putInt(36 + dataBytes)
        header.put("WAVE".toByteArray(Charsets.US_ASCII))
        header.put("fmt ".toByteArray(Charsets.US_ASCII))
        header.putInt(16) // PCM fmt chunk size
        header.putShort(1) // PCM
        header.putShort(1) // mono
        header.putInt(sampleRate)
        header.putInt(sampleRate * 2) // byte rate (16-bit mono)
        header.putShort(2) // block align
        header.putShort(16) // bits per sample
        header.put("data".toByteArray(Charsets.US_ASCII))
        header.putInt(dataBytes)
        return header.array()
    }
}
