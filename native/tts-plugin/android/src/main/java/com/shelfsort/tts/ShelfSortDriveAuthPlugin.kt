package com.shelfsort.tts

import android.app.Activity
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.Scope
import java.security.MessageDigest
import java.util.concurrent.Executor
import org.json.JSONArray

/**
 * ShelfSortDriveAuth — Google Drive authorization via
 * AuthorizationClient, bypassing Credential Manager sign-in.
 *
 * Why (2026-12-14): Credential Manager Step 1 [16] Account reauth
 * failed for BOTH of Casey's accounts (glasshouse321 Family Link and
 * chef.millerkc test user), no consent screen, with console verified:
 * External/Testing, test users, webClientId suffix matching, Android
 * client package com.shelfsort.app + SHA-1 40:07:9A:88:...:A8:C3
 * matching build #36 signing. AuthorizationClient.authorize() is a
 * different Google Play services path: it shows its own account
 * picker + consent screen for the requested scopes and returns an
 * access token directly — no ID-token reauth pairing involved.
 *
 * JS contract (src/lib/drive.js):
 *   authorize({scopes:[...], serverClientId}) -> {accessToken, grantedScopes:[...]}
 *        First call: account picker + "ShelfSort wants access to
 *        your Google Drive" consent. Later calls resolve silently
 *        while the grant stands. Rejects "<exception class>
 *        [statusCode]: <message>" with the real Play services cause.
 *
 * Hang fix (build #38, 2026-12-14): sign-in sat at "Signing in to
 * Google…" with no picker ever appearing. Capacitor plugin methods
 * run on a background thread, so authorize(), its listeners, and
 * the resolution launcher now all run explicitly on the UI/main
 * thread. A 90s main-looper watchdog rejects a still-pending call
 * so the JS promise can never hang forever even if Play services
 * never calls back. (JS races its own 60s timeout first; this is
 * the native backstop that also frees pendingCall for a retry.)
 * Cause honesty: threading is a plausible culprit, not proven — an
 * app-level network / Play services block would look the same, and
 * the timeout error says so rather than claiming a diagnosis.
 */
@CapacitorPlugin(name = "ShelfSortDriveAuth")
class ShelfSortDriveAuthPlugin : Plugin() {

    companion object {
        private const val AUTHORIZE_WATCHDOG_MS = 90_000L
    }

    // Consent/picker resolution launcher. Registered in load() via
    // Bridge.registerForActivityResult (verified in @capacitor/android
    // 8.7.1 Bridge.java) so the result bypasses requestCode routing:
    // a hardcoded startIntentSenderForResult code may never be
    // forwarded by Bridge to this plugin (Gemini review 2026-12-14).
    private var authorizeLauncher: ActivityResultLauncher<IntentSenderRequest>? = null

    override fun load() {
        super.load()
        authorizeLauncher = bridge.registerForActivityResult(
            ActivityResultContracts.StartIntentSenderForResult()
        ) { result ->
            val call = pendingCall ?: return@registerForActivityResult
            // resultCode=0 diagnostic (build #47, Casey 2026-12-14):
            // picker appears once for BOTH accounts, then cancelled/
            // denied with no consent screen. The real cause (ApiException
            // status) rides in the result Intent extras — surface it
            // instead of masking as "cancelled". Try parsing the Intent
            // whenever data exists, regardless of resultCode.
            val data = result.data
            val extrasKeys = data?.extras?.keySet()?.sorted()?.joinToString(",") ?: "none"
            if (data == null) {
                rejectWith(call, IllegalStateException(
                    "Drive authorization returned no data " +
                        "(resultCode=${result.resultCode}, extras=none)"))
                return@registerForActivityResult
            }
            try {
                val authResult = Identity.getAuthorizationClient(activity)
                    .getAuthorizationResultFromIntent(data)
                resolveWith(call, authResult)
            } catch (e: Exception) {
                rejectWith(call, e,
                    "resultCode=${result.resultCode}, extras=[$extrasKeys]")
            }
        }
    }

    // One authorize flow at a time; the consent resolution returns
    // through the authorizeLauncher callback with this call pending.
    @Volatile private var pendingCall: PluginCall? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private val mainExecutor = Executor { command -> mainHandler.post(command) }
    @Volatile private var watchdog: Runnable? = null

    private fun scheduleWatchdog(call: PluginCall) {
        cancelWatchdog()
        val runnable = Runnable {
            if (pendingCall === call) {
                pendingCall = null
                watchdog = null
                call.reject(
                    "AuthorizationClient timed out after 90s " +
                        "(no picker/consent returned)")
            }
        }
        watchdog = runnable
        mainHandler.postDelayed(runnable, AUTHORIZE_WATCHDOG_MS)
    }

    private fun cancelWatchdog() {
        watchdog?.let { mainHandler.removeCallbacks(it) }
        watchdog = null
    }

    /** Clear pending + watchdog iff [call] is still the pending one. */
    private fun clearPending(call: PluginCall) {
        if (pendingCall === call) {
            pendingCall = null
            cancelWatchdog()
        }
    }

