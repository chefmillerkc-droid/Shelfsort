# ShelfSort Drive-native architecture (2026-12-13)

Version target: 0.8.0. Simple + functional. Spec: DESIGN_SPEC_2026-12-13.md.
Old App.jsx/styles preserved in legacy/ (v0.7.9). Reuse lib/epub, paginate,
comic, pdf, audio, nativeAudio, readalong, haptics where sound.

## Item model (single source of truth)
{ id, name, title, author, size, mimeType, path, shelf, seriesPath[], format }
format: epub|pdf|cbz|cbr|m4b|mp3|cover|other. shelf = top folder
(Books|Comics|Audiobooks|TTRPG Source Books|WOD|Book Covers).
seriesPath = folder segments between shelf and file. NO metadata guessing:
title = filename cleaned of extension/leading number only for display;
folder structure is the organization.

## Modules & ownership
- src/lib/drive.js — Google auth (GIS token client web + Capacitor native
  stub w/ config), Drive REST list/download (range where possible),
  recursive index of shelf folders, positions file read/write (appDataFolder
  or Drive file; drive.readonly cannot write -> positions Drive-sync needs
  drive.file scope for its own file; document).
- src/lib/cache.js — 1.5GB hard cap. IndexedDB (web) / Capacitor Filesystem
  Data dir (native) behind one API: ensure(item, fetchFn, onProgress),
  getBlob/getUri, pin/unpin, usage(), evict LRU unpinned. Never exceed cap:
  evict before write; item > cap -> stream/error, never store partial as ok.
- src/lib/catalogDrive.js — normalize Drive/demo items, build shelf tree,
  search, read-along pairing (reuse readalong.js matching on titles/paths),
  cover matching from Book Covers by normalized title.
- src/components/PageCurl.jsx — finger-following curl (transform+shadow
  gradient), tap edges, haptic on commit via lib/haptics.
- src/components/Reader.jsx — EPUB (parseEpub+parseChapters+paginate),
  themes black/white/sepia, footer pages-left + %.
- src/components/ComicReader.jsx — CBZ/CBR page-by-page (lib/comic),
  pinch zoom, swipe+haptic. PDF via lib/pdf in PdfReader.jsx.
- src/components/Player.jsx — Play Books layout (9513 ref): huge square
  cover, % • time left, chapter + Title • Author, scrubber, sleep/-30/
  big light-blue play/+30/speed. Engine: lib/nativeAudio controller
  (capacitor-plugin-playlist ExoPlayer native, HTML5 fallback web).
- src/App.jsx — shell: search pill, tabs, Home continue carousel, Library
  grid 3-col, Shelves rows, Series view, bottom nav pill, settings/cache UI,
  demo mode banner, sign-in screen.
- src/styles.css — Play Books dark aesthetic per spec.

## Auth decision
Personal sideloaded app. Drive REST with OAuth access token, scope
drive.readonly (+ drive.file only if positions sync). Web/demo: Google
Identity Services token client with VITE_GOOGLE_CLIENT_ID. Android native:
@capacitor-community / Credential Manager route requires OAuth Android
client (package com.shelfsort.app + SHA-1) in Casey's Google Cloud console
+ a Web client ID for token exchange. Config stubbed in src/lib/driveConfig.js
+ .env.example; exact Casey steps in GOOGLE_SETUP.md. No invented credentials.
Demo mode: public/demo-catalog.json (real Drive metadata, 1394 items);
opening items in demo shows metadata + explains sign-in needed for bytes,
EXCEPT locally bundled test fixtures if present.

## Testing
npm run build; node tests in tests/ for cache LRU/cap, catalog tree/search/
pairing, comic page extraction (real CBZ/CBR), audio metadata/chapters
(real Mistborn M4B header parse, not full decode), paginate pure fn.
On-device-only: haptics, ExoPlayer lock-screen, OAuth native, curl feel.
