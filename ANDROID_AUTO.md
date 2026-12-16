# ShelfSort Android Auto (audiobooks only)

Casey, 2026-12-14/16: browse audiobook shelves/books and
play/pause/skip from the car stereo. No TTS, no reading.

## How it works

- Native `ShelfSortAutoService` (media3 `MediaLibraryService` + its
  own ExoPlayer) in the existing native module
  (`native/tts-plugin/android/.../com/shelfsort/tts/`), declared
  exported in the module manifest with both
  `androidx.media3.session.MediaLibraryService` and
  `android.media.browse.MediaBrowserService` intent actions, plus
  `com.google.android.gms.car.application` →
  `res/xml/automotive_app_desc.xml` (`<uses name="media"/>`).
- The car service must work with the WebView not running, so JS
  publishes a snapshot of **downloaded** audiobooks
  (`src/lib/androidAuto.js` → `ShelfSortAutoPlugin.publishCatalog`),
  persisted by `CarCatalog.kt` in `filesDir/shelfsort-auto/`.
  Audio bytes are the existing cache files
  (`filesDir/shelfsort-cache/`, id → fileName via its index.json);
  nothing is copied for the car.
- Browse tree: Continue listening (resume > 30 s) + shelf/series
  folders mirroring Drive structure (single-shelf libraries skip
  the shelf level). Search by title/author/series. Playback resumes
  at the saved position; ±30 s seek increments; playback resumption
  returns the last car-played book.
- Positions sync both ways: snapshot carries JS positions; the car
  writes `car-positions.json` every 5 s while playing and on
  pause/stop; the app merges newer car positions on launch.
- Opening a book in-app stops car playback first
  (`stopCarPlayback`) so the car ExoPlayer and the in-app player
  never double-play.

## Deliberate limits

- **Downloaded audiobooks only in the car.** Undownloaded books
  cannot be fetched from the stereo (Drive auth/download live in
  JS), so they do not appear. Download in ShelfSort first.
- No cover artwork in the car tree yet (embedded art may still show
  during playback via ExoPlayer metadata). No chapters list, no
  speed control from the car in v1.
- MP3 part-set books play their representative first part, same as
  in-app (sequential part playback not wired anywhere yet).
- Sideloaded app: Android Auto may require enabling
  "Unknown sources" in Android Auto developer settings for the app
  to appear. Device/car verification pending.
