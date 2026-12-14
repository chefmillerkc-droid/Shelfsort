// Offline neural TTS for the ShelfSort EPUB reader (Casey, 2026-12-13).
//
// Voices are Piper VITS models run on-device by sherpa-onnx through the
// local Capacitor plugin in native/tts-plugin/ (ShelfSortTts). Nothing
// here ever falls back to speechSynthesis / Google TTS — Casey rejected
// that voice ("just spitting sounds out"). On web (or if the native
// plugin is missing) every speaking/downloading call rejects with
// TtsUnavailableError so the UI can say so plainly.
//
// Download + extract are native streaming (2026-12-14): plugin
// installVoice({voiceId,url}) -> VoiceInstaller HttpURLConnection
// streams the ~67MB tarball to filesDir/tts-voices/.tmp-<voiceId>.tar.bz2
// with downloadProgress events (receivedBytes/totalBytes), then
// extracts (Apache Commons Compress; neither JS nor Android ships
// bzip2) to filesDir/tts-voices/<voiceId>/. Earlier stacks all hung
// or failed on Casey's phone: native download calls never settled
// while the thenable plugin proxy was returned from async JS (fixed:
// getNativePlugin is synchronous), WebView fetch failed CORS, and
// CapacitorHttp HEAD worked (461ms) but its whole-body 64MB
// arraybuffer/base64 bridge transfer never completed in 120s
// (guard phase=connecting, 0 bytes). Streaming to disk avoids the
// bridge entirely; no silent fallback to a failed stack.
// That store is SEPARATE from the book cache (lib/cache.js):
// voices are user-installed, never LRU-evicted by book downloads, and
// deleting a voice is an explicit user action. See TTS.md.
//
// This module is import-safe in Node (tests/tts.test.mjs): Capacitor
// packages import cleanly there and are only called on native; the
// queue engine takes injectable synth/player adapters.

// Static Capacitor import (dynamic package import() is avoided on
// device, 2026-12-14).
import { Capacitor, registerPlugin } from '@capacitor/core'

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
 * Exact sentence->page breaks for TTS auto page-turn.
 * pages: paginated [{text}] (Reader pages); sentences:
 * splitSentences(chapter.text). Both streams are the same chapter
 * text with whitespace collapsed, so cumulative offsets align when
 * each unit is counted with its single joining space. A sentence
 * belongs to the page where its START offset falls; breaks[i] is
 * the first sentence index starting on page i (a sentence spanning
 * a page boundary keeps the reader on its starting page). Pages
 * with no starting sentence (image page, or wholly inside one long
 * sentence) repeat the next sentence index, so the page lookup
 * (last break <= sentence) skips them. Replaces the char-share
 * approximation that turned pages early/randomly on device
 * (Casey 2026-12-14).
 */
export function pageBreaksForSentences(pages, sentences) {
  if (!pages?.length || !sentences?.length) return [0]
  const starts = []
  let acc = 0
  for (const sent of sentences) {
    starts.push(acc)
    acc += String(sent || '').length + 1
  }
  const breaks = []
  let pageEnd = 0
  let si = 0
  for (const pg of pages) {
    breaks.push(si)
    const text = String(pg?.text || '')
    if (text) pageEnd += text.length + 1
    while (si < sentences.length && starts[si] < pageEnd) si++
  }
  return breaks
}

/**
 * Wrap the spoken sentence in <mark class="ss-tts-hl"> inside page
 * HTML. The sentence comes from chapter textContent (decoded
 * entities, smart punctuation, collapsed whitespace) while the page
 * is raw EPUB HTML (&amp; / &#8217; entities, <em> tags between or
 * inside words), so a literal regex of the sentence never matches —
 * nothing highlighted on device (Casey 2026-12-14). Instead build a
 * word pattern: words joined by a separator that swallows tags,
 * entities and punctuation. Falls back to a prefix (sentence runs
 * off the page bottom) or suffix (sentence started on the previous
 * page) so a spanning sentence still marks its visible part.
 */
