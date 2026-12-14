// TTS tests: sentence splitter, voice catalog, queue engine with a
// fake synth/player, per-book persistence, web-unavailable behavior.
// Run: node --test tests/tts.test.mjs
// Native synthesis/playback itself is device-only (see TTS.md).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  DEFAULT_VOICE_ID,
  TtsUnavailableError,
  VOICE_CATALOG,
  chunkForSynthesis,
  clampPitch,
  clampSpeed,
  createTtsEngine,
  VOICE_WRITE_CHUNK_BYTES,
  createVoiceDownloadGuard,
  downloadVoice,
  formatDownloadProgress,
  formatVoiceDownloadError,
  getBookTtsPrefs,
  getBookVoice,
  getTtsSettings,
  getVoice,
  listVoices,
  setBookVoice,
  setTtsSettings,
  speakSentences,
  splitSentences,
  streamVoiceTarball,
  createBufferChunkReader,
  fetchVoiceTarball,
  normalizeVoiceDownloadData,
  voiceDownloadProgress,
  voiceTarballPath,
} from '../src/lib/tts.js'
import { bytesToBase64 } from '../src/lib/cache.js'

// ---- sentence splitter ----------------------------------------------

test('splitter: basic sentences', () => {
  assert.deepEqual(
    splitSentences('The door opened. She stepped inside! Was anyone home?'),
    ['The door opened.', 'She stepped inside!', 'Was anyone home?'],
  )
})

test('splitter: abbreviations do not split', () => {
  assert.deepEqual(
    splitSentences('Dr. Vance met Mr. Hale at St. Paul. They talked.'),
    ['Dr. Vance met Mr. Hale at St. Paul.', 'They talked.'],
  )
  assert.deepEqual(
    splitSentences('It was, e.g., a Tuesday in the U.S. at 3 p.m. sharp.'),
    ['It was, e.g., a Tuesday in the U.S. at 3 p.m. sharp.'],
  )
})

test('splitter: initials and decimals do not split', () => {
  assert.deepEqual(
    splitSentences('J. R. R. Tolkien wrote it. The ring weighed 3.14 grams.'),
    ['J. R. R. Tolkien wrote it.', 'The ring weighed 3.14 grams.'],
  )
})

test('splitter: quotes stay with their sentence, attribution merges', () => {
  assert.deepEqual(
    splitSentences('"Stop!" she said. He froze.'),
    ['"Stop!" she said.', 'He froze.'],
  )
  assert.deepEqual(
    splitSentences('“Where are we?” he asked. “Home.”'),
    ['“Where are we?” he asked.', '“Home.”'],
  )
})

test('splitter: ellipses', () => {
  assert.deepEqual(
    splitSentences('Wait... what was that? Nothing moved... Then it did.'),
    ['Wait... what was that?', 'Nothing moved...', 'Then it did.'],
  )
})

test('splitter: paragraph breaks are boundaries, junk is dropped', () => {
  assert.deepEqual(
    splitSentences('Chapter One\n\nIt began quietly.\n\n\n* * *\n\nYears passed'),
    ['Chapter One', 'It began quietly.', 'Years passed'],
  )
  assert.deepEqual(splitSentences(''), [])
  assert.deepEqual(splitSentences(null), [])
  assert.deepEqual(splitSentences('   \n\n  '), [])
})

test('chunkForSynthesis: short stays whole, long splits at clauses', () => {
  assert.deepEqual(chunkForSynthesis('Short one.'), ['Short one.'])
  const long = ('word, '.repeat(80) + 'end.').trim()
  const chunks = chunkForSynthesis(long, 100)
  assert.ok(chunks.length > 1)
  assert.ok(chunks.every((c) => c.length <= 100))
  assert.equal(chunks.join(' ').replace(/\s+/g, ' '), long)
})

// ---- catalog ----------------------------------------------------------