    // Signing diagnostic (2026-12-14): statusCode=8
    // UNREGISTERED_ON_API_CONSOLE persists with the
    // requestOfflineAccess anchor and console verified exact, so
    // compare the INSTALLED APK's package + SHA-1 against the
    // console Android client (40:07:...:A8:C3) directly, in-app,
    // no adb/keytool needed. Returns first signing cert only.
    @PluginMethod
    fun signingInfo(call: PluginCall) {
        try {
            val context = activity.applicationContext
            val packageName = context.packageName
            val certBytes: ByteArray = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val info = context.packageManager.getPackageInfo(
                    packageName, PackageManager.GET_SIGNING_CERTIFICATES)
                val signingInfo = info.signingInfo
                    ?: throw IllegalStateException("no signingInfo for $packageName")
                val signers = if (signingInfo.hasMultipleSigners()) {
                    signingInfo.apkContentsSigners
                } else {
                    signingInfo.signingCertificateHistory
                }
                signers.firstOrNull()?.toByteArray()
                    ?: throw IllegalStateException("no signing certificate for $packageName")
            } else {
                @Suppress("DEPRECATION")
                val info = context.packageManager.getPackageInfo(
                    packageName, PackageManager.GET_SIGNATURES)
                @Suppress("DEPRECATION")
                info.signatures?.firstOrNull()?.toByteArray()
                    ?: throw IllegalStateException("no signature for $packageName")
            }
            val sha1 = MessageDigest.getInstance("SHA-1").digest(certBytes)
                .joinToString(":") { "%02X".format(it) }
            val ret = JSObject()
            ret.put("packageName", packageName)
            ret.put("sha1", sha1)
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("signingInfo failed: ${e.message ?: e.toString()}")
        }
    }

    @PluginMethod
    fun authorize(call: PluginCall) {
        val scopesArray = call.getArray("scopes") ?: JSONArray()
        val scopes = mutableListOf<Scope>()
        for (i in 0 until scopesArray.length()) {
            val scope = scopesArray.optString(i)
            if (scope.isNotBlank()) scopes.add(Scope(scope))
        }
        if (scopes.isEmpty()) {
            call.reject("authorize: no scopes requested")
            return
        }
        if (pendingCall != null) {
            call.reject("authorize: another authorization is already in progress")
            return
        }
        // serverClientId = Web OAuth client. AuthorizationRequest
        // has no setServerClientId (verified in Play services API
        // reference 2026-12-14); requestOfflineAccess(serverClientId)
        // is the builder call that anchors the request to the Web
        // client. Without any anchor, device returned statusCode=8
        // UNREGISTERED_ON_API_CONSOLE for both scope sets. The
        // returned serverAuthCode is ignored; accessToken is used.
        val serverClientId = call.getString("serverClientId")?.trim()
        val requestBuilder = AuthorizationRequest.builder()
            .setRequestedScopes(scopes)
        if (!serverClientId.isNullOrBlank()) {
            requestBuilder.requestOfflineAccess(serverClientId)
        }
        val request = requestBuilder.build()
        pendingCall = call
        scheduleWatchdog(call)
        // UI thread: AuthorizationClient may need to present the
        // account picker / consent resolution, and Capacitor calls
        // plugin methods off the main thread (build #38 hang).
        activity.runOnUiThread {
            try {
                Identity.getAuthorizationClient(activity)
                    .authorize(request)
                    .addOnSuccessListener(mainExecutor) { result ->
                        handleResult(call, result)
                    }
                    .addOnFailureListener(mainExecutor) { e ->
                        rejectWith(call, e)
                    }
            } catch (e: Exception) {
                rejectWith(call, e)
            }
        }
    }

    private fun handleResult(call: PluginCall, result: AuthorizationResult) {
        if (result.hasResolution()) {
            val pendingIntent = result.pendingIntent
            if (pendingIntent == null) {
                rejectWith(call, IllegalStateException(
                    "AuthorizationClient returned a resolution with no PendingIntent"))
                return
            }
            // Consent/account-picker UI via the launcher registered
            // in load(), explicitly on the UI thread (handleResult
            // already runs there via mainExecutor, but do not rely
            // on the caller's thread).
            val launcher = authorizeLauncher
            if (launcher == null) {
                rejectWith(call, IllegalStateException(
                    "AuthorizationClient resolution launcher not registered (load() not called)"))
                return
            }
            activity.runOnUiThread {
                try {
                    launcher.launch(
                        IntentSenderRequest.Builder(pendingIntent.intentSender).build())
                } catch (e: Exception) {
                    rejectWith(call, e)
                }
            }
            return
        }
        resolveWith(call, result)
    }

    private fun resolveWith(call: PluginCall, result: AuthorizationResult) {
        clearPending(call)
        val accessToken = result.accessToken
        if (accessToken.isNullOrBlank()) {
            call.reject("AuthorizationClient returned no access token")
            return
        }
        val granted = JSONArray()
        result.grantedScopes.forEach { granted.put(it) }
        val ret = JSObject()
        ret.put("accessToken", accessToken)
        ret.put("grantedScopes", granted)
        call.resolve(ret)
    }

    private fun rejectWith(call: PluginCall, e: Exception, detail: String? = null) {
        clearPending(call)
        val status = if (e is ApiException) " [statusCode=${e.statusCode}]" else ""
        val suffix = if (detail.isNullOrBlank()) "" else " ($detail)"
        call.reject("${e.javaClass.simpleName}$status: ${e.message ?: e.toString()}$suffix")
    }
}
