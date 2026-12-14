// playerEngine.js — robust audiobook playback engine for ShelfSort.
//
// Crash-avoidance rules (Casey: "audiobook player crashed every time"):
//  1. NEVER read a whole audiobook into the JS heap. A 590-664MB M4B
//     is played from an object URL over the already-cached Blob (the
//     browser streams/seeks inside it; no copy is made), or, on
//     native, from a file URI handed straight to ExoPlayer via
//     nativeAudio.createAudioController. Metadata/chapters are read
//     by seeking MP4 box headers and fetching only mvhd/ilst/chpl
//     (kilobytes), never mdat and never the whole moov (13MB+ of
//     sample tables on the Mistborn files).
//  2. Do NOT use nativeAudio's HTML path: it takes an ArrayBuffer
//     (`fileBuf`) and copies it into a new Blob — a second 600MB in
//     heap — and it currently references an undefined `mimeFor()`,
//     so that path throws. We use nativeAudio ONLY for its native
//     (file-URI) controller, and our own HTML5 controller for blobs.
//     (Fixing nativeAudio.js is outside this module's ownership.)
//  3. Every failure is a state, not a throw: load/play errors surface
//     in state.error with one automatic reload-at-position attempt,
//     then a manual retry().
//  4. Position saves are throttled (5s) + flushed on pause/seek/close,
//     so a 4x/second timeupdate never hammers Drive/IndexedDB.
//
// Native note for the cache layer: on Android the cache MUST hand us
// a file URI (blobOrUri as a string, or item.audioFileUri) to get
// ExoPlayer + lock-screen/screen-off playback. A Blob on native
// still plays (HTML5 in the WebView) but has no background service.
import {
  parseAudio, parseMp3Tags, formatTime, locateCovrImage, id3TagSize,
  MAX_COVER_BYTES, bytesToDataUrl,
} from './audio.js'
import { mapChapters, audioChapterAtTime } from './readalong.js'
// Static Capacitor + nativeAudio imports: dynamic package import()
// hung on device (2026-12-14); no cycle (nativeAudio imports neither
// playerEngine nor audio/readalong).
import { Capacitor } from '@capacitor/core'
import { createAudioController } from './nativeAudio.js'

export { formatTime }
export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2]
export const SLEEP_OPTIONS = [
  { id: 'off', label: 'Off' },
  { id: '15', label: '15 minutes', minutes: 15 },
  { id: '30', label: '30 minutes', minutes: 30 },
  { id: '45', label: '45 minutes', minutes: 45 },
  { id: '60', label: '60 minutes', minutes: 60 },
  { id: 'chapter', label: 'End of chapter' },
]
const POSITION_SAVE_MS = 5000
const MAX_BOX_READ = 1024 * 1024 // cap any single metadata box read

/* ---------------- pure helpers (unit-tested) ---------------- */

export function percentComplete(position, duration) {
  if (!duration || !Number.isFinite(duration) || duration <= 0) return 0
  return Math.max(0, Math.min(100, Math.floor((position / duration) * 100)))
}

// "19 hrs 45 mins left" / "11 mins left" / "40 secs left" (Play Books style)
export function timeLeftLabel(position, duration) {
  if (!duration || !Number.isFinite(duration)) return ''
  const left = Math.max(0, Math.round(duration - (position || 0)))
  const h = Math.floor(left / 3600)
  const m = Math.floor((left % 3600) / 60)
  const s = left % 60
  if (h > 0) return `${h} hr${h === 1 ? '' : 's'} ${m} min${m === 1 ? '' : 's'} left`
  if (m > 0) return `${m} min${m === 1 ? '' : 's'} left`
  return `${s} sec${s === 1 ? '' : 's'} left`
}

export function chapterEnd(chapters, index, duration) {
  if (!chapters || index < 0 || index >= chapters.length) return duration || null
  const next = chapters[index + 1]
  return next ? next.start : (duration || null)
}

