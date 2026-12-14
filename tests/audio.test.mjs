// Audio player tests: metadata/chapter extraction from the real
// Mistborn M4Bs (590MB / 664MB) reading only box headers + small
// metadata boxes, plus pure player helpers. Run: node --test tests/audio.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parseAudio, formatTime } from '../src/lib/audio.js'
import {
  readAudioMetadata, parseChplContent, percentComplete, timeLeftLabel,
  computeSleepTarget, sleepRemainingSec, sleepDue, epubChapterForAudio,
} from '../src/lib/playerEngine.js'

const FINAL_EMPIRE = '/home/hatch/workspace/audiobook-conversion/01 - The Final Empire - Brandon Sanderson.m4b'
const WELL = '/home/hatch/workspace/audiobook-conversion/02 - The Well of Ascension - Brandon Sanderson.m4b'

// Blob-like shim over fs that counts bytes actually read, proving we
// never pull a 600MB book into heap to get chapters.
function fsBlob(path) {
  const fd = fs.openSync(path, 'r')
  const size = fs.fstatSync(fd).size
  const stats = { bytesRead: 0, reads: 0 }
  return {
    size, stats,
    slice(start, end) {
      return {
        async arrayBuffer() {
          const len = Math.max(0, Math.min(end, size) - start)
          const buf = Buffer.alloc(len)
          const n = len ? fs.readSync(fd, buf, 0, len, start) : 0
          stats.bytesRead += n; stats.reads++
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + n)
        },
      }
    },
    close() { fs.closeSync(fd) },
  }
}

test('Mistborn Final Empire: title/author/duration/chapters from header seeks only', async (t) => {
  if (!fs.existsSync(FINAL_EMPIRE)) return t.skip('fixture not present')
  const blob = fsBlob(FINAL_EMPIRE)
  try {
    assert.ok(blob.size > 500 * 1024 * 1024, `fixture is ${blob.size} bytes`)
    const meta = await readAudioMetadata(blob, '01 - The Final Empire - Brandon Sanderson.m4b')
    assert.equal(meta.title, 'Mistborn: The Final Empire')
    assert.equal(meta.author, 'Brandon Sanderson')
    assert.ok(Math.abs(meta.durationSec - 71117.016) < 1, `duration ${meta.durationSec}`)
    assert.equal(formatTime(meta.durationSec), '19:45:17')
    assert.equal(meta.chapters.length, 19)
    assert.equal(meta.chapters[0].start, 0)
    assert.match(meta.chapters[0].title, /MISTBORN0101P01/)
    assert.ok(Math.abs(meta.chapters[1].start - 4347.24) < 1, `ch2 start ${meta.chapters[1].start}`)
    for (let i = 1; i < meta.chapters.length; i++) {
      assert.ok(meta.chapters[i].start > meta.chapters[i - 1].start, 'monotonic')
      assert.ok(meta.chapters[i].start < meta.durationSec, 'within duration')
    }
    // The whole point: kilobytes read, not 590MB (moov alone is 13MB).
    assert.ok(blob.stats.bytesRead < 1024 * 1024,
      `read ${blob.stats.bytesRead} bytes in ${blob.stats.reads} reads`)
  } finally { blob.close() }
})

test('Mistborn Well of Ascension: metadata + chapters, tiny reads', async (t) => {
  if (!fs.existsSync(WELL)) return t.skip('fixture not present')
  const blob = fsBlob(WELL)
  try {
    const meta = await readAudioMetadata(blob, '02 - The Well of Ascension - Brandon Sanderson.m4b')
    assert.equal(meta.title, 'Mistborn: The Well of Ascension')
    assert.equal(meta.author, 'Brandon Sanderson')
    assert.ok(Math.abs(meta.durationSec - 80302.203) < 1, `duration ${meta.durationSec}`)
    assert.equal(meta.chapters.length, 3) // pt 1/2/3 in this file
    assert.match(meta.chapters[2].title, /pt 3$/)
    assert.ok(blob.stats.bytesRead < 1024 * 1024, `read ${blob.stats.bytesRead} bytes`)
  } finally { blob.close() }
})

test('parseAudio on a 32MB head slice: duration + 19 chapters (chpl skip-9 fixed)', async (t) => {
  if (!fs.existsSync(FINAL_EMPIRE)) return t.skip('fixture not present')
  const fd = fs.openSync(FINAL_EMPIRE, 'r')
  const buf = Buffer.alloc(32 * 1024 * 1024)
  const n = fs.readSync(fd, buf, 0, buf.length, 0)
  fs.closeSync(fd)
  const meta = parseAudio(buf.buffer.slice(buf.byteOffset, buf.byteOffset + n), 'x.m4b')
  assert.equal(meta.title, 'Mistborn: The Final Empire')
  assert.ok(meta.durationSec > 70000)
  // audio.js parseChpl now tries the ffmpeg Nero header (skip 9).
  assert.equal(meta.chapters.length, 19)
})