test('catalog: 8 English voices, unique ids, sane fields', () => {
  const voices = listVoices()
  assert.equal(voices.length, 8)
  assert.equal(new Set(voices.map((v) => v.id)).size, 8)
  for (const v of voices) {
    assert.match(v.id, /^en_(US|GB)-[a-z_]+-medium$/)
    assert.ok(v.name && v.lang && v.gender)
    assert.ok(v.sizeMB >= 20 && v.sizeMB <= 120)
    assert.equal(
      v.url,
      `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-${v.id}.tar.bz2`,
    )
    assert.equal(v.modelFile, `${v.id}.onnx`)
  }
  assert.ok(getVoice(DEFAULT_VOICE_ID))
  assert.equal(getVoice('en_US-nope-medium'), null)
  assert.ok(Object.isFrozen(VOICE_CATALOG))
})

test('no Google/speechSynthesis fallback anywhere in tts.js', () => {
  const src = readFileSync(new URL('../src/lib/tts.js', import.meta.url), 'utf8')
  assert.ok(!src.includes('.speechSynthesis'))
  assert.ok(!src.includes('SpeechSynthesisUtterance'))
})

// ---- persistence ------------------------------------------------------

function fakeStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

test('per-book voice memory + settings clamps', () => {
  const storage = fakeStorage()
  assert.equal(getBookVoice('book-1', storage), null)
  setBookVoice('book-1', 'en_GB-alan-medium', storage)
  assert.equal(getBookVoice('book-1', storage), 'en_GB-alan-medium')
  assert.equal(getBookVoice('book-2', storage), null)
  setBookVoice('book-1', 'not-a-voice', storage)
  assert.equal(getBookVoice('book-1', storage), null)

  assert.deepEqual(getTtsSettings(storage), { speed: 1, pitch: 1 })
  setTtsSettings({ speed: 5, pitch: 0.1 }, storage)
  assert.deepEqual(getTtsSettings(storage), { speed: 2, pitch: 0.5 })
  assert.equal(clampSpeed(0.1), 0.75)
  assert.equal(clampPitch(9), 1.5)

  setBookVoice('book-9', 'en_US-ryan-medium', storage)
  assert.deepEqual(getBookTtsPrefs('book-9', storage), {
    voiceId: 'en_US-ryan-medium', speed: 2, pitch: 0.5,
  })
  assert.equal(getBookTtsPrefs('unknown', storage).voiceId, DEFAULT_VOICE_ID)
})

// ---- queue engine with fake synth/player ------------------------------

function fakeAdapters({ synthDelay = 0 } = {}) {
  const calls = { ensured: [], synthesized: [], played: [], pauses: 0, resumes: 0, stops: 0 }
  let endPlay = null
  const adapters = {
    calls,
    async ensureVoice(voiceId) { calls.ensured.push(voiceId) },
    async synthesize(text, { voiceId, speed }) {
      calls.synthesized.push({ text, voiceId, speed })
      if (synthDelay) await new Promise((r) => setTimeout(r, synthDelay))
      return { uri: `fake://${calls.synthesized.length}`, durationMs: 100 }
    },
    play(uri, { pitch }) {
      calls.played.push({ uri, pitch })
      return new Promise((resolve) => { endPlay = resolve })
    },
    finishClip() { const r = endPlay; endPlay = null; r?.() },
    async pause() { calls.pauses++ },
    async resume() { calls.resumes++ },
    async stop() { calls.stops++; const r = endPlay; endPlay = null; r?.() },
  }
  return adapters
}

const tick = () => new Promise((r) => setTimeout(r, 0))

test('queue: speaks in order, prefetches next, fires onSentence/onDone', async () => {
  const fake = fakeAdapters()
  const engine = createTtsEngine(fake)
  const heard = []
  let done = false
  const speaking = engine.speakSentences(['One.', 'Two.', 'Three.'], {
    voiceId: 'en_US-amy-medium',
    onSentence: (i) => heard.push(i),
    onDone: () => { done = true },
  })
  await tick(); await tick()
  // First clip playing, second already synthesized (prefetch).
  assert.deepEqual(heard, [0])
  assert.equal(fake.calls.synthesized.length, 2)
  assert.equal(fake.calls.played.length, 1)
  fake.finishClip(); await tick(); await tick()
  assert.deepEqual(heard, [0, 1])
  assert.equal(fake.calls.synthesized.length, 3)
  fake.finishClip(); await tick(); await tick()
  assert.deepEqual(heard, [0, 1, 2])
  fake.finishClip()
  await speaking
  assert.equal(done, true)
  assert.equal(engine.state, 'idle')
  assert.deepEqual(fake.calls.ensured, ['en_US-amy-medium'])
})

