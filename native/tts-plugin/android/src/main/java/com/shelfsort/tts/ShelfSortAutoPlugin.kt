package com.shelfsort.tts

import android.os.Handler
import android.os.Looper
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * ShelfSortAuto — JS bridge for Android Auto (audiobooks only).
 * JS contract (src/lib/androidAuto.js):
 *   publishCatalog({catalogJson}) -> {}   snapshot of downloaded
 *                                         audiobooks for the car
 *   getCarPositions() -> {positionsJson}  car-written positions to
 *                                         merge back into the app
 *   stopCarPlayback() -> {}               pause the car player when
 *                                         the app opens a book
 */
@CapacitorPlugin(name = "ShelfSortAuto")
class ShelfSortAutoPlugin : Plugin() {

    @PluginMethod
    fun publishCatalog(call: PluginCall) {
        val json = call.getString("catalogJson")
        if (json.isNullOrBlank()) {
            call.reject("catalogJson is required")
            return
        }
        try {
            CarCatalog.saveCatalog(context, json)
            call.resolve()
        } catch (e: Exception) {
            call.reject("Could not save car catalog: ${e.message}")
        }
    }

    @PluginMethod
    fun getCarPositions(call: PluginCall) {
        val ret = JSObject()
        ret.put("positionsJson", CarCatalog.loadCarPositions(context).toString())
        call.resolve(ret)
    }

    @PluginMethod
    fun stopCarPlayback(call: PluginCall) {
        // ExoPlayer must be touched on the main thread.
        Handler(Looper.getMainLooper()).post {
            ShelfSortAutoService.activeInstance?.stopCarPlayback()
        }
        call.resolve()
    }
}