test('parseChplContent: synthetic ffmpeg-Nero layout (skip 9, 100ns units)', () => {
  const entries = [[0, 'Intro'], [3600, 'Chapter 1'], [7200.5, 'Chapter 2']]
  const parts = []
  const head = Buffer.alloc(9)
  head[0] = 1
  head.writeUInt32BE(entries.length, 5)
  parts.push(head)
  for (const [sec, title] of entries) {
    const e = Buffer.alloc(9 + title.length)
    e.writeBigUInt64BE(BigInt(Math.round(sec * 10000000)), 0)
    e[8] = title.length
    e.write(title, 9, 'latin1')
    parts.push(e)
  }
  const chapters = parseChplContent(new Uint8Array(Buffer.concat(parts)), 10000)
  assert.deepEqual(chapters.map((c) => c.title), ['Intro', 'Chapter 1', 'Chapter 2'])
  assert.equal(chapters[1].start, 3600)
  assert.equal(chapters[2].start, 7200.5)
  assert.deepEqual(parseChplContent(new Uint8Array([1, 2, 3]), 100), [])
})

test('formatTime / percent / time-left labels', () => {
  assert.equal(formatTime(0), '0:00')
  assert.equal(formatTime(62), '1:02')
  assert.equal(formatTime(71117), '19:45:17')
  assert.equal(formatTime(null), '--:--')
  assert.equal(percentComplete(0, 100), 0)
  assert.equal(percentComplete(50, 100), 50)
  assert.equal(percentComplete(999, 100), 100)
  assert.equal(percentComplete(10, 0), 0)
  assert.equal(timeLeftLabel(0, 71117), '19 hrs 45 mins left')
  assert.equal(timeLeftLabel(0, 660), '11 mins left')
  assert.equal(timeLeftLabel(0, 40), '40 secs left')
  assert.equal(timeLeftLabel(100, 100), '0 secs left')
})

test('sleep timer pure logic: minutes, end-of-chapter, off', () => {
  const chapters = [{ title: 'A', start: 0 }, { title: 'B', start: 1000 }, { title: 'C', start: 2000 }]
  assert.equal(computeSleepTarget('off', {}), null)
  assert.equal(computeSleepTarget('bogus', {}), null)
  const timed = computeSleepTarget('15', { nowMs: 1000000 })
  assert.equal(timed.fireAtMs, 1000000 + 15 * 60000)
  assert.equal(sleepRemainingSec(timed, { nowMs: 1000000 }), 900)
  assert.equal(sleepDue(timed, { nowMs: timed.fireAtMs - 1 }), false)
  assert.equal(sleepDue(timed, { nowMs: timed.fireAtMs }), true)
  const eoc = computeSleepTarget('chapter', { position: 1200, chapters, duration: 3000 })
  assert.equal(eoc.fireAtPosition, 2000)
  assert.equal(sleepRemainingSec(eoc, { position: 1200, rate: 2 }), 400)
  assert.equal(sleepDue(eoc, { position: 1999 }), false)
  assert.equal(sleepDue(eoc, { position: 2000 }), true)
  // Last chapter ends at duration; no chapters -> duration.
  assert.equal(computeSleepTarget('chapter', { position: 2500, chapters, duration: 3000 }).fireAtPosition, 3000)
  assert.equal(computeSleepTarget('chapter', { position: 10, chapters: [], duration: 0 }), null)
})

test('read-along inverse mapping epubChapterForAudio', () => {
  const epub = [{ title: 'Chapter 1' }, { title: 'Chapter 2' }, { title: 'Chapter 3' }]
  const audio = [{ title: 'Chapter 1', start: 0 }, { title: 'Chapter 2', start: 100 }, { title: 'Chapter 3', start: 200 }]
  assert.equal(epubChapterForAudio(epub, audio, 0), 0)
  assert.equal(epubChapterForAudio(epub, audio, 2), 2)
  assert.equal(epubChapterForAudio(epub, audio, -1), -1)
  assert.equal(epubChapterForAudio([], audio, 0), -1)
  // More audio parts than epub chapters: nearest at-or-before.
  const parts = Array.from({ length: 6 }, (_, i) => ({ title: `Part ${i + 1}`, start: i * 100 }))
  const idx = epubChapterForAudio(epub, parts, 5)
  assert.ok(idx >= 0 && idx < epub.length)
})

test('readAudioMetadata never throws on junk / empty input', async () => {
  assert.deepEqual(await readAudioMetadata(null), { title: '', author: '', durationSec: null, chapters: [], coverBlob: null })
  const junk = {
    size: 100,
    slice: (a, b) => ({ arrayBuffer: async () => new ArrayBuffer(Math.max(0, b - a)) }),
  }
  const meta = await readAudioMetadata(junk, 'junk.m4b')
  assert.deepEqual(meta.chapters, [])
})