test('queue: startIndex skips earlier sentences', async () => {
  const fake = fakeAdapters()
  const engine = createTtsEngine(fake)
  const heard = []
  const speaking = engine.speakSentences(['One.', 'Two.', 'Three.'], {
    startIndex: 2,
    onSentence: (i) => heard.push(i),
  })
  await tick(); await tick()
  assert.deepEqual(heard, [2])
  assert.deepEqual(fake.calls.synthesized.map((s) => s.text), ['Three.'])
  fake.finishClip()
  await speaking
})

test('queue: pause/resume/stop', async () => {
  const fake = fakeAdapters()
  const engine = createTtsEngine(fake)
  const speaking = engine.speakSentences(['One.', 'Two.'], {})
  await tick(); await tick()
  await engine.pause()
  assert.equal(engine.state, 'paused')
  assert.equal(fake.calls.pauses, 1)
  await engine.resume()
  assert.equal(engine.state, 'speaking')
  assert.equal(fake.calls.resumes, 1)
  await engine.stop()
  assert.equal(engine.state, 'idle')
  assert.equal(fake.calls.stops, 1)
  await speaking // resolves, does not hang or throw
})

test('queue: synth error surfaces via onError, state resets', async () => {
  const fake = fakeAdapters()
  fake.synthesize = async () => { throw new Error('model missing') }
  const engine = createTtsEngine(fake)
  let caught = null
  await engine.speakSentences(['One.'], { onError: (e) => { caught = e } })
  assert.equal(caught.message, 'model missing')
  assert.equal(engine.state, 'idle')
})

test('queue: speed/pitch changes apply to next chunk', async () => {
  const fake = fakeAdapters()
  const engine = createTtsEngine(fake)
  const speaking = engine.speakSentences(['One.', 'Two.', 'Three.'], {
    speed: 1, pitch: 1,
  })
  await tick(); await tick()
  engine.setSpeed(1.5)
  engine.setPitch(0.8)
  fake.finishClip(); await tick(); await tick()
  fake.finishClip(); await tick(); await tick()
  // Chunk 3 synthesized after the change; clip 2 played after it.
  assert.equal(fake.calls.synthesized[2].speed, 1.5)
  assert.equal(fake.calls.played[1].pitch, 0.8)
  fake.finishClip()
  await speaking
})

// ---- web behavior -----------------------------------------------------

test('web/node: speaking and downloading reject as unavailable, no fallback', async () => {
  await assert.rejects(
    () => speakSentences(['Hello.'], {}),
    (err) => err instanceof TtsUnavailableError && /Android app/.test(err.message),
  )
  await assert.rejects(
    () => downloadVoice(DEFAULT_VOICE_ID),
    (err) => err instanceof TtsUnavailableError,
  )
  await assert.rejects(() => downloadVoice('nope'), /Unknown voice/)
})


test('download progress label: phases and MB', () => {
  assert.equal(
    formatDownloadProgress({ phase: 'connecting' }),
    'Downloading… (progress shows when complete)',
  )
  assert.equal(formatDownloadProgress({ phase: 'extract' }), 'Extracting…')
  assert.equal(
    formatDownloadProgress({ phase: 'download', receivedBytes: 33554432, totalBytes: 67108864 }),
    '50% · 32.0 MB / 64.0 MB',
  )
  assert.equal(formatDownloadProgress({ phase: 'download', receivedBytes: 0, totalBytes: 0 }), 'Downloading…')
})


