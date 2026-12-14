package com.shelfsort.tts

import android.app.Activity
import android.content.Intent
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
 *   authorize({scopes:[...]}) -> {accessToken, grantedScopes:[...]}
 *        First call: account picker + "ShelfSort wants access to
 *        your Google Drive" consent. Later calls resolve silently
 *        while the grant stands. Rejects "<exception class>
 *        [statusCode]: <message>" with the real Play services cause.
 */
@CapacitorPlugin(name = "ShelfSortDriveAuth")
class ShelfSortDriveAuthPlugin : Plugin() {

    companion object {
        private const val REQUEST_AUTHORIZE = 0x5A17
    }

    // One authorize flow at a time; the consent resolution returns
    // through handleOnActivityResult with this call still pending.
    @Volatile private var pendingCall: PluginCall? = null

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
        val request = AuthorizationRequest.builder()
            .setRequestedScopes(scopes)
            .build()
        pendingCall = call
        Identity.getAuthorizationClient(activity)
            .authorize(request)
            .addOnSuccessListener { result -> handleResult(call, result) }
            .addOnFailureListener { e -> rejectWith(call, e) }
    }

    private fun handleResult(call: PluginCall, result: AuthorizationResult) {
        if (result.hasResolution()) {
            val pendingIntent = result.pendingIntent
            if (pendingIntent == null) {
                rejectWith(call, IllegalStateException(
                    "AuthorizationClient returned a resolution with no PendingIntent"))
                return
            }
            try {
                // Consent/account-picker UI. Result returns via
                // handleOnActivityResult below (Capacitor forwards
                // MainActivity.onActivityResult to plugins).
                activity.startIntentSenderForResult(
                    pendingIntent.intentSender, REQUEST_AUTHORIZE, null, 0, 0, 0)
            } catch (e: Exception) {
                rejectWith(call, e)
            }
            return
        }
        resolveWith(call, result)
    }

    override fun handleOnActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.handleOnActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_AUTHORIZE) return
        val call = pendingCall ?: return
        if (resultCode != Activity.RESULT_OK || data == null) {
            rejectWith(call, IllegalStateException(
                "Drive authorization was cancelled or denied (resultCode=$resultCode)"))
            return
        }
        try {
            val result = Identity.getAuthorizationClient(activity)
                .getAuthorizationResultFromIntent(data)
            resolveWith(call, result)
        } catch (e: Exception) {
            rejectWith(call, e)
        }
    }

    private fun resolveWith(call: PluginCall, result: AuthorizationResult) {
        if (pendingCall === call) pendingCall = null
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

    private fun rejectWith(call: PluginCall, e: Exception) {
        if (pendingCall === call) pendingCall = null
        val status = if (e is ApiException) " [statusCode=${e.statusCode}]" else ""
        call.reject("${e.javaClass.simpleName}$status: ${e.message ?: e.toString()}")
    }
}
