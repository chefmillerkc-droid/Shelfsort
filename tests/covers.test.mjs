// Lazy cover pipeline: queue limits/dedupe/no-retry, range-only
// extraction for EPUB/CBZ/M4B/MP3, CBR/PDF skipped, ascending sort.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import JSZip from 'jszip'
import {
  createCoverQueue, extractCoverBlob, pickCbzCoverEntry,
  pickEpubCoverPath, extractedCoverId,
} from '../src/lib/covers.js'
import { sortItems } from '../src/lib/catalogDrive.js'

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 1, 2, 3, 4, 0xff, 0xd9])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8])

// Fake Drive range server over a Buffer; records every range.
function rangeServer(buf) {
  const calls = []
  const rangeFetch = async (item, start, end) => {
    calls.push([start, end])
    return new Blob([buf.subarray(start, Math.min(end, buf.length))])
  }
  return { calls, rangeFetch }
}

test('queue: concurrency cap, dedupe, failure remembered (no retry storm)', async () => {
  let active = 0; let peak = 0; const loads = []
  const queue = createCoverQueue({
    concurrency: 2,
    load: async (key) => {
      loads.push(key); active++; peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 10)); active--
      return key === 'bad' ? null : `url:${key}`
    },
  })
  const results = await Promise.all([
    queue.request('a'), queue.request('b'), queue.request('c'),
    queue.request('a'), queue.request('bad'),
  ])
  assert.deepEqual(results, ['url:a', 'url:b', 'url:c', 'url:a', null])
  assert.equal(peak, 2)
  assert.equal(loads.filter((k) => k === 'a').length, 1)
  assert.equal(await queue.request('bad'), null)
  assert.equal(loads.filter((k) => k === 'bad').length, 1, 'failed key never reloads')
})

test('ascending natural sort: Hellblazer v01..v09, not reverse', () => {
  const items = [9, 8, 7, 1, 3].map((n) => ({
    name: `John Constantine, Hellblazer v0${n} - X.cbz`, path: `Comics/H/v0${n}`,
  }))
  assert.deepEqual(sortItems(items).map((i) => /v0(\d)/.exec(i.name)[1].padStart(2,'0')),
    ['01', '03', '07', '08', '09'])
  const app = fs.readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
  assert.match(app, /return sortItems\(list\)/, 'grid list sorted ascending')
})

test('pickCbzCoverEntry: first page natural order, junk skipped', () => {
  const entries = [
    { name: 'p010.jpg', uncompressedSize: 10 },
    { name: '__MACOSX/._p001.jpg', uncompressedSize: 10 },
    { name: 'ComicInfo.xml', uncompressedSize: 10 },
    { name: 'p002.jpg', uncompressedSize: 10 },
    { name: 'p001.jpg', uncompressedSize: 10 },
  ]
  assert.equal(pickCbzCoverEntry(entries).name, 'p001.jpg')
})

test('pickEpubCoverPath: cover-image property, meta cover, named', () => {
  const opf = `<manifest>
    <item id="c" href="images/front.jpg" media-type="image/jpeg" properties="cover-image"/>
    <item id="t" href="text/ch1.xhtml"/></manifest>`
  assert.equal(pickEpubCoverPath(opf, 'OEBPS'), 'OEBPS/images/front.jpg')
  const meta = `<metadata><meta name="cover" content="cov"/></metadata>
    <manifest><item id="cov" href="cov.png" media-type="image/png"/></manifest>`
  assert.equal(pickEpubCoverPath(meta, ''), 'cov.png')
  const named = `<manifest><item id="i1" href="cover.jpeg" media-type="image/jpeg"/></manifest>`
  assert.equal(pickEpubCoverPath(named, 'OPS'), 'OPS/cover.jpeg')
})

async function zipBuffer(files) {
  const zip = new JSZip()
  for (const [name, data] of Object.entries(files)) zip.file(name, data)
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }))
}

test('CBZ cover via ranges only — never the whole archive', async () => {
  const buf = await zipBuffer({
    'p002.jpg': JPEG, 'p001.png': PNG,
    'padding.bin': Buffer.alloc(2 * 1024 * 1024, 0x41),
  })
  const { calls, rangeFetch } = rangeServer(buf)
  const item = { id: 'x1', format: 'cbz', name: 'Hellblazer v01.cbz', size: buf.length }
  const blob = await extractCoverBlob(item, { rangeFetch })
  assert.equal(blob.type, 'image/png')
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), PNG)
  assert.ok(calls.every(([s, e]) => e - s < buf.length), 'no full-file range')
  assert.equal(extractedCoverId(item), 'cover-extract:x1')
})