// Pure sleep-timer decision. option: 'off' | minutes(number|string) |
// 'chapter'. Returns { fireAtMs } for timed, { fireAtPosition } for
// end-of-chapter, or null for off/unresolvable.
export function computeSleepTarget(option, { nowMs = Date.now(), position = 0, chapters = [], duration = 0 } = {}) {
  if (option === 'off' || option === null || option === undefined) return null
  if (option === 'chapter') {
    const idx = audioChapterAtTime(chapters, position)
    const end = chapterEnd(chapters, idx, duration)
    return end && end > position ? { kind: 'chapter', fireAtPosition: end } : null
  }
  const minutes = Number(option)
  if (!Number.isFinite(minutes) || minutes <= 0) return null
  return { kind: 'timer', minutes, fireAtMs: nowMs + minutes * 60000 }
}

export function sleepRemainingSec(target, { nowMs = Date.now(), position = 0, rate = 1 } = {}) {
  if (!target) return null
  if (target.kind === 'timer') return Math.max(0, (target.fireAtMs - nowMs) / 1000)
  // Chapter end approaches at playback rate.
  return Math.max(0, (target.fireAtPosition - position) / (rate || 1))
}

export function sleepDue(target, { nowMs = Date.now(), position = 0 } = {}) {
  if (!target) return false
  if (target.kind === 'timer') return nowMs >= target.fireAtMs
  return position >= target.fireAtPosition - 0.25
}

// Inverse of readalong.mapChapters (which maps epubIdx -> audioIdx):
// given the current audio chapter, which EPUB chapter should show?
export function epubChapterForAudio(epubChapters, audioChapters, audioIndex) {
  if (!epubChapters || !epubChapters.length || audioIndex < 0) return -1
  const mapping = mapChapters(epubChapters, audioChapters || [])
  const exact = mapping.indexOf(audioIndex)
  if (exact >= 0) return exact
  // Nearest EPUB chapter mapped at-or-before this audio chapter.
  let best = -1
  mapping.forEach((a, e) => { if (a >= 0 && a <= audioIndex) best = e })
  if (best >= 0) return best
  // Audio chapters precede every mapped EPUB chapter (front matter):
  // proportional position is the least-wrong chapter-level guess.
  if (audioChapters && audioChapters.length > 1) {
    return Math.min(epubChapters.length - 1,
      Math.floor((audioIndex / audioChapters.length) * epubChapters.length))
  }
  return 0
}

/* -------- tolerant Nero chpl parsing (supplements audio.js) -------- */
// audio.js parseChpl tries header skips 0/4/5/8. The Mistborn M4Bs
// (ffmpeg Nero layout: version/flags 4B, reserved 1B, count u32,
// then u64 start in 100ns + u8 title length + title) need skip 9,
// so parseAudio returns chapters=[] for them. This parser tries all
// plausible layouts and validates monotonic starts within duration.
export function parseChplContent(bytes, durationSec) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = bytes.byteLength
  for (const skip of [9, 8, 13, 5, 4, 0]) {
    if (skip + 9 > end) continue
    // Count, when present, is the u32 just before the first entry
    // (or at offset 4 in some layouts); accept only sane values.
    let count = null
    for (const at of [skip - 4, 4, 5]) {
      if (at >= 0 && at + 4 <= end) {
        const c = dv.getUint32(at, false)
        if (c > 0 && c < 2000) { count = c; break }
      }
    }
    const chapters = []
    let pos = skip
    let ok = true
    let last = -1
    while (pos + 9 <= end && (count === null || chapters.length < count)) {
      const startRaw = Number(dv.getBigUint64(pos, false))
      const titleLen = dv.getUint8(pos + 8)
      if (titleLen === 0 || titleLen > 200 || pos + 9 + titleLen > end) { ok = false; break }
      let title = ''
      for (let i = 0; i < titleLen; i++) title += String.fromCharCode(dv.getUint8(pos + 9 + i))
      if (!/^[\x20-\x7e\u00a0-\uffff]+$/.test(title)) { ok = false; break }
      let start = startRaw / 10000000 // 100ns (ffmpeg Nero)
      if (durationSec && start > durationSec * 1.5) start = startRaw / 10000
      if (durationSec && start > durationSec * 1.5) start = startRaw
      if (start < last || (durationSec && start > durationSec + 1)) { ok = false; break }
      last = start
      chapters.push({ title: title.trim() || `Chapter ${chapters.length + 1}`, start })
      pos += 9 + titleLen
    }
    if (ok && chapters.length >= 1 && (count === null || chapters.length === count)) return chapters
  }
  return []
}