const HL_SEPARATOR = '(?:<[^>]+>|&[a-zA-Z#0-9]+;|[^A-Za-z0-9])+?'
function hlWordPattern(word) {
  return word.split('').map((ch) => {
    if (ch === "'" || ch === '\u2019' || ch === '\u2018') {
      return "(?:['\u2018\u2019]|&#0*39;|&#0*8217;|&apos;|&rsquo;|&lsquo;)"
    }
    return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }).join('(?:<[^>]+>)*')
}
export function highlightSentenceInHtml(html, sentence) {
  if (!html || !sentence) return html
  const words = String(sentence).match(/[A-Za-z0-9]+(?:['\u2018\u2019][A-Za-z]+)?/g) || []
  if (words.length < 2) return html
  const attempts = []
  const seen = new Set()
  const add = (ws) => {
    if (ws.length < 2) return
    const key = ws.join(' ')
    if (!seen.has(key)) { seen.add(key); attempts.push(ws) }
  }
  add(words.slice(0, 60))
  for (const n of [16, 12, 8, 5, 3]) {
    add(words.slice(0, n))
    add(words.slice(-n))
  }
  for (const ws of attempts) {
    try {
      const re = new RegExp(ws.map(hlWordPattern).join(HL_SEPARATOR), 'i')
      if (re.test(html)) {
        return html.replace(re, (m) => `<mark class="ss-tts-hl">${m}</mark>`)
      }
    } catch { /* try next attempt */ }
  }
  return html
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
  if (e.phase === 'connecting') return 'Connecting…'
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
 *  - connecting: 30s total from start, connecting events never
 *    extend it (native streaming emits download progress once
 *    headers/bytes arrive, so connecting is a real connect again).
 *  - download:   30s since receivedBytes last increased
 *  - extract:    120s since extracted bytes last increased.
 *    Separate, longer deadline: native now reports extract progress
 *    per chunk (~5/sec), but bzip2-decompressing the single ~60MB
 *    Piper .onnx is slow CPU work on device and a 30s window
 *    false-fired mid-extract (2026-12-14) — 120s is a backstop for
 *    a truly wedged extract, not a pace expectation.
 * check(now) returns an Error to reject with, or null.
 */
export function createVoiceDownloadGuard({
  startedAt = Date.now(),
  connectingMs = 30_000,
  stallMs = 30_000,
  extractStallMs = 120_000,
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
          `Voice download could not connect within ${Math.round(connectingMs / 1000)} seconds` +
          detail() + '. Check your connection and tap Download to retry.',
        )
      }
      if (phase === 'download' && lastByteAt !== null && now - lastByteAt > stallMs) {
        return new Error(
          `Voice download stalled — no data for ${Math.round(stallMs / 1000)} seconds` +
          detail() + '. Check your connection and tap Download to retry.',
        )
      }
      if (phase === 'extract' && lastExtractAt !== null && now - lastExtractAt > extractStallMs) {
        return new Error(
          `Voice install stalled while extracting — no progress for ` +
          `${Math.round(extractStallMs / 1000)} seconds` +
          detail() + '. Tap Download to retry.',
        )
      }
      return null
    },
  }
}

// ---------------------------------------------------------------------
// Voice download: native streaming installVoice (download + extract)
// ---------------------------------------------------------------------

/** Progress event shape emitted by the native installer. */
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
 * Real-cause error text for the UI: native rejects arrive as
 * "<exception class>: <message>" (formatted in Kotlin) and reach
 * Casey verbatim so the next failure is diagnosable from the banner.
 */
export function formatVoiceDownloadError(stage, err) {
  const detail = `${err?.name || 'Error'}: ${err?.message || err}`
  if (stage === 'extract') {
    return `Voice install failed (${detail}). Tap Download to retry.`
  }
  return `Voice download failed (${detail}). ` +
    'Check your connection and tap Download to retry.'
}

// In-flight downloads by voiceId, so Cancel can reject the JS promise
// immediately even if a native call never resolves. UI state then
// resets at once; native cleanup continues in the background, and a
// retry awaits the previous operation's settlement first.
const activeDownloads = new Map()

/**
 * Download + extract a voice into the native voice store via the
 * plugin's streaming installVoice({voiceId,url}) (HttpURLConnection
 * to disk, progress events receivedBytes/totalBytes, then extract).
 * onProgress({voiceId, receivedBytes, totalBytes, fraction, phase})
 * phase: 'connecting' | 'download' | 'extract' | 'done'. Guard:
 * 30s connecting deadline, 30s download stall since receivedBytes
 * increased, 120s extract stall since extracted bytes increased.
 * Rejects TtsUnavailableError on web — no browser voice store, no
 * Google fallback, no silent fallback to CapacitorHttp whole-body
 * (64MB base64 bridge transfer never completed, 2026-12-14) or
 * WebView fetch (CORS). Cancel rejects immediately via the entry
 * race and calls native cancelInstallVoice (disconnect + flag).
 */
export async function downloadVoice(voiceId, onProgress) {
  const voice = getVoice(voiceId)
  if (!voice) throw new Error(`Unknown voice: ${voiceId}`)
  const previous = activeDownloads.get(voiceId)
  // Guard, watchdog, and cancel entry start BEFORE any await, so the
  // connecting deadline and Cancel cover the whole operation.
  const guard = createVoiceDownloadGuard()
  let plugin = null
  let handle = null
  let watchdog = null
  let rejectLocal = null
  const localAbort = new Promise((_, reject) => { rejectLocal = reject })
  const entry = {
    phase: 'connecting',
    nativeStarted: false,
    settled: null,
    cancel() { rejectLocal(new Error('Download cancelled.')) },
  }
  activeDownloads.set(voiceId, entry)
  const stalled = new Promise((_, reject) => {
    watchdog = setInterval(() => {
      const err = guard.check()
      if (err) {
        clearInterval(watchdog)
        reject(err)
        if (entry.nativeStarted) {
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
    // Synchronous plugin obtain: awaiting/returning the thenable
    // proxy from async code hangs forever (2026-12-14).
    plugin = getNativePlugin()
    handle = await plugin.addListener('downloadProgress', (e) => {
      if (e.voiceId === voiceId) emit(e)
    })
    const installed = await plugin.listInstalled().catch(() => null)
    const existing = installed?.voices?.find((v) => v.id === voiceId)
    if (existing) return { voiceId, sizeBytes: existing.sizeBytes }
    emit({
      voiceId, phase: 'connecting', receivedBytes: 0, totalBytes: 0, fraction: -1,
    })
    entry.nativeStarted = true
    try {
      return await plugin.installVoice({ voiceId, url: voice.url })
    } catch (err) {
      if (/cancel/i.test(String(err?.message || err))) {
        throw new Error('Download cancelled.')
      }
      // Native rejects as "<exception class>: <message>".
      throw new Error(formatVoiceDownloadError('native', err))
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
  // Reject the JS side first: the Download button must come back
  // even if a native call is wedged.
  const entry = activeDownloads.get(voiceId)
  entry?.cancel()
  // Native cancel once installVoice has started (or if no JS
  // download is tracked, e.g. an orphaned install). Before that a
  // native cancel flag could poison the next attempt; installVoice
  // also clears stale flags when entered, belt and braces.
  if (entry && !entry.nativeStarted) return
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
