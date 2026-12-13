# ShelfSort Drive-native — design spec (Casey, 2026-12-13)

Reference screenshots: design-reference/ (Google Play Books dark UI Casey likes).

## Aesthetics to match
- Dark theme primary: near-black background (#0e0f12-ish), charcoal pill search bar, slate-blue accents (#8ab4f8-ish selected tab underline / filled nav pill), white primary text, grey secondary.
- Top: pill search bar. Below: text tabs (Books / Shelves / Series style) with light-blue underline on selected.
- Library grid: 3 columns, large covers with small rounded corners, title (1-2 lines) + author in grey below, download badge on cover corner when not downloaded.
- Shelves list: rows with stacked-cover thumbnail left, shelf name + "N books" grey, arrow right, hairline dividers.
- Home: continue carousel — large covers, title centered, "% complete" grey below.
- Bottom nav: Home / Library / etc, selected item in filled slate pill.
- Reader themes: pure black, white, sepia/cream. Serif body font, generous line height, justified text.
- Reader footer: "N pages left in chapter" bottom-left, "%" bottom-right, small grey.
- Page turn: realistic curl — page bends/rotates following finger, soft shadow gradient at fold, next page visible beneath at edge. Haptic tick on commit (Casey requirement).

## Functional scope (simple + functional, Casey 2026-12-13)
- Drive-native: Google sign-in, read-only Drive; shelves mirror Drive series folders (Books/Comics/Audiobooks/TTRPG), no metadata guessing/sync.
- Index metadata/covers only; download on open; 1.5GB hard cache cap, pin offline, oldest unpinned evicted.
- EPUB reader w/ page curl + haptics; comics CBZ/CBR page-by-page extraction (never whole archive in RAM), pinch zoom; PDF full-page pinch/pan.
- Audio player rebuilt stable: chapters, speed, sleep timer, skip ±30, lock-screen/media session, screen-off playback. Test vs 629MB Locke Lamora + Mistborn M4Bs.
- EPUB+M4B read-along chapter-level sync (Casey explicitly wants kept).
- Continue row, saved position per book (Drive-synced small file), search.
- Cut: prefetch, metadata editing, PDF conversion.

## Bugs to not reintroduce (Casey, 2026-12-13)
Metadata sync issues; shelves not sorting like Drive; audiobook player crashed every time; page turner barely worked/unsatisfying; comics wouldn't load correctly; 4GB bloat.
- Audio player (9513_audio_player.png): full-screen dark, huge square cover with rounded corners, thin progress line at cover bottom, "% complete • time left" centered grey below cover, chapter number + "Title • Author" centered, scrubber with elapsed/remaining, controls row: sleep timer (z-clock), -30, big light-blue circular pause/play, +30, speed "1x". Top bar: back arrow, cast, chapter list, bookmark, overflow.
- TTS page reader (Casey 2026-12-13): Listen mode in EPUB reader, sentence highlighting, auto page-turn w/ curl+haptic, screen-off. OFFLINE neural voices Casey can pick (Piper-class), voice picker with previews, speed/pitch, per-book voice memory. NOT Google default TTS (Casey: 'spitting sounds out'). Read-along with real audiobooks also kept.
- AI Ask panel (Casey 2026-12-13): in-reader chat sheet, context = title/chapter/page/selected text; spoiler-guard toggle (only up to current page) vs full-book (TTRPG); optional library-shelf access (titles/series); web search toggle. Casey uses Muse + Gemini only. Providers: Gemini API key (AI Studio, free tier) primary; Anthropic API key optional (separate from Muse subscription — no API into personal Muse). Keys stored on-device secure storage, never in repo.