/* -------- MP4 metadata by box-header seeking (tiny reads) -------- */
// blobLike: { size, slice(start,end) -> { arrayBuffer() } } — a real
// Blob in the app, an fs-backed shim in tests.
async function readSlice(blob, start, length) {
  const end = Math.min(blob.size, start + length)
  if (end <= start) return new Uint8Array(0)
  return new Uint8Array(await blob.slice(start, end).arrayBuffer())
}

async function readBoxHeader(blob, off, limit) {
  if (off + 8 > limit || off + 8 > blob.size) return null
  const h = await readSlice(blob, off, 16)
  if (h.length < 8) return null
  const dv = new DataView(h.buffer, h.byteOffset, h.byteLength)
  let size = dv.getUint32(0, false)
  const type = String.fromCharCode(h[4], h[5], h[6], h[7])
  let header = 8
  if (size === 1) { if (h.length < 16) return null; size = Number(dv.getBigUint64(8, false)); header = 16 }
  else if (size === 0) size = limit - off
  if (size < header || off + size > limit + 1) return null
  return { type, start: off, size, header, dataStart: off + header, dataEnd: off + size }
}

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'udta', 'tref'])
async function walkRemote(blob, start, end, depth, out) {
  if (depth > 6) return
  let off = start
  let guard = 0
  while (off + 8 <= end && guard++ < 512) {
    const box = await readBoxHeader(blob, off, end)
    if (!box) break
    out.push(box)
    if (CONTAINERS.has(box.type)) await walkRemote(blob, box.dataStart, box.dataEnd, depth + 1, out)
    else if (box.type === 'meta') await walkRemote(blob, box.dataStart + 4, box.dataEnd, depth + 1, out)
    off += box.size
  }
}

function makeBox(type, payload) {
  const out = new Uint8Array(8 + payload.length)
  new DataView(out.buffer).setUint32(0, out.length, false)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff
  out.set(payload, 8)
  return out
}
function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) { out.set(p, off); off += p.length }
  return out
}

// covr item -> typed image Blob via slice (no byte copy for a real
// Blob; fs-shim blobs in tests get their bytes read once). Reads
// only the item/data headers + 16 magic bytes to locate the image.
async function extractCovrBlob(blob, item) {
  try {
    if (item.size > MAX_COVER_BYTES + 4096) return null
    const head = await readSlice(blob, item.start, Math.min(item.size, 64))
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength)
    const img = locateCovrImage(dv, 0, item.size)
    if (!img) return null
    const start = item.start + img.start
    const end = item.start + img.end
    const sliced = blob.slice(start, end, img.mime)
    if (typeof Blob !== 'undefined' && sliced instanceof Blob && sliced.size === end - start) {
      return sliced
    }
    const bytes = await readSlice(blob, start, end - start)
    return typeof Blob !== 'undefined' ? new Blob([bytes], { type: img.mime }) : null
  } catch {
    return null
  }
}