test('download guard: connecting events never extend the 120s deadline', () => {
  const g = createVoiceDownloadGuard({ startedAt: 0 })
  // Whole-body CapacitorHttp transfer: no progress events at all,
  // and any connecting chatter credits nothing. 120s total.
  g.note({ phase: 'connecting' }, 10_000)
  g.note({ phase: 'connecting' }, 60_000)
  g.note({ phase: 'connecting' }, 119_000)
  assert.equal(g.check(119_999), null)
  assert.match(g.check(120_001).message, /did not complete within 120 seconds/)
})

test('download guard: only increasing bytes reset the stall timer', () => {
  const g = createVoiceDownloadGuard({ startedAt: 0 })
  g.note({ phase: 'download', receivedBytes: 0, totalBytes: 100 }, 5_000)
  g.note({ phase: 'download', receivedBytes: 50, totalBytes: 100 }, 20_000)
  // Same byte count re-reported does not credit progress.
  g.note({ phase: 'download', receivedBytes: 50, totalBytes: 100 }, 45_000)
  assert.equal(g.check(49_999), null)
  assert.match(g.check(50_001).message, /stalled/)
  // Fresh bytes clear the stall.
  g.note({ phase: 'download', receivedBytes: 60, totalBytes: 100 }, 50_500)
  assert.equal(g.check(80_000), null)
})

test('download guard: extract progress credited, extract stall errors', () => {
  const g = createVoiceDownloadGuard({ startedAt: 0 })
  g.note({ phase: 'download', receivedBytes: 100, totalBytes: 100 }, 1_000)
  g.note({ phase: 'extract', receivedBytes: 0 }, 2_000)
  g.note({ phase: 'extract', receivedBytes: 500 }, 25_000)
  assert.equal(g.check(54_999), null)
  assert.match(g.check(55_001).message, /extracting/)
})


// ---- CapacitorHttp voice download (build #38 route) -------------------

test('voice tarball path + write chunk size (multiple of 3)', () => {
  assert.equal(
    voiceTarballPath('en_US-amy-medium'),
    'tts-voices/.tmp-en_US-amy-medium.tar.bz2',
  )
  assert.equal(VOICE_WRITE_CHUNK_BYTES % 3, 0)
  assert.ok(VOICE_WRITE_CHUNK_BYTES >= 1024 * 1024)
})

test('streamVoiceTarball: irregular pieces assemble to exact chunks', async () => {
  const original = Uint8Array.from({ length: 100 }, (_, i) => (i * 37) % 256)
  const pieceSizes = [1, 2, 5, 40, 7, 13, 32] // sums to 100
  let offset = 0
  const writes = []
  const progress = []
  const received = await streamVoiceTarball({
    voiceId: 'en_US-amy-medium',
    totalBytes: original.length,
    chunkBytes: 12,
    readChunk: async () => {
      if (offset >= original.length) return null
      const size = pieceSizes.shift() ?? original.length - offset
      const piece = original.subarray(offset, offset + size)
      offset += size
      return piece
    },
    writeChunk: async (bytes, isFirst) => writes.push({ bytes, isFirst }),
    onProgress: (e) => progress.push(e),
  })
  assert.equal(received, 100)
  // Full 12-byte chunks (multiple of 3), then the 4-byte remainder.
  assert.deepEqual(writes.map((w) => w.bytes.length), [12, 12, 12, 12, 12, 12, 12, 12, 4])
  assert.deepEqual(writes.map((w) => w.isFirst),
    [true, false, false, false, false, false, false, false, false])
  const joined = Buffer.concat(writes.map((w) => Buffer.from(w.bytes)))
  assert.deepEqual(joined, Buffer.from(original))
  // Base64 appends concatenate to the exact file: no padding except
  // possibly the final chunk, and the whole decodes byte-identical.
  const b64 = writes.map((w) => bytesToBase64(w.bytes)).join('')
  assert.ok(writes.slice(0, -1).every((w) => !bytesToBase64(w.bytes).includes('=')))
  assert.deepEqual(Buffer.from(b64, 'base64'), Buffer.from(original))
  // Progress per network piece, same shape as the native events.
  assert.equal(progress.length, 7)
  assert.deepEqual(progress.at(-1), {
    voiceId: 'en_US-amy-medium', phase: 'download',
    receivedBytes: 100, totalBytes: 100, fraction: 1,
  })
  assert.ok(progress.every((e, i) => i === 0 || e.receivedBytes > progress[i - 1].receivedBytes))
})

