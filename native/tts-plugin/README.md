# ShelfSortTts — native offline neural TTS plugin

Local Capacitor plugin (not published, not in `node_modules`) that runs
Piper VITS voices on-device via sherpa-onnx. JS side: `src/lib/tts.js`
+ `src/components/TtsBar.jsx`. Full design/evidence: `../../TTS.md`.

## Layout

```
android/                     copied to android/shelfsort-tts/ by install.mjs
  build.gradle               library module; sherpa AAR + commons-compress
  src/main/AndroidManifest.xml
  src/main/java/com/shelfsort/tts/
    ShelfSortTtsPlugin.kt    Capacitor bridge: install/load/synthesize/play…
    TtsPlaybackService.kt    mediaPlayback foreground service + MediaSession
    VoiceInstaller.kt        download .tar.bz2, extract, validate, atomic install
install.mjs                  CI/local installer (see below)
```

## Install (CI — `android/` is generated, not in git)

After `npx cap add android` + `npx cap sync android`, before Gradle:

```bash
node native/tts-plugin/install.mjs --fetch-sherpa
```

That copies the module to `android/shelfsort-tts/`, includes it in
`settings.gradle`, adds the Kotlin Gradle plugin classpath to the root
`build.gradle`, adds `implementation project(':shelfsort-tts')` +
arm64-v8a `abiFilters` to `app/build.gradle`, registers
`ShelfSortTtsPlugin` in `MainActivity`, and downloads the sherpa-onnx
Android AAR from the k2-fsa/sherpa-onnx GitHub release into
`android/shelfsort-tts/libs/sherpa-onnx.aar`. Every patch is
marker-guarded and idempotent; the script fails loudly (non-zero) if an
anchor is missing rather than half-patching.

If the sherpa-onnx release layout changes and no `.aar` asset is found,
set `SHERPA_AAR_URL=<direct .aar url>`. The script also sanity-checks
that the AAR contains the `OfflineTts` Kotlin API
(`com.k2fsa.sherpa.onnx`); if a future AAR ships only native `.so`
files, vendor `sherpa-onnx/kotlin-api/Tts.kt` from the k2-fsa repo into
`android/src/main/java/com/k2fsa/sherpa/onnx/` and keep the AAR for its
jniLibs.

GitHub Actions: add one step between "Sync Capacitor" and
"Build debug APK" in `.github/workflows/build.yml`:

```yaml
      - name: Install ShelfSortTts native plugin
        run: node native/tts-plugin/install.mjs --fetch-sherpa
```

## Bridge API

See the header comment in `ShelfSortTtsPlugin.kt`. Key points:

- `synthesize` uses `OfflineTts.generate()` (whole sentence), **not**
  `generateWithCallback` — the Kotlin-lambda JNI callback is a known
  crash risk; JS prefetches the next sentence instead.
- `play` resolves when playback *starts*; completion is the
  `playbackEnded` / `playbackError` event. Pitch is applied via
  `MediaPlayer` `PlaybackParams`; speed is a synthesis parameter.
- Voices install to `filesDir/tts-voices/<voiceId>/`, outside the
  1.5 GB book cache. Extraction is staging-dir + validate + rename, so
  a failed download never looks installed.
- Screen-off: `TtsPlaybackService` is a `mediaPlayback` foreground
  service with a `MediaSession`. Manifest permissions merge from this
  module. `POST_NOTIFICATIONS` is declared but the runtime request is
  the app's job; without the grant playback still works, the
  notification/lock-screen controls may not appear.

## Untested without a device

Kotlin/Gradle compile in CI, AAR asset name/API surface, first-download
extract, synthesis latency/RTF on Casey's phone, pitch via
PlaybackParams, screen-off + lock-screen behavior, notification
permission flow. See `../../TTS.md` for the checklist.