// Read title/author/duration/chapters/cover from a Blob WITHOUT
// loading it. MP4: seek box headers, fetch only mvhd + ilst text
// items + chpl, rebuild a miniature moov and let parseAudio do its
// normal job; fall back to parseChplContent when parseAudio finds
// no chapters. The covr image is returned as coverBlob — a typed
// Blob.slice of the source (no byte copy) when the source is a real
// Blob. MP3: the ID3 tag only (header-declared size, capped).
// Anything else: empty metadata, no throw.
export async function readAudioMetadata(blob, fallbackName = 'Unknown audiobook') {
  const empty = { title: '', author: '', durationSec: null, chapters: [], coverBlob: null }
  if (!blob || typeof blob.slice !== 'function' || !blob.size) return empty
  try {
    if (/\.mp3$/i.test(fallbackName)) {
      const header = await readSlice(blob, 0, 10)
      const tagSize = id3TagSize(header)
      const head = await readSlice(blob, 0,
        tagSize ? Math.min(tagSize, MAX_COVER_BYTES + MAX_BOX_READ) : MAX_BOX_READ)
      const tags = parseMp3Tags(head.buffer.slice(head.byteOffset, head.byteOffset + head.byteLength), fallbackName)
      const coverBlob = tags.cover && typeof Blob !== 'undefined'
        ? new Blob([tags.cover.bytes], { type: tags.cover.mime })
        : null
      return {
        title: tags.title || '', author: tags.author || '',
        durationSec: null, chapters: [], coverBlob,
      }
    }
    const boxes = []
    await walkRemote(blob, 0, blob.size, 0, boxes)
    const mvhd = boxes.find((b) => b.type === 'mvhd')
    const ilst = boxes.find((b) => b.type === 'ilst')
    const chpl = boxes.find((b) => b.type === 'chpl')
    if (!mvhd && !ilst && !chpl) return empty

    const parts = []
    let coverBlob = null
    if (mvhd) parts.push(makeBox('mvhd', await readSlice(blob, mvhd.dataStart, Math.min(mvhd.size - mvhd.header, 1024))))
    const udtaParts = []
    if (ilst) {
      // Fetch ilst children individually, capping each text item.
      // covr: read only its item header + data-box header + magic
      // bytes to locate the image, then slice it out of the Blob.
      const items = []
      let off = ilst.dataStart
      let guard = 0
      while (off + 8 <= ilst.dataEnd && guard++ < 128) {
        const item = await readBoxHeader(blob, off, ilst.dataEnd)
        if (!item) break
        if (item.type === 'covr' && !coverBlob) {
          coverBlob = await extractCovrBlob(blob, item)
        } else if (item.type !== 'covr' && item.size <= 65536) {
          items.push(await readSlice(blob, item.start, item.size))
        }
        off += item.size
      }
      if (items.length) {
        const metaPayload = concatBytes([new Uint8Array(4), makeBox('ilst', concatBytes(items))])
        udtaParts.push(makeBox('meta', metaPayload))
      }
    }
    let chplContent = null
    if (chpl && chpl.size - chpl.header <= MAX_BOX_READ) {
      chplContent = await readSlice(blob, chpl.dataStart, chpl.size - chpl.header)
      udtaParts.push(makeBox('chpl', chplContent))
    }
    if (udtaParts.length) parts.push(makeBox('udta', concatBytes(udtaParts)))
    const synth = makeBox('moov', concatBytes(parts))
    const meta = parseAudio(synth.buffer.slice(synth.byteOffset, synth.byteOffset + synth.byteLength), fallbackName)
    let chapters = meta.chapters || []
    if (!chapters.length && chplContent) chapters = parseChplContent(chplContent, meta.durationSec)
    return {
      title: meta.titleFromFilename ? '' : (meta.title || ''),
      author: meta.author || '',
      durationSec: meta.durationSec || null,
      chapters,
      coverBlob,
    }
  } catch {
    return empty // metadata is best-effort; playback must not depend on it
  }
}


