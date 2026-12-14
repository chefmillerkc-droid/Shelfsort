# Offline neural TTS (Listen mode) — design, evidence, integration

Casey, 2026-12-13: EPUB Listen mode with **offline neural voices he can
pick** (Piper-class), voice picker with previews, speed/pitch, per-book
voice memory, sentence highlighting, auto page-turn (curl+haptic),
screen-off playback. **Not Google default TTS** ("just spitting sounds
out"). EPUB+M4B read-along is a separate feature and untouched.

## Route chosen

Native Capacitor plugin (`native/tts-plugin/`, `ShelfSortTts`) wrapping
**sherpa-onnx** (k2-fsa, v1.13.x) running **Piper VITS** voices on
arm64. Coordinator research: RTF ~0.3 on a budget phone, voice bundle =
`.onnx` + `tokens.txt` + `espeak-ng-data/`, medium ≈ 63–64 MB/voice.
WASM Piper in a WebView was rejected (~92 MB fork/CDN-coupled payload,
screen-off unreliable).

There is **no `speechSynthesis`/Google fallback anywhere** — not even
for previews. On web the UI shows "Neural voices need the ShelfSort
Android app…" and the voice list with sizes. A test guards this.

## What was built

| File | What |
|---|---|
| `src/lib/tts.js` | Voice catalog, sentence splitter, chunker, queue engine (prefetch, pause/resume/stop, live speed/pitch), per-book voice + settings persistence, native bridge, web-unavailable errors |
| `src/components/TtsBar.jsx` + `tts.css` | Play/pause/stop, voice picker sheet (preview, download w/ progress+size, delete), speed 0.75–2× / pitch 0.5–1.5 sliders, per-book note |
| `native/tts-plugin/` | Kotlin plugin + foreground playback service + voice installer + `install.mjs` + README |
| `tests/tts.test.mjs` | 16 tests, all passing (splitter, catalog, queue w/ fake synth, persistence, web behavior) |

`Reader.jsx`/`App.jsx` untouched — coordinator integrates (contract in
the `TtsBar.jsx` header: `sentences`, `currentSentence`, `onSentence`
for highlighting, optional `pageBreaks`+`onPageAdvance` for the
curl+haptic page turn; the bar never touches page DOM).

### Voices (download-on-demand, none bundled)

8 English Piper medium voices: en_US Amy, Lessac, Ryan, HFC Female,
HFC Male; en_GB Alan, Cori, Jenny (jenny_dioco). IDs verified
2026-12-13 against the sherpa-onnx model list
(`scripts/flutter/generate-tts.py` `get_piper_models`) and
`csukuangfj/vits-piper-*` naming; URL pattern is the k2-fsa
sherpa-onnx `tts-models` GitHub release tarball
(`vits-piper-<id>-medium.tar.bz2`, pattern verified for lessac-medium).
`sizeMB ≈ 64` is approximate per voice (`sizeApprox: true`) — exact
bytes are known only after download. Bundling one voice in the APK was
considered and rejected: +~64 MB APK for a voice Casey may not pick;
first Listen use prompts a one-time download instead. If he later
wants a built-in default, bundle Amy-medium into assets and teach
`VoiceInstaller` an asset source — documented here, not built.

### Voice store vs the book cache — recommendation: separate

Voices live in `filesDir/tts-voices/<voiceId>/`, **outside**
`lib/cache.js`. Rationale: a voice is user-installed capability, not
book content; book LRU eviction must never silently delete the voice
mid-book, and 2–3 voices (~190 MB) would otherwise permanently shrink
the book cache. Deleting a voice is explicit in the picker. Sentence
WAV clips go to `cacheDir/tts-audio/` (pruned to newest 40) — true
cache, OS may purge.

### Download is JS fetch, extract is native (2026-12-14, build #36)

Originally the plugin downloaded with `HttpURLConnection`. On
Casey's phone (build #36) that never connected — 30s guard error —
while the phone browser fetched the same GitHub tarball instantly,
and the native code audited clean (manual redirects, UA, 15/20s
timeouts, INTERNET declared, module copied by `install.mjs`). No
smoking gun; the native stack/DNS hang was masked by the generic
guard error. So the bytes now travel the WebView network stack,
which is proven on that device:

1. `src/lib/tts.js` `downloadVoice` fetches the tarball, streams it
   through a reader, and writes it in bounded 3 MiB base64 chunks
   (multiple of 3, assembled from network pieces, `bytesToBase64`
   reused from `lib/cache.js` — no import cycle) via
   `@capacitor/filesystem` `writeFile`/`appendFile` to
   `Directory.Data` `tts-voices/.tmp-<voiceId>.tar.bz2`.
   `Directory.Data` is `filesDir` on Android, so this is exactly
   where the plugin's voice store lives. Progress events keep the
   old shape `{voiceId, phase, receivedBytes, totalBytes, fraction}`
   and credit the stall guard per network piece.
2. The plugin's `installVoiceTarball({voiceId})` extracts with
   Apache Commons Compress (neither JS nor Android ships bzip2)
   into a staging dir, validates
   (`.onnx`+`tokens.txt`+`espeak-ng-data/`), renames into place,
   and always deletes the tarball. Zip-slip paths are rejected.
3. Errors surface the real cause: fetch `TypeError` name/message,
   HTTP status, filesystem failure, or native
   `<exception class>: <message>`; guard stalls append the last
   phase/byte count. Cancel aborts the fetch and deletes the
   partial tarball (native cancel only once extract is running, so
   no stale cancel flag poisons a retry; the plugin also clears
   stale flags when an install starts).

The legacy native `installVoice` (HttpURLConnection) remains in the
plugin but JS deliberately never calls it: **no silent fallback** —
falling back to the stack that hangs would mask the fetch error
this route exists to expose. If WebView fetch is ever blocked
(e.g. CORS on the release-asset redirect), the banner will say so
verbatim instead of a generic "could not connect".

### Synthesis / playback split

- `synthesize(text, speed)` → WAV file in cacheDir + duration.
  Uses `OfflineTts.generate()` (whole sentence), **not**
  `generateWithCallback` (Kotlin-lambda JNI callback crash risk).
  Long sentences are chunked at clause boundaries (≤280 chars) in JS;
  highlighting stays sentence-level. JS synthesizes sentence *i+1*
  while *i* plays (prefetch), so gaps are just clip boundaries.
- `play(uri, pitch)` → `TtsPlaybackService`: `mediaPlayback`
  foreground service + `MediaSession` + wake lock = screen-off and
  lock-screen controls. Pitch via `MediaPlayer.PlaybackParams`
  (Piper has no pitch knob; unsupported-device failure falls back to
  natural pitch, never fails the sentence). Speed is a synthesis
  parameter. Speed/pitch changes apply from the next sentence.
- Pause/resume/stop from JS and from the lock screen. Service idles
  out after 60 s (5 min when paused) so the notification doesn't
  linger; it stays foreground between sentences to avoid flicker.
- Kotlin API verified against sherpa-onnx `kotlin-api/Tts.kt`:
  `OfflineTtsVitsModelConfig(model, tokens, dataDir, …)`,
  `OfflineTtsModelConfig(vits, numThreads, debug, provider)`,
  `OfflineTts(assetManager=null, config)`, `generate(text, sid, speed)`
  → `GeneratedAudio(samples, sampleRate)`, `free()`.

## CI integration (coordinator)

`android/` is generated in CI. Add one step to
`.github/workflows/build.yml` between "Sync Capacitor" and
"Build debug APK":

```yaml
      - name: Install ShelfSortTts native plugin
        run: node native/tts-plugin/install.mjs --fetch-sherpa
```

`install.mjs` copies the module to `android/shelfsort-tts/`, patches
`settings.gradle` / root `build.gradle` (Kotlin classpath) /
`app/build.gradle` (dependency + arm64-v8a `abiFilters`) /
`MainActivity` (`registerPlugin`), and downloads the sherpa-onnx
Android AAR from the k2-fsa GitHub release into the module's `libs/`
(override with `SHERPA_AAR_URL`). Idempotent, fails loudly on missing
anchors. Verified here against a fake generated-`android/` skeleton
(patches + re-run idempotency); **not** verified against a real
`cap add android` tree or a real Gradle build — no Android SDK/JDK in
this environment.

Also for the coordinator: request `POST_NOTIFICATIONS` at runtime
(first Listen use) if lock-screen controls are wanted; the permission
is declared in the plugin manifest, playback works without the grant.

## Licenses

- sherpa-onnx: Apache-2.0. Piper voice models: per-voice dataset
  licenses (mostly public-domain/CC LibriVox-derived for the English
  voices here) — check the model card inside each tarball before any
  redistribution; ShelfSort downloads them unmodified at runtime and
  ships none in the APK.
- **espeak-ng is GPL-3.0.** Each voice bundle contains
  `espeak-ng-data/` (data files) and sherpa-onnx links espeak-ng code
  for phonemization. For a personal sideloaded app this is a non-issue
  in practice; if ShelfSort were ever distributed publicly, the
  GPL obligations (source offer for the espeak-ng component) would
  need handling. Flagged, not resolved.
- Apache Commons Compress: Apache-2.0.

## Honest status

**Verified here:** JS engine/UI code (esbuild JSX check), 16/16 node
tests, install-script patching against a skeleton, voice IDs + URL
pattern + Kotlin API surface against upstream sources.

**Device/CI-only, untested:** Kotlin/Gradle compile (incl. whether the
current sherpa-onnx release still ships an Android `.aar` asset with
the Kotlin API — `install.mjs` fails with instructions if not),
Commons Compress version resolution, first voice download+extract on
the phone, synthesis latency/RTF and voice quality on Casey's device,
pitch via PlaybackParams, screen-off/lock-screen/notification
behavior, interaction with the audiobook player's MediaSession (only
one should play at a time — coordinator should stop TTS when
read-along/player starts and vice versa), APK size delta
(sherpa-onnx + onnxruntime arm64 ≈ tens of MB — measure in CI).
