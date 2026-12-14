// Offline neural TTS for the ShelfSort EPUB reader (Casey, 2026-12-13).
//
// Voices are Piper VITS models run on-device by sherpa-onnx through the
// local Capacitor plugin in native/tts-plugin/ (ShelfSortTts). Nothing
// here ever falls back to speechSynthesis / Google TTS — Casey rejected
// that voice ("just spitting sounds out"). On web (or if the native
// plugin is missing) every speaking/downloading call rejects with
// TtsUnavailableError so the UI can say so plainly.
//
// Download is CapacitorHttp native, extract is native (2026-12-14,
// build #38): BOTH earlier stacks hung on Casey's phone — the native
// HttpURLConnection download (build #36) and then WebView fetch
// (build #38: guard timeout phase=connecting, 0 bytes, fetch neither
// resolved nor rejected in 30s) — while the phone browser fetched
// the same GitHub tarball instantly and INTERNET permission is
// present. Common cause is UNPROVEN (app-level network / Play
// services block vs threading/CORS); CapacitorHttp is a third,
// Capacitor-maintained native stack (HttpURLConnection under the
// hood, but Capacitor's own threading/redirect handling), and its
// real errors surface verbatim so the next failure is diagnosable.
// CapacitorHttp has no progress events and cannot abort: the whole
// ~67MB tarball lands in memory transiently (responseType
// 'arraybuffer'; Android returns it as a base64 string, web as
// base64 too in the installed core — normalizeVoiceDownloadData
// handles base64 string AND ArrayBuffer), then JS writes it in
// bounded base64 chunks (multiple-of-3, see streamVoiceTarball)
// through @capacitor/filesystem into Directory.Data, which on
// Android IS filesDir — the same directory the plugin's voice store
// lives in. The plugin then only extracts (Apache Commons Compress;
// neither JS nor Android ships bzip2) via installVoiceTarball:
//   filesDir/tts-voices/.tmp-<voiceId>.tar.bz2   (JS-written)
//   filesDir/tts-voices/<voiceId>/{*.onnx,tokens.txt,espeak-ng-data/}
// WebView fetch is kept ONLY for non-native/web dev; on native there
// is no silent fallback to a stack that hangs. The old native
// installVoice (HttpURLConnection) likewise stays uncalled.
// That store is SEPARATE from the book cache (lib/cache.js):
// voices are user-installed, never LRU-evicted by book downloads, and
// deleting a voice is an explicit user action. See TTS.md.
//
// This module is import-safe in Node (tests/tts.test.mjs): Capacitor is
// only touched via dynamic import inside the native adapter, and the
// queue engine takes injectable synth/player adapters. The one static
// import, bytesToBase64 from lib/cache.js, is cycle-free (cache.js
// imports nothing) and Node-safe.

import { bytesToBase64 } from './cache.js'
// Static Capacitor imports: dynamic import() of these packages hung
// on device (2026-12-14, voice download connecting/0 bytes).
import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core'
import { Filesystem, Directory } from '@capacitor/filesystem'

export const TTS_UNAVAILABLE_MESSAGE =
  'Neural voices need the ShelfSort Android app — they run offline on the phone and are not available in the browser.'

export class TtsUnavailableError extends Error {
  constructor(message = TTS_UNAVAILABLE_MESSAGE) {
    super(message)
    this.name = 'TtsUnavailableError'
    this.code = 'TTS_UNAVAILABLE'
  }
}

// ---------------------------------------------------------------------
// Voice catalog
//
// Ids verified 2026-12-13 against the sherpa-onnx model list
// (scripts/flutter/generate-tts.py get_piper_models) and the
// csukuangfj/vits-piper-* Hugging Face naming; the download URL pattern
// is the k2-fsa sherpa-onnx "tts-models" GitHub release, verified for
// vits-piper-en_US-lessac-medium.tar.bz2. sizeMB is the approximate
// tarball size for a medium voice (~64MB); exact bytes vary per voice
// and are only known after download, hence sizeApprox. No voice is
// bundled in the repo/APK — all are download-on-demand.
// ---------------------------------------------------------------------

const TTS_MODELS_BASE =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models'

function piperVoice({ id, name, lang, gender, quality = 'medium', sizeMB = 64, blurb }) {
  const bundle = `vits-piper-${id}-${quality}`
  return Object.freeze({
    id: `${id}-${quality}`,
    name,
    lang,
    gender,
    quality,
    sizeMB,
    sizeApprox: true,
    blurb,
    bundle,
    // Inside the tarball: <bundle>/<id>-<quality>.onnx + tokens.txt +
    // espeak-ng-data/. The native plugin scans for the .onnx rather
    // than trusting this name, so a renamed model file still loads.
    modelFile: `${id}-${quality}.onnx`,
    url: `${TTS_MODELS_BASE}/${bundle}.tar.bz2`,
    verified: true,
  })
}