/* -------- source resolution (unit-tested) -------- */
// Local imports arrive as File/Blob (often type '' or a generic type
// for .m4a/.m4b on Android); Drive cache gives a Blob; native store
// gives a file URI. Resolve all shapes, and give MP4-family audio an
// explicit audio/mp4 type so the WebView <audio> element accepts it.
export function audioMimeFor(name = '', type = '') {
  const ext = String(name).split('.').pop().toLowerCase()
  if (ext === 'mp3') return 'audio/mpeg'
  if (ext === 'm4a' || ext === 'm4b' || ext === 'mp4' || ext === 'aac') return 'audio/mp4'
  if (type && type.startsWith('audio/')) return type === 'audio/x-m4a' ? 'audio/mp4' : type
  return ''
}
export function resolveAudioSource(item = {}, blobOrUri) {
  let blob = null
  let uri = null
  if (blobOrUri && typeof blobOrUri === 'object' && typeof blobOrUri.slice === 'function') blob = blobOrUri
  else if (typeof blobOrUri === 'string') uri = blobOrUri
  else if (blobOrUri && typeof blobOrUri === 'object') {
    if (blobOrUri.blob) blob = blobOrUri.blob
    if (blobOrUri.uri) uri = blobOrUri.uri
  }
  if (!uri && item && item.audioFileUri) uri = item.audioFileUri
  const name = (item && (item.name || item.title)) || (blob && blob.name) || ''
  const mime = audioMimeFor(name, blob && blob.type)
  // Re-wrap (no byte copy — Blob parts are referenced) when the type
  // is missing/generic, e.g. Android file picker .m4a with type ''.
  if (blob && mime && blob.type !== mime && typeof Blob !== 'undefined') {
    try { blob = new Blob([blob], { type: mime }) } catch { /* keep original */ }
  }
  return { blob, uri, mime, name }
}
export function describePlaybackError(err) {
  if (!err) return ''
  const parts = []
  if (typeof err === 'object') {
    if (err.code != null) parts.push(`code ${err.code}`)
    if (err.message) parts.push(String(err.message))
    else if (err.name) parts.push(String(err.name))
    if (!parts.length) { try { parts.push(JSON.stringify(err).slice(0, 200)) } catch { /* ignore */ } }
  } else parts.push(String(err))
  return parts.join(' — ').slice(0, 300)
}

/* ---------------- engine ---------------- */