test('streamVoiceTarball: unknown total, incomplete, abort, bad chunk', async () => {
  assert.deepEqual(voiceDownloadProgress('v', 5, 0), {
    voiceId: 'v', phase: 'download', receivedBytes: 5, totalBytes: 0, fraction: -1,
  })
  const onePiece = (bytes) => {
    let sent = false
    return async () => (sent ? null : ((sent = true), bytes))
  }
  // Short read against a known total rejects as incomplete.
  await assert.rejects(
    () => streamVoiceTarball({
      voiceId: 'v', totalBytes: 10, chunkBytes: 6,
      readChunk: onePiece(new Uint8Array([1, 2, 3])),
      writeChunk: async () => {},
    }),
    (err) => err.voiceStage === 'incomplete' && /3 of 10 bytes/.test(err.message),
  )
  // Abort before/during the stream rejects with the abort reason.
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => streamVoiceTarball({
      voiceId: 'v', totalBytes: 0, chunkBytes: 6, signal: controller.signal,
      readChunk: onePiece(new Uint8Array([1])),
      writeChunk: async () => {},
    }),
    (err) => err.name === 'AbortError',
  )
  await assert.rejects(
    () => streamVoiceTarball({
      voiceId: 'v', chunkBytes: 10,
      readChunk: async () => null, writeChunk: async () => {},
    }),
    /multiple of 3/,
  )
  // Empty body, unknown total: one zero-length first write, resolves 0.
  const writes = []
  const n = await streamVoiceTarball({
    voiceId: 'v', totalBytes: 0, chunkBytes: 6,
    readChunk: async () => null,
    writeChunk: async (bytes, isFirst) => writes.push([bytes.length, isFirst]),
  })
  assert.equal(n, 0)
  assert.deepEqual(writes, [[0, true]])
})