export const VOICE_CATALOG = Object.freeze([
  piperVoice({ id: 'en_US-amy', name: 'Amy', lang: 'en-US', gender: 'female', blurb: 'US female, clear and neutral — good default narrator.' }),
  piperVoice({ id: 'en_US-lessac', name: 'Lessac', lang: 'en-US', gender: 'female', blurb: 'US female, warm audiobook-style read.' }),
  piperVoice({ id: 'en_US-ryan', name: 'Ryan', lang: 'en-US', gender: 'male', blurb: 'US male, steady and even.' }),
  piperVoice({ id: 'en_US-hfc_female', name: 'HFC Female', lang: 'en-US', gender: 'female', blurb: 'US female, brighter and more expressive.' }),
  piperVoice({ id: 'en_US-hfc_male', name: 'HFC Male', lang: 'en-US', gender: 'male', blurb: 'US male, deeper register.' }),
  piperVoice({ id: 'en_GB-alan', name: 'Alan', lang: 'en-GB', gender: 'male', blurb: 'British male, calm and dry.' }),
  piperVoice({ id: 'en_GB-cori', name: 'Cori', lang: 'en-GB', gender: 'female', blurb: 'British female, LibriVox-trained narrator.' }),
  piperVoice({ id: 'en_GB-jenny_dioco', name: 'Jenny', lang: 'en-GB', gender: 'female', blurb: 'British/Irish female, soft and intimate.' }),
])

export const DEFAULT_VOICE_ID = 'en_US-amy-medium'
export const PREVIEW_SENTENCE =
  'The night was quiet, and the story was just beginning. This is how I will read your book.'

export function listVoices() {
  return VOICE_CATALOG.map((v) => ({ ...v }))
}

export function getVoice(voiceId) {
  return VOICE_CATALOG.find((v) => v.id === voiceId) || null
}

// ---------------------------------------------------------------------
// Sentence splitting (pure; tested in tests/tts.test.mjs)
// ---------------------------------------------------------------------

const ABBREVIATIONS = [
  'mr', 'mrs', 'ms', 'dr', 'st', 'jr', 'sr', 'prof', 'hon', 'rev', 'fr',
  'sgt', 'capt', 'lt', 'col', 'gen', 'sen', 'gov', 'pres', 'fig', 'vol',
  'no', 'pp', 'ch', 'dept', 'est', 'approx', 'appt', 'ave', 'blvd', 'rd',
  'mt', 'ft', 'oz', 'lb', 'lbs', 'vs', 'etc', 'al', 'ca', 'cf', 'ed',
  'eds', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept',
  'oct', 'nov', 'dec', 'mon', 'tue', 'tues', 'wed', 'thu', 'thur', 'fri',
  'sat', 'sun', 'a.m', 'p.m', 'e.g', 'i.e', 'u.s', 'u.k', 'u.s.a',
  'ph.d', 'm.d', 'b.a', 'm.a', 'd.c',
]

const DOT = '\u0001' // placeholder for a protected period

function protectPeriods(text) {
  let out = text
  // Decimals: 3.14, version 1.2.3
  out = out.replace(/(\d)\.(\d)/g, `$1${DOT}$2`)
  // Initials: J. R. R. Tolkien
  out = out.replace(/\b([A-Z])\.(?=\s+[A-Z])/g, `$1${DOT}`)
  // Known abbreviations (case-insensitive), longest first so u.s.a wins.
  const sorted = [...ABBREVIATIONS].sort((a, b) => b.length - a.length)
  for (const abbr of sorted) {
    const pattern = new RegExp(
      `\\b${abbr.replace(/\./g, '\\.')}\\.(?=[\\s,;:)"'”’]|$)`,
      'gi',
    )
    out = out.replace(pattern, (m) => m.replace(/\./g, DOT))
  }
  return out
}

/**
 * Split chapter text into speakable sentences. Paragraph breaks are
 * hard boundaries. Abbreviations, initials, decimals and ellipses are
 * handled; closing quotes/brackets stay with their sentence; dialogue
 * attribution ("Stop!" she said.) stays one sentence.
 */