export function createPlayerEngine(opts = {}) {
  const {
    item = {}, coverUrl = '', initialPosition = 0,
    epubChapters = null,
    onPosition, onChapterChange, onState,
  } = opts
  const { blob, uri } = resolveAudioSource(item, opts.blobOrUri ?? opts.blob)
  const title = item.title || item.name || 'Audiobook'
  const author = item.author || ''

  const state = {
    mode: 'loading', // 'native' | 'html' | 'loading' | 'error'
    playing: false,
    position: Number.isFinite(initialPosition) ? Math.max(0, initialPosition) : 0,
    duration: 0,
    rate: 1,
    title, author, coverUrl: coverUrl || item.coverUrl || '',
    chapters: [],
    chapterIndex: -1,
    chapter: null,
    epubChapterIndex: -1,
    epubChapter: null,
    sleep: null, // { option, target, remainingSec }
    error: '',
    errorDetail: '',
    recovered: false,
  }
  let controller = null // native controller from nativeAudio, or html shim below
  let audioEl = null
  let objectUrl = null
  let coverObjectUrl = null // embedded cover; revoked on destroy
  let embeddedCoverBlob = null
  let destroyed = false
  let recoveredOnce = false
  let lastSaveAt = 0
  let lastChapterIndex = -2
  let sleepTimer = null
  const listeners = new Set()
  if (onState) listeners.add(onState)

  function emit() {
    if (destroyed) return
    const snap = { ...state }
    listeners.forEach((fn) => { try { fn(snap) } catch { /* listener bug must not kill playback */ } })
  }
  function savePosition(force = false) {
    const now = Date.now()
    if (!force && now - lastSaveAt < POSITION_SAVE_MS) return
    lastSaveAt = now
    if (onPosition) { try { onPosition(state.position, state.duration) } catch { /* ignore */ } }
  }
  function updateChapter() {
    const idx = audioChapterAtTime(state.chapters, state.position)
    state.chapterIndex = idx
    state.chapter = idx >= 0 ? state.chapters[idx] : null
    if (epubChapters && epubChapters.length) {
      const eIdx = epubChapterForAudio(epubChapters, state.chapters, idx)
      state.epubChapterIndex = eIdx
      state.epubChapter = eIdx >= 0 ? epubChapters[eIdx] : null
    }
    if (idx !== lastChapterIndex) {
      const first = lastChapterIndex === -2
      lastChapterIndex = idx
      if (!first && onChapterChange) {
        try { onChapterChange(state.epubChapter, state.chapter, idx) } catch { /* ignore */ }
      }
    }
  }
  function setPosition(pos, dur) {
    if (Number.isFinite(pos)) state.position = Math.max(0, pos)
    if (Number.isFinite(dur) && dur > 0) state.duration = dur
    updateChapter()
    savePosition(false)
    updateMediaSessionPosition()
    emit()
  }
  function setPlaying(playing) {
    state.playing = playing
    if (!playing) savePosition(true)
    if (typeof navigator !== 'undefined' && navigator.mediaSession) {
      try { navigator.mediaSession.playbackState = playing ? 'playing' : 'paused' } catch { /* ignore */ }
    }
    emit()
  }

  /* MediaSession (web/HTML path; native plugin owns its own) */
  function setupMediaSession() {
    if (state.mode === 'native') return
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    try {
      if (typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: state.title, artist: state.author || 'Unknown author',
          album: item.series || 'ShelfSort',
          artwork: state.coverUrl ? [{ src: state.coverUrl }] : [],
        })
      }
      const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn) } catch { /* unsupported */ } }
      set('play', () => engine.play())
      set('pause', () => engine.pause())
      set('seekbackward', (d) => engine.skip(-(d.seekOffset || 30)))
      set('seekforward', (d) => engine.skip(d.seekOffset || 30))
      set('seekto', (d) => { if (d.seekTime != null) engine.seek(d.seekTime) })
    } catch { /* MediaSession is progressive enhancement */ }
  }
  let lastMsPosAt = 0
  function updateMediaSessionPosition() {
    if (state.mode === 'native') return
    const now = Date.now()
    if (now - lastMsPosAt < 5000) return
    lastMsPosAt = now
    try {
      if (navigator.mediaSession && navigator.mediaSession.setPositionState && state.duration > 0) {
        navigator.mediaSession.setPositionState({
          duration: state.duration,
          playbackRate: state.rate,
          position: Math.min(state.position, state.duration),
        })
      }
    } catch { /* ignore */ }
  }

  /* sleep timer */
  function armSleep(option) {
    if (sleepTimer) { clearInterval(sleepTimer); sleepTimer = null }
    const target = computeSleepTarget(option, {
      position: state.position, chapters: state.chapters, duration: state.duration,
    })
    state.sleep = target ? { option, target, remainingSec: sleepRemainingSec(target, { position: state.position, rate: state.rate }) } : null
    if (target) {
      sleepTimer = setInterval(() => {
        if (destroyed || !state.sleep) return
        state.sleep.remainingSec = sleepRemainingSec(state.sleep.target, { position: state.position, rate: state.rate })
        if (sleepDue(state.sleep.target, { position: state.position })) {
          const done = state.sleep
          state.sleep = null
          clearInterval(sleepTimer); sleepTimer = null
          engine.pause()
          savePosition(true)
          emit()
          void done
          return
        }
        emit()
      }, 500)
    }
    emit()
    return state.sleep
  }

  /* HTML5 controller over object URL / direct URL — no byte copy */
  function createHtml(src) {
    const el = new Audio()
    audioEl = el
    el.preload = 'metadata'
    el.src = src
    let seekOnLoad = state.position > 0 ? state.position : 0
    el.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(el.duration)) state.duration = el.duration
      if (seekOnLoad > 0) { try { el.currentTime = seekOnLoad } catch { /* ignore */ } seekOnLoad = 0 }
      emit()
    })
    el.addEventListener('timeupdate', () => setPosition(el.currentTime, el.duration))
    el.addEventListener('durationchange', () => { if (Number.isFinite(el.duration)) { state.duration = el.duration; emit() } })
    el.addEventListener('play', () => setPlaying(true))
    el.addEventListener('pause', () => setPlaying(false))
    el.addEventListener('ended', () => { setPlaying(false); savePosition(true); emit() })
    el.addEventListener('error', () => handleError(el.error))
    return {
      mode: 'html',
      async play() { await el.play() },
      async pause() { el.pause() },
      async seekTo(sec) { el.currentTime = Math.max(0, sec); setPosition(el.currentTime, el.duration) },
      async setRate(rate) { el.playbackRate = rate },
      destroy(pause) {
        if (pause) el.pause()
        el.removeAttribute('src')
        try { el.load() } catch { /* ignore */ }
      },
    }
  }

  async function handleError(err) {
    if (destroyed) return
    const wasPlaying = state.playing
    if (!recoveredOnce) {
      recoveredOnce = true
      state.recovered = true
      try {
        await reloadAtPosition()
        if (wasPlaying) await engine.play()
        return
      } catch { /* fall through to error state */ }
    }
    state.mode = 'error'
    state.playing = false
    state.error = 'Playback hit a problem with this file. Your place is saved — try Play again, or re-download the book.'
    state.errorDetail = describePlaybackError(err)
    savePosition(true)
    emit()
  }

  async function reloadAtPosition() {
    const pos = state.position
    if (controller) { try { controller.destroy(true) } catch { /* ignore */ } controller = null }
    await startController(pos)
  }

  async function startController(startPosition) {
    state.position = Math.max(0, startPosition || 0)
    const isFileUri = uri && !/^(https?|blob|data):/i.test(uri)
    if (isFileUri) {
      // Native path only when actually on a native platform.
      let native = false
      try { native = Capacitor.isNativePlatform() } catch { native = false }
      if (native) {
        // Native artwork needs a data/http URL, not a blob: URL.
        let coverDataUrl = /^(https?|data):/i.test(coverUrl || item.coverUrl || '')
          ? (coverUrl || item.coverUrl) : ''
        if (embeddedCoverBlob && embeddedCoverBlob.size <= 4 * 1024 * 1024) {
          try {
            const bytes = new Uint8Array(await embeddedCoverBlob.arrayBuffer())
            coverDataUrl = bytesToDataUrl(bytes, embeddedCoverBlob.type || 'image/jpeg')
          } catch { /* catalog cover / none */ }
        }
        controller = await createAudioController({
          book: {
            id: item.id || title,
            fileName: item.name || title,
            audioFileUri: uri,
            metadata: {
              title: state.title, author: state.author,
              series: item.series || '',
              coverDataUrl,
            },
          },
          // No fileBuf: never hand nativeAudio a whole-book buffer.
          startPosition: state.position,
          cbs: {
            onPosition: (pos, dur) => setPosition(pos, dur),
            onPlaying: (p) => setPlaying(p),
            onEnded: () => { setPlaying(false); savePosition(true); emit() },
            onError: (e) => handleError(e),
          },
        })
        state.mode = controller.mode || 'native'
        if (state.rate !== 1) { try { await controller.setRate(state.rate) } catch { /* ignore */ } }
        emit()
        return
      }
      if (!blob) throw new Error('This book is stored as a device file and can only play in the Android app.')
    }
    const src = blob ? (objectUrl = URL.createObjectURL(blob)) : uri
    if (!src) throw new Error('No audio file to play.')
    controller = createHtml(src)
    state.mode = 'html'
    if (state.rate !== 1) { try { await controller.setRate(state.rate) } catch { /* ignore */ } }
    setupMediaSession()
    emit()
  }

  const engine = {
    getState: () => ({ ...state }),
    subscribe(fn) { listeners.add(fn); fn({ ...state }); return () => listeners.delete(fn) },
    async play() {
      if (!controller) await engine.ready
      state.error = ''; state.errorDetail = ''
      try { await controller.play() } catch (e) { await handleError(e) }
    },
    async pause() { if (controller) { try { await controller.pause() } catch { /* ignore */ } } savePosition(true) },
    async toggle() { return state.playing ? engine.pause() : engine.play() },
    async seek(sec) {
      const target = Math.max(0, state.duration ? Math.min(sec, state.duration) : sec)
      state.position = target
      updateChapter()
      if (controller) { try { await controller.seekTo(target) } catch { /* ignore */ } }
      savePosition(true)
      emit()
    },
    async skip(delta) { return engine.seek(state.position + delta) },
    async setRate(rate) {
      state.rate = rate
      if (controller) { try { await controller.setRate(rate) } catch { /* ignore */ } }
      emit()
    },
    setSleep(option) { return armSleep(option) },
    async retry() {
      recoveredOnce = false
      state.error = ''; state.errorDetail = ''
      state.mode = 'loading'
      emit()
      try { await reloadAtPosition(); await engine.play() } catch (e) { await handleError(e) }
    },
    flushPosition() { savePosition(true) },
    destroy({ pause = true } = {}) {
      if (destroyed) return
      savePosition(true)
      destroyed = true
      if (sleepTimer) clearInterval(sleepTimer)
      if (controller) {
        try {
          if (controller.mode === 'native') {
            // nativeAudio destroy({pauseOnDestroy}) is fixed at
            // creation; pause explicitly when asked.
            if (pause) controller.pause().catch(() => {})
            controller.destroy()
          } else controller.destroy(pause)
        } catch { /* ignore */ }
        controller = null
      }
      if (objectUrl) { try { URL.revokeObjectURL(objectUrl) } catch { /* ignore */ } objectUrl = null }
      if (coverObjectUrl) { try { URL.revokeObjectURL(coverObjectUrl) } catch { /* ignore */ } coverObjectUrl = null }
      listeners.clear()
    },
  }

  engine.ready = (async () => {
    // Metadata first (kilobytes of seeks), but never block playback
    // failure on it: readAudioMetadata itself never throws.
    if (blob) {
      const meta = await readAudioMetadata(blob, item.name || title)
      if (meta.chapters.length) state.chapters = meta.chapters
      if (meta.durationSec) state.duration = meta.durationSec
      if (meta.title && (!item.title || item.title === item.name)) state.title = meta.title
      if (meta.author && !state.author) state.author = meta.author
      // Cover fallback chain: embedded art first, then the
      // catalog/Drive cover passed in, then Player's placeholder.
      if (meta.coverBlob) {
        embeddedCoverBlob = meta.coverBlob
        try {
          coverObjectUrl = URL.createObjectURL(meta.coverBlob)
          state.coverUrl = coverObjectUrl
        } catch { /* keep catalog cover */ }
      }
      updateChapter()
      emit()
    } else if (Array.isArray(item.chapters)) {
      state.chapters = item.chapters
      if (item.durationSec) state.duration = item.durationSec
      updateChapter()
    }
    try {
      await startController(state.position)
    } catch (e) {
      state.mode = 'error'
      state.error = e && e.message ? e.message : 'Could not start playback for this file.'
      state.errorDetail = describePlaybackError(e)
      emit()
    }
    return { ...state }
  })()

  return engine
}
