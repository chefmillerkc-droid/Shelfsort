// TTS tests: sentence splitter, voice catalog, queue engine with a
// fake synth/player, per-book persistence, web-unavailable behavior.
// Run: node --test tests/tts.test.mjs
// Native synthesis/playback itself is device-only (see TTS.md).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import {
  DEFAULT_VOICE_ID,
  TtsUnavailableError,
  VOICE_CATALOG,
  chunkForSynthesis,
  clampPitch,
  clampSpeed,
  createTtsEngine,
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
  pageBreaksForSentences,
  highlightSentenceInHtml,
  voiceDownloadProgress,
} from '../src/lib/tts.js'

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
    'Connecting…',
  )
  assert.equal(formatDownloadProgress({ phase: 'extract' }), 'Extracting…')
  assert.equal(
    formatDownloadProgress({ phase: 'download', receivedBytes: 33554432, totalBytes: 67108864 }),
    '50% · 32.0 MB / 64.0 MB',
  )
  assert.equal(formatDownloadProgress({ phase: 'download', receivedBytes: 0, totalBytes: 0 }), 'Downloading…')
})


test('download guard: connecting events never extend the 30s deadline', () => {
  const g = createVoiceDownloadGuard({ startedAt: 0 })
  // Native streaming: connecting chatter credits nothing. 30s total.
  g.note({ phase: 'connecting' }, 10_000)
  g.note({ phase: 'connecting' }, 20_000)
  g.note({ phase: 'connecting' }, 29_000)
  assert.equal(g.check(29_999), null)
  assert.match(g.check(30_001).message, /could not connect within 30 seconds/)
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

test('download guard: extract progress credited, extract stall errors at 120s', () => {
  const g = createVoiceDownloadGuard({ startedAt: 0 })
  g.note({ phase: 'download', receivedBytes: 100, totalBytes: 100 }, 1_000)
  g.note({ phase: 'extract', receivedBytes: 0 }, 2_000)
  g.note({ phase: 'extract', receivedBytes: 500 }, 25_000)
  // Extract gets its own 120s stall window, not download's 30s:
  // bzip2-decompressing the single ~60MB Piper .onnx false-fired
  // the 30s guard on device (2026-12-14).
  assert.equal(g.check(55_001), null)
  assert.equal(g.check(144_999), null)
  assert.match(
    g.check(145_001).message,
    /stalled while extracting — no progress for 120 seconds.*phase=extract, 500 bytes/,
  )
  // Fresh extracted bytes clear the stall; same count does not.
  g.note({ phase: 'extract', receivedBytes: 500 }, 146_000)
  assert.match(g.check(146_001).message, /extracting/)
  g.note({ phase: 'extract', receivedBytes: 900 }, 146_500)
  assert.equal(g.check(266_499), null)
})

test('native extract: per-chunk progress, cancel in loop, copies identical', () => {
  const canonical = readFileSync(new URL(
    '../native/tts-plugin/android/src/main/java/com/shelfsort/tts/VoiceInstaller.kt',
    import.meta.url,
  ), 'utf8')
  // android/ is gitignored and generated by Capacitor sync, so the
  // synced copy only exists locally after a sync — never in CI,
  // where the Test step runs before the Android platform is added.
  const syncedUrl = new URL(
    '../android/shelfsort-tts/src/main/java/com/shelfsort/tts/VoiceInstaller.kt',
    import.meta.url,
  )
  if (existsSync(syncedUrl)) {
    assert.equal(readFileSync(syncedUrl, 'utf8'), canonical)
  }
  // Bytes counted as written inside the read loop, reported
  // throttled from inside it — never credited per finished file
  // (the ~60MB .onnx emitted nothing for >30s that way).
  assert.ok(canonical.includes('extracted += read'))
  assert.ok(!canonical.includes('extracted += entry.size'))
  const loop = canonical.slice(canonical.indexOf('val read = tar.read(buf)'))
  assert.ok(loop.indexOf('onProgress("extract", extracted, 0)') <
    loop.indexOf('entry = tar.nextEntry'))
  // Cancel during extract: checked every chunk in the read loop.
  assert.ok(/while \(true\) \{\s*\/\/ Cancel lands mid-extract[\s\S]*?checkCancelled\(voiceId\)\s*val read = tar\.read/.test(canonical))
})


// ---- Native streaming voice download --------------------------------

test('voice download errors surface the real cause', () => {
  const nativeErr = new Error('java.io.IOException: Voice download failed: HTTP 404')
  assert.match(
    formatVoiceDownloadError('native', nativeErr),
    /Voice download failed \(Error: java\.io\.IOException: Voice download failed: HTTP 404\)/,
  )
  assert.match(
    formatVoiceDownloadError('extract', nativeErr),
    /Voice install failed \(Error: java\.io\.IOException/,
  )
  assert.deepEqual(voiceDownloadProgress('v', 5, 0), {
    voiceId: 'v', phase: 'download', receivedBytes: 5, totalBytes: 0, fraction: -1,
  })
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
    c.check(30_001).message,
    /could not connect within 30 seconds \(last progress: phase=connecting, 0 bytes\)/,
  )
})

test('download route: native streaming installVoice, no whole-body bridge', () => {
  const src = readFileSync(new URL('../src/lib/tts.js', import.meta.url), 'utf8')
  assert.ok(src.includes("from '@capacitor/core'"))
  assert.ok(!/await import\('@capacitor/.test(src))
  // Thenable-proxy trap: plugin proxies must never be awaited or
  // returned from async functions (device hang 2026-12-14).
  assert.ok(!/await getNativePlugin\(\)/.test(src))
  assert.ok(!/async function getNativePlugin/.test(src))
  assert.ok(!/= await plugin\(\)/.test(src))
  // Primary path: sync-obtained plugin, streaming native install.
  assert.ok(src.includes('plugin = getNativePlugin()'))
  assert.ok(src.includes('plugin.installVoice({ voiceId, url: voice.url })'))
  assert.ok(src.includes("plugin.addListener('downloadProgress'"))
  assert.ok(src.includes('plugin.cancelInstallVoice({ voiceId })'))
  // Removed stacks must not creep back as silent fallbacks.
  assert.ok(!src.includes('CapacitorHttp.request'))
  assert.ok(!src.includes("responseType: 'arraybuffer'"))
  assert.ok(!src.includes('plugin.installVoiceTarball'))
  assert.ok(!src.includes('@capacitor/filesystem'))
})


test('pageBreaksForSentences: exact breaks from page/sentence offsets', () => {
  const sentences = ['One here.', 'Two here.', 'Three here.', 'Four here.']
  const pages = [
    { text: 'One here. Two here.' },
    { text: 'Three here. Four here.' },
  ]
  assert.deepEqual(pageBreaksForSentences(pages, sentences), [0, 2])
})

test('pageBreaksForSentences: spanning sentence keeps starting page', () => {
  const sentences = ['Short.', 'A very long sentence that crosses the page boundary here.', 'Next.']
  const pages = [
    { text: 'Short. A very long sentence that crosses' },
    { text: 'the page boundary here. Next.' },
  ]
  // Sentence 1 starts on page 0; sentence 2 starts on page 1.
  assert.deepEqual(pageBreaksForSentences(pages, sentences), [0, 2])
})

test('pageBreaksForSentences: empty/image page is skipped by lookup', () => {
  const sentences = ['Alpha.', 'Beta.']
  const pages = [{ text: 'Alpha.' }, { text: '' }, { text: 'Beta.' }]
  const breaks = pageBreaksForSentences(pages, sentences)
  assert.deepEqual(breaks, [0, 1, 1])
  const pageFor = (i) => breaks.reduce((acc, b, idx) => (i >= b ? idx : acc), 0)
  assert.equal(pageFor(0), 0)
  assert.equal(pageFor(1), 2)
})

test('pageBreaksForSentences: degenerate inputs', () => {
  assert.deepEqual(pageBreaksForSentences([], ['A.']), [0])
  assert.deepEqual(pageBreaksForSentences([{ text: 'A.' }], []), [0])
  assert.deepEqual(pageBreaksForSentences(null, null), [0])
  assert.deepEqual(
    pageBreaksForSentences([{ text: 'Only page.' }], ['Only page.']), [0])
})

test('highlightSentenceInHtml: entities and inline tags between words', () => {
  const html = '<p>Tom &amp; Jerry <em>ran</em> home, didn&#8217;t they? Yes.</p>'
  const out = highlightSentenceInHtml(html, "Tom & Jerry ran home, didn't they?")
  assert.ok(out.includes('<mark class="ss-tts-hl">Tom &amp; Jerry <em>ran</em> home, didn&#8217;t they</mark>'))
})

test('highlightSentenceInHtml: smart punctuation + nbsp in page HTML', () => {
  const html = '<p>“Wait&nbsp;—” she said. Then silence.</p>'
  const out = highlightSentenceInHtml(html, '"Wait —" she said.')
  assert.ok(out.includes('<mark class="ss-tts-hl">'))
  assert.ok(out.includes('she said</mark>'))
})

test('highlightSentenceInHtml: spanning sentence marks visible suffix', () => {
  const html = '<p>the page boundary here. Next one follows.</p>'
  const out = highlightSentenceInHtml(
    html, 'A very long sentence that crosses the page boundary here.')
  assert.ok(out.includes('<mark class="ss-tts-hl">page boundary here</mark>'))
})

test('highlightSentenceInHtml: no match / degenerate returns html unchanged', () => {
  assert.equal(highlightSentenceInHtml('<p>Other text.</p>', 'Not present here at all.'), '<p>Other text.</p>')
  assert.equal(highlightSentenceInHtml('<p>Hi.</p>', 'Hi.'), '<p>Hi.</p>')
  assert.equal(highlightSentenceInHtml('', 'Some sentence here.'), '')
  assert.equal(highlightSentenceInHtml('<p>x</p>', ''), '<p>x</p>')
})

test('no double page-advance: TtsBar/Reader have no onPageAdvance path', () => {
  // Device #51: Reader onSentence turned to the computed page AND
  // TtsBar onPageAdvance fired a second turn for the same sentence.
  const reader = readFileSync(new URL('../src/components/Reader.jsx', import.meta.url), 'utf8')
  const bar = readFileSync(new URL('../src/components/TtsBar.jsx', import.meta.url), 'utf8')
  assert.ok(!/onPageAdvance\s*[=:]/.test(reader))
  assert.ok(!/onPageAdvance\s*[=:.]/.test(bar))
  // Sentence callback must read fresh refs, not stale captured state.
  assert.ok(reader.includes('pageBreaksRef.current'))
  assert.ok(reader.includes('stateRef.current.pageIndex'))
  // Highlight mark must outrank the transparent page-inner reset.
  const css = readFileSync(new URL('../src/components/reader.css', import.meta.url), 'utf8')
  assert.ok(css.includes('mark.ss-tts-hl'))
})