export function splitSentences(text) {
  if (!text || typeof text !== 'string') return []
  const paragraphs = text.split(/\n\s*\n+/)
  const sentences = []
  for (const para of paragraphs) {
    const flat = protectPeriods(para.replace(/\s+/g, ' ').trim())
    if (!flat) continue
    // A sentence is a run ending in terminal punctuation (optionally
    // followed by closing quotes/brackets) or the end of the paragraph.
    const parts = flat.match(/[^.!?…]+(?:(?:\.\.\.|[.!?…]+)["'”’)\]]*)?/g) || []
    for (const raw of parts) {
      const s = raw.split(DOT).join('.').trim()
      if (!s || !/[A-Za-z0-9]/.test(s)) continue
      const prev = sentences[sentences.length - 1]
      // Merge dialogue attribution / lowercase continuation:
      //   "Stop!" + "she said."  /  "Wait..." + "what happened?"
      const startsLower = /^[a-z]/.test(s)
      const prevEndsQuoted = prev && /[!?…]["'”’]$/.test(prev)
      const prevEndsEllipsis = prev && /\.\.\.["'”’]?$/.test(prev)
      if (prev && startsLower && (prevEndsQuoted || prevEndsEllipsis)) {
        sentences[sentences.length - 1] = `${prev} ${s}`
      } else {
        sentences.push(s)
      }
    }
  }
  return sentences
}

/**
 * Split one long sentence into synthesis-sized chunks at clause
 * boundaries. Piper latency grows with input length; chunking keeps
 * first-audio fast and pause responsive. Highlighting stays at the
 * sentence level — chunks are an engine-internal detail.
 */
export function chunkForSynthesis(sentence, maxChars = 280) {
  const text = String(sentence || '').trim()
  if (text.length <= maxChars) return text ? [text] : []
  const clauses = text.split(/(?<=[,;:—–])\s+/)
  const chunks = []
  let current = ''
  const flush = () => { if (current.trim()) chunks.push(current.trim()); current = '' }
  for (const clause of clauses) {
    if (clause.length > maxChars) {
      flush()
      let rest = clause
      while (rest.length > maxChars) {
        let cut = rest.lastIndexOf(' ', maxChars)
        if (cut < maxChars * 0.4) cut = maxChars
        chunks.push(rest.slice(0, cut).trim())
        rest = rest.slice(cut).trim()
      }
      current = rest
    } else if ((current + ' ' + clause).trim().length <= maxChars) {
      current = (current + ' ' + clause).trim()
    } else {
      flush()
      current = clause
    }
  }
  flush()
  return chunks.filter(Boolean)
}

// ---------------------------------------------------------------------
// Per-book voice + global speed/pitch persistence
// ---------------------------------------------------------------------

const BOOK_VOICE_PREFIX = 'shelfsort.tts.voice.'
const SETTINGS_KEY = 'shelfsort.tts.settings'

function defaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function getBookVoice(bookId, storage = defaultStorage()) {
  if (!bookId || !storage) return null
  try {
    const id = storage.getItem(BOOK_VOICE_PREFIX + bookId)
    return id && getVoice(id) ? id : null
  } catch {
    return null
  }
}

export function setBookVoice(bookId, voiceId, storage = defaultStorage()) {
  if (!bookId || !storage) return
  try {
    if (voiceId && getVoice(voiceId)) storage.setItem(BOOK_VOICE_PREFIX + bookId, voiceId)
    else storage.removeItem(BOOK_VOICE_PREFIX + bookId)
  } catch { /* storage full/blocked: voice choice just won't persist */ }
}

export const DEFAULT_TTS_SETTINGS = Object.freeze({ speed: 1, pitch: 1 })

export function clampSpeed(speed) {
  const n = Number(speed)
  return Number.isFinite(n) ? Math.min(2, Math.max(0.75, n)) : 1
}

export function clampPitch(pitch) {
  const n = Number(pitch)
  return Number.isFinite(n) ? Math.min(1.5, Math.max(0.5, n)) : 1
}

export function getTtsSettings(storage = defaultStorage()) {
  if (!storage) return { ...DEFAULT_TTS_SETTINGS }
  try {
    const raw = JSON.parse(storage.getItem(SETTINGS_KEY) || 'null')
    if (!raw) return { ...DEFAULT_TTS_SETTINGS }
    return { speed: clampSpeed(raw.speed), pitch: clampPitch(raw.pitch) }
  } catch {
    return { ...DEFAULT_TTS_SETTINGS }
  }
}

export function setTtsSettings(settings, storage = defaultStorage()) {
  const merged = {
    speed: clampSpeed(settings?.speed ?? getTtsSettings(storage).speed),
    pitch: clampPitch(settings?.pitch ?? getTtsSettings(storage).pitch),
  }
  if (storage) {
    try { storage.setItem(SETTINGS_KEY, JSON.stringify(merged)) } catch { /* ignore */ }
  }
  return merged
}

/** Resolved prefs for a book: its remembered voice (or default) + global speed/pitch. */
export function getBookTtsPrefs(bookId, storage = defaultStorage()) {
  return {
    voiceId: getBookVoice(bookId, storage) || DEFAULT_VOICE_ID,
    ...getTtsSettings(storage),
  }
}

// ---------------------------------------------------------------------
// Queue engine (injectable adapters; tested with a fake synth/player)
//
// Adapter contract:
//   ensureVoice(voiceId)            -> Promise<void> (load model; optional)
//   synthesize(text, {voiceId, speed}) -> Promise<{uri, durationMs}>
//   play(uri, {pitch})              -> Promise<void>, resolves when the
//                                      clip ends OR stop() is called
//   pause() / resume() / stop()     -> void|Promise<void>
// The engine synthesizes chunk i+1 while chunk i plays (prefetch), so
// sentence gaps are just the clip boundary. Speed/pitch changes apply
// from the next chunk synthesized/played.
// ---------------------------------------------------------------------

export function createTtsEngine(adapters) {
  const { ensureVoice, synthesize, play, pause, resume, stop } = adapters
  let generation = 0
  let state = 'idle' // idle | speaking | paused
  let pausedGate = null // {promise, release} while paused between chunks
  let current = null // {speed, pitch, voiceId} for live adjustments

  function setPausedGate() {
    if (!pausedGate) {
      let release
      const promise = new Promise((r) => { release = r })
      pausedGate = { promise, release }
    }
  }
  function releasePausedGate() {
    if (pausedGate) { pausedGate.release(); pausedGate = null }
  }

  async function speakSentences(sentences, opts = {}) {
    const {
      voiceId = DEFAULT_VOICE_ID,
      startIndex = 0,
      onSentence, onDone, onError, onState,
    } = opts
    current = {
      voiceId,
      speed: clampSpeed(opts.speed ?? 1),
      pitch: clampPitch(opts.pitch ?? 1),
    }
    const gen = ++generation
    releasePausedGate()
    state = 'speaking'
    onState?.(state)

    const chunks = []
    ;(sentences || []).forEach((sentence, i) => {
      if (i < startIndex) return
      chunkForSynthesis(sentence).forEach((text, j) => {
        chunks.push({ sentenceIndex: i, text, firstOfSentence: j === 0 })
      })
    })

    try {
      if (ensureVoice) await ensureVoice(voiceId)
      if (gen !== generation) return
      let pending = null // Promise<{uri,durationMs}> for chunks[i]
      const synth = (chunk) =>
        synthesize(chunk.text, { voiceId: current.voiceId, speed: current.speed })
      if (chunks.length) pending = synth(chunks[0])

      for (let i = 0; i < chunks.length; i++) {
        const audio = await pending
        if (gen !== generation) return
        // Prefetch next chunk while this one plays.
        pending = i + 1 < chunks.length ? synth(chunks[i + 1]) : null
        if (pending) pending.catch(() => {}) // surfaced when awaited
        if (state === 'paused') {
          setPausedGate()
          await pausedGate.promise
          if (gen !== generation) return
        }
        if (chunks[i].firstOfSentence) onSentence?.(chunks[i].sentenceIndex)
        await play(audio.uri, { pitch: current.pitch, durationMs: audio.durationMs })
        if (gen !== generation) return
      }
      state = 'idle'
      onState?.(state)
      onDone?.()
    } catch (err) {
      if (gen !== generation) return
      state = 'idle'
      onState?.(state)
      if (onError) onError(err)
      else throw err
    }
  }

  return {
    speakSentences,
    get state() { return state },
    setSpeed(speed) { if (current) current.speed = clampSpeed(speed) },
    setPitch(pitch) { if (current) current.pitch = clampPitch(pitch) },
    async pause() {
      if (state !== 'speaking') return
      state = 'paused'
      setPausedGate()
      await pause?.()
    },
    async resume() {
      if (state !== 'paused') return
      state = 'speaking'
      releasePausedGate()
      await resume?.()
    },
    async stop() {
      generation++
      state = 'idle'
      releasePausedGate()
      await stop?.()
    },
  }
}

// ---------------------------------------------------------------------
// Native adapter (Capacitor plugin ShelfSortTts) + public API
// ---------------------------------------------------------------------

let pluginRef = null

// SYNCHRONOUS, and callers must not await the result: registerPlugin
// returns a Proxy that answers 'then' with a method wrapper, so the
// proxy is a thenable — returning it from an async function (the old
// pluginPromise IIFE) or awaiting it makes the promise machinery
// call proxy.then(...) as a native method, which never settles.
// That hung every native TTS call (voice download connecting/0
// bytes, Casey 2026-12-14). See getDriveAuthPlugin in drive.js.
function getNativePlugin() {
  if (!pluginRef) {
    if (!Capacitor?.isNativePlatform?.()) throw new TtsUnavailableError()
    pluginRef = registerPlugin('ShelfSortTts')
  }
  return pluginRef
}

/** True only inside the Android app with the ShelfSortTts plugin present. */
export async function isNativeTtsAvailable() {
  try {
    const plugin = getNativePlugin()
    const info = await plugin.getInfo()
    return !!info?.available
  } catch {
    return false
  }
}

export async function listInstalledVoices() {
  try {
    const plugin = getNativePlugin()
    const res = await plugin.listInstalled()
    return res?.voices || []
  } catch (err) {
    if (err instanceof TtsUnavailableError) return []
    throw err
  }
}

export async function isVoiceInstalled(voiceId) {
  const installed = await listInstalledVoices()
  return installed.some((v) => v.id === voiceId)
}

/** Human label for a downloadProgress event (pure; tested). */
export function formatDownloadProgress(e) {
  if (!e) return ''
  const mb = (n) => `${(Number(n || 0) / 1048576).toFixed(1)} MB`
  // 'connecting' now covers the whole CapacitorHttp transfer (no
  // progress events until the body lands), so say that plainly
  // instead of implying a quick connect step.
  if (e.phase === 'connecting') return 'Downloading… (progress shows when complete)'
  if (e.phase === 'extract') return 'Extracting…'
  if (e.phase === 'done') return 'Done'
  if (e.totalBytes > 0) {
    const pct = Math.min(100, Math.round((e.receivedBytes / e.totalBytes) * 100))
    return `${pct}% · ${mb(e.receivedBytes)} / ${mb(e.totalBytes)}`
  }
  return e.receivedBytes ? `Downloading… ${mb(e.receivedBytes)}` : 'Downloading…'
}

/**
 * Absolute-deadline download guard (pure; tested).
 *
 * Casey sat at "Connecting…" indefinitely with a dead Cancel
 * (2026-12-14). The old watchdog reset on ANY progress event, so
 * repeated native "connecting" events (redirects, retry) kept
 * pushing its deadline out. This guard only credits real progress:
 *  - connecting: 120s total from start, connecting events never
 *    extend it. Raised from 30s in build #38: CapacitorHttp
 *    delivers the whole ~67MB body with NO progress events during
 *    transfer, so this phase is the entire download, not a connect.
 *  - download:   30s since receivedBytes last increased (the
 *    chunked write to disk after the body lands)
 *  - extract:    30s since extracted bytes last increased
 * check(now) returns an Error to reject with, or null.
 */
export function createVoiceDownloadGuard({
  startedAt = Date.now(),
  connectingMs = 120_000,
  stallMs = 30_000,
} = {}) {
  let phase = 'connecting'
  let lastReceived = 0
  let lastByteAt = null // first download byte not seen yet
  let extractStartedAt = null
  let lastExtracted = 0
  let lastExtractAt = null
  // Last event seen, verbatim, for the stall error: the generic
  // "could not connect" alone masked WHERE build #36 hung.
  let lastEvent = { phase: 'connecting', receivedBytes: 0, totalBytes: 0 }
  const detail = () => {
    const r = Number(lastEvent.receivedBytes || 0)
    const t = Number(lastEvent.totalBytes || 0)
    return ` (last progress: phase=${lastEvent.phase}, ` +
      `${r}${t > 0 ? ` of ${t}` : ''} bytes)`
  }
  return {
    note(e, now = Date.now()) {
      if (!e?.phase) return
      lastEvent = e
      if (e.phase === 'download') {
        phase = 'download'
        const received = Number(e.receivedBytes || 0)
        if (received > lastReceived) {
          lastReceived = received
          lastByteAt = now
        } else if (lastByteAt === null) {
          // Headers arrived (download phase, 0 bytes): the connecting
          // deadline no longer applies, but bytes must start flowing.
          lastByteAt = now
        }
      } else if (e.phase === 'extract') {
        if (phase !== 'extract') {
          phase = 'extract'
          extractStartedAt = now
          lastExtractAt = now
        }
        const extracted = Number(e.receivedBytes || 0)
        if (extracted > lastExtracted) {
          lastExtracted = extracted
          lastExtractAt = now
        }
      }
      // 'connecting' events deliberately credit nothing.
    },
    check(now = Date.now()) {
      if (phase === 'connecting' && now - startedAt > connectingMs) {
        return new Error(
          `Voice download did not complete within ${Math.round(connectingMs / 1000)} seconds` +
          detail() + '. The whole voice file downloads before progress ' +
          'shows; if this repeats, the app\'s network access may be ' +
          'blocked. Check your connection and tap Download to retry.',
        )
      }
      if (phase === 'download' && lastByteAt !== null && now - lastByteAt > stallMs) {
        return new Error(
          `Voice download stalled — no data for ${Math.round(stallMs / 1000)} seconds` +
          detail() + '. Check your connection and tap Download to retry.',
        )
      }
      if (phase === 'extract' && lastExtractAt !== null && now - lastExtractAt > stallMs) {
        return new Error(
          'Voice install stalled while extracting' + detail() + '. Tap Download to retry.',
        )
      }
      return null
    },
  }
}

// ---------------------------------------------------------------------
// Voice download: CapacitorHttp (native) / fetch (web dev only) ->
// chunked Filesystem write -> native extract
// (pure helpers first; tested in tests/tts.test.mjs)
// ---------------------------------------------------------------------

// Bounded bridge chunks: 3 MiB raw -> 4 MiB base64 per appendFile.
// Multiple of 3 so every non-final chunk's base64 has no padding and
// appends concatenate into the exact tarball bytes (same rule as
// cache.js writeBlobChunked, which writes whole Blobs; here the bytes
// arrive as a stream, so pieces are assembled to chunk size first).
export const VOICE_WRITE_CHUNK_BYTES = 3 * 1024 * 1024

/** Tarball path inside Directory.Data (= filesDir on Android). */
export function voiceTarballPath(voiceId) {
  return `tts-voices/.tmp-${voiceId}.tar.bz2`
}

/** Progress event, same shape the native download used to emit. */
export function voiceDownloadProgress(voiceId, receivedBytes, totalBytes) {
  const total = Number(totalBytes || 0)
  const received = Number(receivedBytes || 0)
  return {
    voiceId,
    phase: 'download',
    receivedBytes: received,
    totalBytes: total,
    fraction: total > 0 ? Math.min(1, received / total) : -1,
  }
}

/**
 * Real-cause error text for the UI. Build #36 showed only the guard's
 * generic "could not connect"; now a fetch TypeError, a filesystem
 * failure, or a native exception (class + message, formatted in
 * Kotlin) reaches Casey verbatim so the next failure is diagnosable
 * from the banner alone.
 */
export function formatVoiceDownloadError(stage, err) {
  const detail = `${err?.name || 'Error'}: ${err?.message || err}`
  if (stage === 'native-http') {
    return `Voice download failed (native-http ${detail}). ` +
      'Check your connection and tap Download to retry.'
  }
  if (stage === 'fetch') {
    return `Voice download failed (fetch ${detail}). ` +
      'Check your connection and tap Download to retry.'
  }
  if (stage === 'write') {
    return `Voice download failed writing the voice file (${detail}). ` +
      'Tap Download to retry.'
  }
  if (stage === 'extract') {
    return `Voice install failed (${detail}). Tap Download to retry.`
  }
  return `Voice download failed (${detail}). Tap Download to retry.`
}

/**
 * Stream tarball bytes to a chunk writer. readChunk() resolves the
 * next Uint8Array or null at EOF; writeChunk(bytes, isFirst) persists
 * one assembled chunk. Network pieces are buffered only until a full
 * chunkBytes (multiple of 3) can be flushed, so peak memory is about
 * one chunk + one network piece at any tarball size, and awaiting
 * writeChunk applies backpressure to the reader. onProgress fires
 * per network piece (guard.note credits real bytes immediately, not
 * only on flush). Rejects on abort, and on a short read when the
 * total is known. Returns total received bytes.
 */
export async function streamVoiceTarball({
  voiceId,
  totalBytes = 0,
  readChunk,
  writeChunk,
  onProgress,
  signal,
  chunkBytes = VOICE_WRITE_CHUNK_BYTES,
}) {
  if (!(chunkBytes > 0) || chunkBytes % 3 !== 0) {
    throw new Error('streamVoiceTarball: chunkBytes must be a positive multiple of 3')
  }
  const pieces = []
  let pendingBytes = 0
  let received = 0
  let wrote = false
  const flush = async (count) => {
    const out = new Uint8Array(count)
    let offset = 0
    while (offset < count) {
      const piece = pieces[0]
      const take = Math.min(piece.length, count - offset)
      out.set(piece.subarray(0, take), offset)
      offset += take
      if (take === piece.length) pieces.shift()
      else pieces[0] = piece.subarray(take)
    }
    pendingBytes -= count
    await writeChunk(out, !wrote)
    wrote = true
  }
  for (;;) {
    if (signal?.aborted) throw signal.reason || new Error('Download cancelled.')
    const chunk = await readChunk()
    if (chunk === null || chunk === undefined) break
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
    if (!bytes.length) continue
    received += bytes.length
    onProgress?.(voiceDownloadProgress(voiceId, received, totalBytes))
    pieces.push(bytes)
    pendingBytes += bytes.length
    while (pendingBytes >= chunkBytes) await flush(chunkBytes)
  }
  // Final partial chunk (its base64 may carry padding — it is last),
  // or a zero-length first write so the file exists for the
  // incomplete-download error path / cleanup.
  if (pendingBytes > 0 || !wrote) await flush(pendingBytes)
  // Short read only: received > total can legitimately happen if a
  // server gzip-encodes despite the .bz2 (fetch decompresses, so
  // bytes exceed content-length) — that tarball is still whole.
  if (totalBytes > 0 && received < totalBytes) {
    const err = new Error(
      `Voice download incomplete: ${received} of ${totalBytes} bytes. ` +
      'Tap Download to retry.',
    )
    err.voiceStage = 'incomplete'
    throw err
  }
  return received
}

/**
 * Normalize a CapacitorHttp responseType:'arraybuffer' body to bytes.
 * Verified against installed @capacitor/core 8.6 / @capacitor/android:
 * HttpResponseType includes 'arraybuffer' and HttpResponse.data is
 * `any` — Android's HttpRequestHandler returns a base64 STRING
 * (Base64.DEFAULT, newline-wrapped) for ARRAY_BUFFER, and the web
 * implementation also returns base64. Other platforms/versions may
 * hand back a real ArrayBuffer, so accept both (plus typed-array
 * views and number arrays). Base64 is decoded in aligned chunks so
 * a ~67MB tarball never needs a second full-size binary string.
 */
export function normalizeVoiceDownloadData(data) {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (Array.isArray(data)) return Uint8Array.from(data)
  if (typeof data === 'string') {
    // Strip whitespace (Android Base64.DEFAULT wraps at 76 chars)
    // and a data: prefix if one ever appears.
    const b64 = data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '')
    if (!b64) return new Uint8Array(0)
    if (b64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(b64)) {
      throw new TypeError(
        `CapacitorHttp returned invalid base64 (${b64.length} chars)`)
    }
    const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
    const out = new Uint8Array((b64.length / 4) * 3 - padding)
    const CHUNK = 4 * 16384 // multiple of 4: decodes independently
    let offset = 0
    for (let i = 0; i < b64.length; i += CHUNK) {
      const bin = atob(b64.slice(i, i + CHUNK))
      for (let j = 0; j < bin.length; j++) out[offset++] = bin.charCodeAt(j)
    }
    return out
  }
  throw new TypeError(
    `CapacitorHttp returned unexpected data type: ${data === null ? 'null' : typeof data}`)
}

/**
 * readChunk() over an in-memory buffer, slicing (views, no copy) —
 * streamVoiceTarball copies each piece into its write chunk and
 * fires progress per slice, so the write phase shows real progress
 * even though the transfer phase could not. Default slice is 1MiB;
 * streamVoiceTarball assembles the 3MiB multiple-of-3 writes.
 */
export function createBufferChunkReader(bytes, sliceBytes = 1024 * 1024) {
  if (!(sliceBytes > 0)) throw new Error('createBufferChunkReader: sliceBytes must be positive')
  let offset = 0
  return async () => {
    if (offset >= bytes.length) return null
    const slice = bytes.subarray(offset, offset + sliceBytes)
    offset += slice.length
    return slice
  }
}

/**
 * Fetch the voice tarball bytes/readChunk. Native: CapacitorHttp
 * whole-body request (no progress, cannot abort — if `signal` fired
 * while it was in flight, the late response is discarded here and
 * nothing is written). Non-native/web dev only: streaming fetch.
 * Returns { readChunk, totalBytes, source } where source is the
 * error stage ('native-http' | 'fetch'). Errors carry the real
 * cause (name/message/HTTP status), never a silent fallback.
 */
export async function fetchVoiceTarball(voice, {
  isNative = false,
  capacitorHttp = null,
  fetchFn = globalThis.fetch,
  signal,
} = {}) {
  if (isNative) {
    let res
    try {
      if (!capacitorHttp?.request) {
        throw new Error('CapacitorHttp unavailable in this build')
      }
      res = await capacitorHttp.request({
        url: voice.url,
        method: 'GET',
        responseType: 'arraybuffer',
        // Bound a wedged socket: connect 30s, read inactivity 30s
        // (readTimeout resets as data arrives). The 120s guard is
        // the overall deadline the UI reports.
        connectTimeout: 30_000,
        readTimeout: 30_000,
      })
    } catch (err) {
      const wrapped = new Error(formatVoiceDownloadError('native-http', err))
      wrapped.voiceStage = 'native-http'
      throw wrapped
    }
    // Cancel/guard fired during the un-abortable request: discard
    // the late response; caller cleanup removes any partial file.
    if (signal?.aborted) throw new Error('Download cancelled.')
    const status = Number(res?.status || 0)
    if (status < 200 || status >= 300) {
      const err = new Error(
        `Voice download failed: HTTP ${status || '(no status)'} ` +
        `downloading the ${voice.name} voice. Tap Download to retry.`)
      err.voiceStage = 'native-http'
      throw err
    }
    let bytes
    try {
      bytes = normalizeVoiceDownloadData(res.data)
    } catch (err) {
      const wrapped = new Error(formatVoiceDownloadError('native-http', err))
      wrapped.voiceStage = 'native-http'
      throw wrapped
    }
    if (signal?.aborted) throw new Error('Download cancelled.')
    // Whole body in hand: its length IS the total (a Content-Length
    // header could disagree after transport decoding and would trip
    // streamVoiceTarball's short-read check on a complete file).
    return {
      readChunk: createBufferChunkReader(bytes),
      totalBytes: bytes.length,
      source: 'native-http',
    }
  }
  // Web dev only — on native this fetch hung (build #38) and is
  // deliberately never used as a fallback there.
  let res
  try {
    res = await fetchFn(voice.url, { signal })
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    const wrapped = new Error(formatVoiceDownloadError('fetch', err))
    wrapped.voiceStage = 'fetch'
    throw wrapped
  }
  if (!res.ok) {
    const err = new Error(
      `Voice download failed: HTTP ${res.status}` +
      `${res.statusText ? ` ${res.statusText}` : ''} ` +
      `downloading the ${voice.name} voice. Tap Download to retry.`)
    err.voiceStage = 'fetch'
    throw err
  }
  const totalBytes = Number(res.headers?.get?.('content-length')) || 0
  let readChunk
  if (res.body?.getReader) {
    const reader = res.body.getReader()
    readChunk = async () => {
      const { done, value } = await reader.read()
      return done ? null : value
    }
  } else {
    let buf = null
    readChunk = async () => {
      if (buf) return null
      buf = new Uint8Array(await res.arrayBuffer())
      return buf
    }
  }
  return { readChunk, totalBytes, source: 'fetch' }
}

// In-flight downloads by voiceId, so Cancel can reject the JS promise
// immediately even if a fetch/filesystem/native call never resolves.
// UI state then resets at once; cleanup continues in the background,
// and a retry awaits the previous operation's settlement before
// touching the same tarball path (no delete-vs-write race).
const activeDownloads = new Map()

/**
 * Download + extract a voice into the native voice store.
 * onProgress({voiceId, receivedBytes, totalBytes, fraction, phase})
 * phase: 'connecting' | 'download' | 'extract' | 'done' ('connecting'
 * is the whole CapacitorHttp transfer — no progress until the body
 * lands, then 'download' is the chunked write). Rejects
 * TtsUnavailableError on web — no browser voice store, no Google
 * fallback, and no silent fallback to a stack that hung (native
 * HttpURLConnection build #36, WebView fetch build #38):
 * CapacitorHttp failures surface as-is, stage 'native-http'.
 * Cancel rejects immediately via the entry race; CapacitorHttp
 * cannot abort, so a late response is discarded and any partial
 * file deleted — it is never written or extracted.
 */
export async function downloadVoice(voiceId, onProgress) {
  const voice = getVoice(voiceId)
  if (!voice) throw new Error(`Unknown voice: ${voiceId}`)
  const previous = activeDownloads.get(voiceId)
  // Guard, watchdog, abort controller, and cancel entry start BEFORE
  // any await, so the 120s connecting deadline and Cancel cover the
  // whole operation from tap to body-landed (Casey sat at
  // "Connecting…" with neither, 2026-12-14).
  const guard = createVoiceDownloadGuard()
  const controller = new AbortController()
  let plugin = null
  let handle = null
  let watchdog = null
  let rejectLocal = null
  const localAbort = new Promise((_, reject) => { rejectLocal = reject })
  const entry = {
    phase: 'connecting',
    extractStarted: false,
    settled: null,
    cancel() {
      // Reject first, then abort: the race must report the cancel /
      // guard error, not the AbortError the abort is about to cause.
      rejectLocal(new Error('Download cancelled.'))
      controller.abort()
    },
  }
  activeDownloads.set(voiceId, entry)
  const stalled = new Promise((_, reject) => {
    watchdog = setInterval(() => {
      const err = guard.check()
      if (err) {
        clearInterval(watchdog)
        reject(err)
        controller.abort()
        // Native cancel only matters once extract is running; before
        // that the JS abort + partial-file delete is the cleanup,
        // and a native cancel flag would poison the next retry.
        if (entry.extractStarted) {
          plugin?.cancelInstallVoice?.({ voiceId }).catch(() => {})
        }
      }
    }, 1_000)
  })
  const emit = (e) => {
    entry.phase = e.phase
    guard.note(e)
    onProgress?.(e)
  }
  const operation = (async () => {
    await previous?.settled?.catch(() => {})
    plugin = getNativePlugin()
    handle = await plugin.addListener('downloadProgress', (e) => {
      if (e.voiceId === voiceId) emit(e)
    })
    const installed = await plugin.listInstalled().catch(() => null)
    const existing = installed?.voices?.find((v) => v.id === voiceId)
    if (existing) return { voiceId, sizeBytes: existing.sizeBytes }
    const path = voiceTarballPath(voiceId)
    if (!Filesystem || !Directory) {
      throw new Error(formatVoiceDownloadError('write',
        new Error('@capacitor/filesystem unavailable')))
    }
    try {
      await Filesystem.mkdir({
        path: 'tts-voices', directory: Directory.Data, recursive: true,
      }).catch(() => {}) // already-exists is fine; writeFile is recursive too
      emit({
        voiceId, phase: 'connecting', receivedBytes: 0, totalBytes: 0, fraction: -1,
      })
      // Native: CapacitorHttp whole-body request. Non-native/web dev
      // only: streaming fetch (fetchVoiceTarball branches; on native
      // there is no fallback to the fetch that hung in build #38).
      const { readChunk, totalBytes, source } = await fetchVoiceTarball(voice, {
        isNative: Boolean(Capacitor?.isNativePlatform?.()),
        capacitorHttp: CapacitorHttp,
        signal: controller.signal,
      })
      // Body landed (native) / headers arrived (web): write-phase
      // progress from here, credited by the guard per slice.
      emit(voiceDownloadProgress(voiceId, 0, totalBytes))
      try {
        await streamVoiceTarball({
          voiceId,
          totalBytes,
          readChunk,
          signal: controller.signal,
          onProgress: emit,
          writeChunk: async (bytes, isFirst) => {
            try {
              const data = bytesToBase64(bytes)
              if (isFirst) {
                await Filesystem.writeFile({
                  path, directory: Directory.Data, data, recursive: true,
                })
              } else {
                await Filesystem.appendFile({ path, directory: Directory.Data, data })
              }
            } catch (err) {
              const wrapped = new Error(formatVoiceDownloadError('write', err))
              wrapped.voiceStage = 'write'
              throw wrapped
            }
          },
        })
      } catch (err) {
        if (err?.name === 'AbortError' || err?.voiceStage) throw err
        throw new Error(formatVoiceDownloadError(source, err))
      }
      if (controller.signal.aborted) throw new Error('Download cancelled.')
      entry.phase = 'extract'
      entry.extractStarted = true
      try {
        return await plugin.installVoiceTarball({ voiceId })
      } catch (err) {
        // Native rejects as "<exception class>: <message>".
        throw new Error(formatVoiceDownloadError('extract', err))
      }
    } catch (err) {
      // Partial tarball cleanup is JS's job until extract starts;
      // after that the native installer deletes it in its finally.
      if (!entry.extractStarted && Filesystem) {
        await Filesystem.deleteFile({ path, directory: Directory.Data }).catch(() => {})
      }
      if (err?.name === 'AbortError') throw new Error('Download cancelled.')
      throw err
    }
  })()
  entry.settled = operation
  try {
    const res = await Promise.race([operation, stalled, localAbort])
    onProgress?.({ voiceId, phase: 'done', fraction: 1, ...res })
    return res
  } finally {
    if (watchdog) clearInterval(watchdog)
    if (activeDownloads.get(voiceId) === entry) activeDownloads.delete(voiceId)
    await handle?.remove?.().catch(() => {})
  }
}

export async function cancelVoiceDownload(voiceId) {
  // Reject/abort the JS side first: the Download button must come
  // back even if a fetch or native call is wedged. The operation's
  // own cleanup deletes the partial tarball.
  const entry = activeDownloads.get(voiceId)
  entry?.cancel()
  // Native cancel only once extract is running (or if no JS download
  // is tracked, e.g. an orphaned extract): cancelling native during
  // the JS download would leave a stale cancel flag that the next
  // install would trip over. installVoiceTarball also clears any
  // stale flag when it starts, belt and braces.
  if (entry && !entry.extractStarted) return
  const plugin = getNativePlugin()
  return plugin.cancelInstallVoice({ voiceId })
}

export async function deleteVoice(voiceId) {
  const plugin = getNativePlugin()
  return plugin.deleteVoice({ voiceId })
}

function createNativeEngine() {
  let pluginRef = null
  let endResolve = null
  let listenersReady = null

  // Sync accessor + separate listener-ready promise: returning the
  // plugin proxy from an async function would hang (thenable proxy,
  // see getNativePlugin). Callers: const p = plugin(); await ready()
  function plugin() {
    pluginRef = pluginRef || getNativePlugin()
    if (!listenersReady) {
      listenersReady = (async () => {
        await pluginRef.addListener('playbackEnded', () => {
          const r = endResolve; endResolve = null; r?.()
        })
        await pluginRef.addListener('playbackError', (e) => {
          const r = endResolve; endResolve = null
          r?.(new Error(e?.message || 'TTS playback failed'))
        })
      })()
    }
    return pluginRef
  }
  const ready = () => listenersReady

  return createTtsEngine({
    async ensureVoice(voiceId) {
      const p = plugin(); await ready()
      await p.loadVoice({ voiceId })
    },
    async synthesize(text, { voiceId, speed }) {
      const p = plugin(); await ready()
      return p.synthesize({ text, voiceId, speed })
    },
    async play(uri, { pitch }) {
      const p = plugin(); await ready()
      const ended = new Promise((resolve, reject) => {
        endResolve = (err) => (err ? reject(err) : resolve())
      })
      await p.play({ uri, pitch })
      return ended
    },
    async pause() { await plugin().pausePlayback() },
    async resume() { await plugin().resumePlayback() },
    async stop() {
      const r = endResolve; endResolve = null; r?.()
      try { await plugin().stop() } catch { /* already stopped/web */ }
    },
  })
}

let defaultEngine = null
export function getTtsEngine() {
  if (!defaultEngine) defaultEngine = createNativeEngine()
  return defaultEngine
}

/** Speak sentences with the native engine. See createTtsEngine. */
export function speakSentences(sentences, opts) {
  return getTtsEngine().speakSentences(sentences, opts)
}
export function pauseTts() { return getTtsEngine().pause() }
export function resumeTts() { return getTtsEngine().resume() }
export function stopTts() { return getTtsEngine().stop() }

/** Speak the preview line in a voice (must already be downloaded). */
export async function previewVoice(voiceId, { speed = 1, pitch = 1 } = {}) {
  if (!(await isVoiceInstalled(voiceId))) {
    throw new Error('Download this voice first to hear a preview.')
  }
  const engine = getTtsEngine()
  await engine.stop()
  return engine.speakSentences([PREVIEW_SENTENCE], { voiceId, speed, pitch })
}
