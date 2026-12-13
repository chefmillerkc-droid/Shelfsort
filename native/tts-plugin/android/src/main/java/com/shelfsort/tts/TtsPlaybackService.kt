package com.shelfsort.tts

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.MediaMetadata
import android.media.MediaPlayer
import android.media.PlaybackParams
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager

/**
 * Foreground playback service for TTS sentence clips.
 *
 * Why a service (not JS <audio> / a bare MediaPlayer in the plugin):
 * Casey wants screen-off listening. A mediaPlayback foreground service
 * + MediaSession keeps Android from killing playback when the screen
 * locks or the app is backgrounded, and gives lock-screen controls.
 * Synthesis stays in the plugin; this service only plays WAV clips
 * one at a time and reports completion back through [listener].
 *
 * The service stays in the foreground between sentences (notification
 * does not flicker) and stops itself after 60s idle or on ACTION_STOP.
 *
 * Manifest needs live in this module's AndroidManifest.xml (merged by
 * Gradle): FOREGROUND_SERVICE, FOREGROUND_SERVICE_MEDIA_PLAYBACK,
 * WAKE_LOCK, POST_NOTIFICATIONS (declared; runtime request is the
 * app's job — playback works without it, the notification may not).
 */
class TtsPlaybackService : Service() {

    interface Listener {
        fun onEnded()
        fun onError(message: String)
    }

    companion object {
        const val ACTION_PLAY = "com.shelfsort.tts.PLAY"
        const val ACTION_PAUSE = "com.shelfsort.tts.PAUSE"
        const val ACTION_RESUME = "com.shelfsort.tts.RESUME"
        const val ACTION_STOP = "com.shelfsort.tts.STOP"
        const val EXTRA_URI = "uri"
        const val EXTRA_PITCH = "pitch"
        private const val CHANNEL_ID = "shelfsort-tts"
        private const val NOTIFICATION_ID = 4207
        private const val IDLE_STOP_MS = 60_000L

        @Volatile var listener: Listener? = null
    }

    private var player: MediaPlayer? = null
    private var session: MediaSession? = null
    private var paused = false
    private val handler = Handler(Looper.getMainLooper())
    private val idleStop = Runnable { stopEverything() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
        session = MediaSession(this, "ShelfSortTts").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPause() = pausePlayback()
                override fun onPlay() = resumePlayback()
                override fun onStop() = stopEverything()
            })
            setMetadata(
                MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, "ShelfSort — reading aloud")
                    .build(),
            )
            isActive = true
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PLAY -> {
                val uri = intent.getStringExtra(EXTRA_URI)
                val pitch = intent.getFloatExtra(EXTRA_PITCH, 1f)
                if (uri.isNullOrEmpty()) {
                    listener?.onError("play: missing uri")
                } else {
                    startForegroundWithNotification()
                    playClip(uri, pitch)
                }
            }
            ACTION_PAUSE -> pausePlayback()
            ACTION_RESUME -> resumePlayback()
            ACTION_STOP -> stopEverything()
            else -> {
                // Started with no action (e.g. PAUSE against a dead
                // service): nothing to do, don't linger.
                if (player == null) stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    private fun playClip(uri: String, pitch: Float) {
        handler.removeCallbacks(idleStop)
        releasePlayer()
        paused = false
        try {
            val mp = MediaPlayer()
            mp.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            // Keep the CPU awake for the clip with the screen off.
            mp.setWakeMode(applicationContext, PowerManager.PARTIAL_WAKE_LOCK)
            mp.setDataSource(uri)
            mp.setOnPreparedListener { prepared ->
                try {
                    if (pitch != 1f) {
                        prepared.playbackParams = PlaybackParams()
                            .setSpeed(1f)
                            .setPitch(pitch.coerceIn(0.5f, 1.5f))
                    }
                } catch (_: Exception) {
                    // Pitch unsupported on this device/build: play at
                    // natural pitch rather than failing the sentence.
                }
                prepared.start()
                updateSessionState(PlaybackState.STATE_PLAYING)
            }
            mp.setOnCompletionListener {
                releasePlayer()
                updateSessionState(PlaybackState.STATE_PAUSED)
                handler.postDelayed(idleStop, IDLE_STOP_MS)
                listener?.onEnded()
            }
            mp.setOnErrorListener { _, what, extra ->
                releasePlayer()
                updateSessionState(PlaybackState.STATE_ERROR)
                listener?.onError("MediaPlayer error what=$what extra=$extra")
                true
            }
            player = mp
            mp.prepareAsync()
        } catch (e: Exception) {
            releasePlayer()
            listener?.onError(e.message ?: "Could not play TTS clip")
        }
    }

    private fun pausePlayback() {
        val mp = player ?: return
        try {
            if (mp.isPlaying) mp.pause()
            paused = true
            updateSessionState(PlaybackState.STATE_PAUSED)
            handler.removeCallbacks(idleStop)
            handler.postDelayed(idleStop, IDLE_STOP_MS * 5)
        } catch (_: Exception) { /* player already released */ }
    }

    private fun resumePlayback() {
        val mp = player ?: return
        try {
            handler.removeCallbacks(idleStop)
            mp.start()
            paused = false
            updateSessionState(PlaybackState.STATE_PLAYING)
        } catch (_: Exception) { /* player already released */ }
    }

    private fun stopEverything() {
        handler.removeCallbacks(idleStop)
        releasePlayer()
        paused = false
        updateSessionState(PlaybackState.STATE_STOPPED)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun releasePlayer() {
        try { player?.stop() } catch (_: Exception) { /* not started */ }
        try { player?.release() } catch (_: Exception) { /* already gone */ }
        player = null
    }

    override fun onDestroy() {
        handler.removeCallbacks(idleStop)
        releasePlayer()
        session?.isActive = false
        session?.release()
        session = null
        super.onDestroy()
    }

    // -- notification / session plumbing --------------------------------

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (manager.getNotificationChannel(CHANNEL_ID) == null) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        "Reading aloud",
                        NotificationManager.IMPORTANCE_LOW,
                    ),
                )
            }
        }
    }

    private fun buildNotification(): Notification {
        val launch = packageManager.getLaunchIntentForPackage(packageName)
        val contentIntent = launch?.let {
            PendingIntent.getActivity(
                this, 0, it,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return builder
            .setContentTitle("ShelfSort")
            .setContentText("Reading aloud")
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .build()
    }

    private fun startForegroundWithNotification() {
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun updateSessionState(state: Int) {
        val actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_STOP or PlaybackState.ACTION_PLAY_PAUSE
        session?.setPlaybackState(
            PlaybackState.Builder()
                .setState(state, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 1f)
                .setActions(actions)
                .build(),
        )
    }
}