test('EPUB cover via container/OPF ranges', async () => {
  const buf = await zipBuffer({
    'META-INF/container.xml':
      '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    'OEBPS/content.opf': `<package><manifest>
      <item id="cover" href="images/cover.jpg" media-type="image/jpeg" properties="cover-image"/>
      </manifest></package>`,
    'OEBPS/images/cover.jpg': JPEG,
    'OEBPS/text/ch1.xhtml': '<p>hi</p>',
  })
  const { rangeFetch } = rangeServer(buf)
  const blob = await extractCoverBlob(
    { id: 'e1', format: 'epub', name: 'Book.epub', size: buf.length }, { rangeFetch })
  assert.equal(blob.type, 'image/jpeg')
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), JPEG)
})

function box(type, payload) {
  const out = Buffer.alloc(8 + payload.length)
  out.writeUInt32BE(out.length, 0); out.write(type, 4, 'latin1'); payload.copy(out, 8)
  return out
}
function m4bWithCover({ moovAtEnd = false } = {}) {
  const dataHead = Buffer.alloc(8); dataHead.writeUInt32BE(13, 0)
  const covr = box('covr', box('data', Buffer.concat([dataHead, JPEG])))
  const meta = box('meta', Buffer.concat([Buffer.alloc(4), box('ilst', covr)]))
  const moov = box('moov', box('udta', meta))
  const ftyp = box('ftyp', Buffer.from('M4B \x00\x00\x00\x00M4B mp42', 'latin1'))
  const mdat = box('mdat', Buffer.alloc(6 * 1024 * 1024, 0x55))
  return moovAtEnd ? Buffer.concat([ftyp, mdat, moov]) : Buffer.concat([ftyp, moov, mdat])
}

test('M4B covr from head range; moov-at-end from tail scan', async () => {
  for (const moovAtEnd of [false, true]) {
    const buf = m4bWithCover({ moovAtEnd })
    const { calls, rangeFetch } = rangeServer(buf)
    const blob = await extractCoverBlob(
      { id: 'a1', format: 'm4b', name: 'Book.m4b', size: buf.length }, { rangeFetch })
    assert.equal(blob?.type, 'image/jpeg', `moovAtEnd=${moovAtEnd}`)
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), JPEG)
    assert.ok(calls.every(([s, e]) => e - s <= 8 * 1024 * 1024), 'bounded ranges')
  }
})

test('MP3 APIC from ID3 tag range only', async () => {
  const apicBody = Buffer.concat([
    Buffer.from([0]), Buffer.from('image/jpeg', 'latin1'),
    Buffer.from([0, 3]), Buffer.from('cover', 'latin1'), Buffer.from([0]), JPEG,
  ])
  const frameHead = Buffer.alloc(10)
  frameHead.write('APIC', 0, 'latin1'); frameHead.writeUInt32BE(apicBody.length, 4)
  const frames = Buffer.concat([frameHead, apicBody])
  const header = Buffer.alloc(10)
  header.write('ID3', 0, 'latin1'); header[3] = 3
  header[6] = (frames.length >> 21) & 0x7f; header[7] = (frames.length >> 14) & 0x7f
  header[8] = (frames.length >> 7) & 0x7f; header[9] = frames.length & 0x7f
  const buf = Buffer.concat([header, frames, Buffer.alloc(1024 * 1024, 0xff)])
  const { calls, rangeFetch } = rangeServer(buf)
  const blob = await extractCoverBlob(
    { id: 'm1', format: 'mp3', name: 'Book.mp3', size: buf.length }, { rangeFetch })
  assert.equal(blob.type, 'image/jpeg')
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), JPEG)
  assert.ok(calls.every(([s, e]) => e - s < buf.length))
})

test('CBR/PDF skipped lazy: null, zero fetches; failures never throw', async () => {
  let fetches = 0
  const rangeFetch = async () => { fetches++; throw new Error('boom') }
  for (const format of ['cbr', 'pdf', 'other']) {
    assert.equal(await extractCoverBlob(
      { id: 'z', format, name: `x.${format}`, size: 1000 }, { rangeFetch }), null)
  }
  assert.equal(fetches, 0)
  assert.equal(await extractCoverBlob(
    { id: 'z', format: 'cbz', name: 'x.cbz', size: 1000 }, { rangeFetch }), null)
})