test('voice download errors surface the real cause', () => {
  const fetchErr = new TypeError('Failed to fetch')
  assert.match(
    formatVoiceDownloadError('fetch', fetchErr),
    /fetch TypeError: Failed to fetch/,
  )
  // Native extract rejects arrive as "<exception class>: <message>".
  const nativeErr = new Error('java.io.IOException: Voice tarball missing or empty')
  assert.match(
    formatVoiceDownloadError('extract', nativeErr),
    /Voice install failed \(Error: java\.io\.IOException: Voice tarball missing/,
  )
  assert.match(
    formatVoiceDownloadError('write', new Error('ENOSPC')),
    /writing the voice file \(Error: ENOSPC\)/,
  )
})

test('download guard: stall error carries last phase and bytes', () => {
  const g = createVoiceDownloadGuard({ startedAt: 0 })
  g.note({ phase: 'download', receivedBytes: 12345, totalBytes: 67890 }, 1_000)
  assert.match(
    g.check(31_001).message,
    /stalled.*phase=download, 12345 of 67890 bytes/,
  )
  const c = createVoiceDownloadGuard({ startedAt: 0 })
  assert.match(
    c.check(120_001).message,
    /did not complete within 120 seconds \(last progress: phase=connecting, 0 bytes\)/,
  )
})

test('download route: CapacitorHttp native, fetch web-only, no silent fallback', () => {
  const src = readFileSync(new URL('../src/lib/tts.js', import.meta.url), 'utf8')
  // Static Capacitor imports: dynamic package import() hung on device
  // (2026-12-14 sign-in stage=plugin-load, voice connecting/0 bytes).
  assert.ok(src.includes("from '@capacitor/core'"))
  assert.ok(src.includes("from '@capacitor/filesystem'"))
  assert.ok(!/await import\('@capacitor/.test(src))
  // Thenable-proxy trap: plugin proxies must never be awaited or
  // returned from async functions (device hang 2026-12-14).
  assert.ok(!/await getNativePlugin\(\)/.test(src))
  assert.ok(!/async function getNativePlugin/.test(src))
  assert.ok(!/= await plugin\(\)/.test(src)) // await plugin().method() is fine
  assert.ok(src.includes('capacitorHttp.request({'))
  assert.ok(src.includes("responseType: 'arraybuffer'"))
  assert.ok(src.includes('isNative: Boolean(Capacitor?.isNativePlatform?.())'))
  // Fetch remains only inside fetchVoiceTarball's non-native branch.
  assert.ok(src.includes('fetchFn(voice.url'))
  assert.ok(src.includes('plugin.installVoiceTarball({ voiceId })'))
  // The legacy native download must not be called from JS: a silent
  // fallback would mask the real error (build #36/#38 decision).
  assert.ok(!/plugin\.installVoice\(/.test(src))
  assert.ok(src.includes("from './cache.js'")) // bytesToBase64, cycle-free
})

// ---- CapacitorHttp normalization + buffer slicing (build #38) ---------

test('normalizeVoiceDownloadData: ArrayBuffer, view, base64, array', () => {
  const original = Uint8Array.from({ length: 256 }, (_, i) => i)
  assert.deepEqual(normalizeVoiceDownloadData(original.buffer), original)
  assert.deepEqual(normalizeVoiceDownloadData(original), original)
  // View with byteOffset (subarray) keeps only its window.
  const padded = new Uint8Array([9, 9, ...original, 9])
  assert.deepEqual(normalizeVoiceDownloadData(padded.subarray(2, 258)), original)
  assert.deepEqual(normalizeVoiceDownloadData(new DataView(original.buffer)), original)
  assert.deepEqual(normalizeVoiceDownloadData([1, 2, 255]), new Uint8Array([1, 2, 255]))
  // Android Base64.DEFAULT: newline-wrapped, padded.
  const b64 = Buffer.from(original).toString('base64')
  const wrapped = b64.replace(/(.{76})/g, '$1\n')
  assert.deepEqual(normalizeVoiceDownloadData(wrapped), original)
  assert.deepEqual(normalizeVoiceDownloadData('aGk='), new Uint8Array([104, 105]))
  assert.deepEqual(normalizeVoiceDownloadData(''), new Uint8Array(0))
  assert.throws(() => normalizeVoiceDownloadData('not!base64'), /invalid base64/)
  assert.throws(() => normalizeVoiceDownloadData(null), /unexpected data type/)
  assert.throws(() => normalizeVoiceDownloadData(42), /unexpected data type/)
})

test('buffer chunk reader slices + streamVoiceTarball writes exact bytes', async () => {
  const original = Uint8Array.from({ length: 100 }, (_, i) => (i * 37) % 256)
  const readChunk = createBufferChunkReader(original, 30)
  const slices = []
  for (;;) {
    const slice = await readChunk()
    if (slice === null) break
    slices.push(slice)
  }
  assert.deepEqual(slices.map((x) => x.length), [30, 30, 30, 10])
  assert.deepEqual(Buffer.concat(slices.map((x) => Buffer.from(x))), Buffer.from(original))
  assert.equal(await readChunk(), null)
  assert.throws(() => createBufferChunkReader(original, 0), /positive/)

  // End to end: buffer slices -> assembled multiple-of-3 writes.
  const writes = []
  const progress = []
  const received = await streamVoiceTarball({
    voiceId: 'en_US-amy-medium',
    totalBytes: original.length,
    chunkBytes: 12,
    readChunk: createBufferChunkReader(original, 7),
    writeChunk: async (bytes, isFirst) => writes.push({ bytes, isFirst }),
    onProgress: (e) => progress.push(e),
  })
  assert.equal(received, 100)
  assert.deepEqual(writes.map((w) => w.bytes.length), [12, 12, 12, 12, 12, 12, 12, 12, 4])
  assert.deepEqual(
    Buffer.concat(writes.map((w) => Buffer.from(w.bytes))), Buffer.from(original))
  assert.equal(progress.at(-1).fraction, 1)
})

test('fetchVoiceTarball native: CapacitorHttp arraybuffer, real errors, cancel discard', async () => {
  const voice = getVoice(DEFAULT_VOICE_ID)
  const original = Uint8Array.from({ length: 50 }, (_, i) => i * 3 % 256)
  let seenOptions = null
  const okHttp = {
    request: async (options) => {
      seenOptions = options
      // Android shape: base64 string body.
      return { status: 200, headers: {}, data: Buffer.from(original).toString('base64') }
    },
  }
  const got = await fetchVoiceTarball(voice, { isNative: true, capacitorHttp: okHttp })
  assert.equal(seenOptions.url, voice.url)
  assert.equal(seenOptions.method, 'GET')
  assert.equal(seenOptions.responseType, 'arraybuffer')
  assert.equal(got.source, 'native-http')
  assert.equal(got.totalBytes, original.length)
  const pieces = []
  for (;;) {
    const piece = await got.readChunk()
    if (piece === null) break
    pieces.push(piece)
  }
  assert.deepEqual(Buffer.concat(pieces.map((x) => Buffer.from(x))), Buffer.from(original))

  // ArrayBuffer shape (other platforms) normalizes the same.
  const abHttp = { request: async () => ({ status: 200, headers: {}, data: original.buffer }) }
  const gotAb = await fetchVoiceTarball(voice, { isNative: true, capacitorHttp: abHttp })
  assert.equal(gotAb.totalBytes, original.length)

  // HTTP status surfaces, stage native-http.
  const notFound = { request: async () => ({ status: 404, headers: {}, data: 'nope' }) }
  await assert.rejects(
    () => fetchVoiceTarball(voice, { isNative: true, capacitorHttp: notFound }),
    (err) => err.voiceStage === 'native-http' && /HTTP 404/.test(err.message),
  )
  // Transport failure surfaces the real cause, stage native-http.
  const boom = { request: async () => { throw new Error('Unable to resolve host "github.com"') } }
  await assert.rejects(
    () => fetchVoiceTarball(voice, { isNative: true, capacitorHttp: boom }),
    (err) => err.voiceStage === 'native-http'
      && /native-http Error: Unable to resolve host/.test(err.message),
  )
  assert.match(
    formatVoiceDownloadError('native-http', new Error('SocketTimeoutException')),
    /native-http Error: SocketTimeoutException/,
  )
  // Cancel during the un-abortable request: late response discarded.
  const controller = new AbortController()
  const slow = {
    request: async () => {
      controller.abort()
      return { status: 200, headers: {}, data: Buffer.from(original).toString('base64') }
    },
  }
  await assert.rejects(
    () => fetchVoiceTarball(voice, {
      isNative: true, capacitorHttp: slow, signal: controller.signal,
    }),
    /Download cancelled/,
  )
})

test('fetchVoiceTarball web dev: streaming fetch path retained', async () => {
  const voice = getVoice(DEFAULT_VOICE_ID)
  const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]
  const fetchFn = async () => ({
    ok: true,
    status: 200,
    headers: { get: (k) => (k === 'content-length' ? '5' : null) },
    body: {
      getReader: () => ({
        read: async () => (chunks.length
          ? { done: false, value: chunks.shift() }
          : { done: true }),
      }),
    },
  })
  const got = await fetchVoiceTarball(voice, { isNative: false, fetchFn })
  assert.equal(got.source, 'fetch')
  assert.equal(got.totalBytes, 5)
  assert.deepEqual(await got.readChunk(), new Uint8Array([1, 2, 3]))
  assert.deepEqual(await got.readChunk(), new Uint8Array([4, 5]))
  assert.equal(await got.readChunk(), null)
})
