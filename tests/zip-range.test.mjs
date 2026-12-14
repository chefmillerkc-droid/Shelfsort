// ZIP64 range-reader tests: the 2.01GB Gambit CBZ case (Casey,
// 2026-12-14) without committing a 2GB fixture. A fake sparse
// Blob-like source simulates offsets past 2GB and records every
// slice, proving the reader never asks for a whole-file read.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { openZipRange } from '../src/lib/zipRange.js'
import { parseComic, getComicPageBlob } from '../src/lib/comic.js'

const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b }
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b }
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b }

// Build one entry's local record + central record. zip64:true
// saturates central sizes/offset and puts real values in the
// 0x0001 extra field, as writers do for >2GB archives.
function entryRecords({ name, data, method = 0, offset = 0, zip64 = false }) {
  const nameBuf = Buffer.from(name)
  const comp = method === 8 ? deflateRawSync(data) : data
  const local = Buffer.concat([
    u32(0x04034b50), u16(45), u16(0x800), u16(method), u16(0), u16(0),
    u32(0), u32(zip64 ? 0xffffffff : comp.length), u32(zip64 ? 0xffffffff : data.length),
    u16(nameBuf.length), u16(0), nameBuf, comp,
  ])
  let extra = Buffer.alloc(0)
  if (zip64) {
    const body = Buffer.concat([u64(data.length), u64(comp.length), u64(offset)])
    extra = Buffer.concat([u16(0x0001), u16(body.length), body])
  }
  const central = Buffer.concat([
    u32(0x02014b50), u16(45), u16(45), u16(0x800), u16(method), u16(0), u16(0),
    u32(0), u32(zip64 ? 0xffffffff : comp.length), u32(zip64 ? 0xffffffff : data.length),
    u16(nameBuf.length), u16(extra.length), u16(0), u16(0), u16(0),
    u32(0), u32(zip64 ? 0xffffffff : offset), nameBuf, extra,
  ])
  return { local, central, compLen: comp.length }
}

function eocd({ count, cdSize, cdOffset, zip64 = false }) {
  if (!zip64) {
    return Buffer.concat([
      u32(0x06054b50), u16(0), u16(0), u16(count), u16(count),
      u32(cdSize), u32(cdOffset), u16(0),
    ])
  }
  const zip64Rec = Buffer.concat([
    u32(0x06064b50), u64(44), u16(45), u16(45), u32(0), u32(0),
    u64(count), u64(count), u64(cdSize), u64(cdOffset),
  ])
  const locator = Buffer.concat([
    u32(0x07064b50), u32(0), u64(cdOffset + cdSize), u32(1),
  ])
  const plain = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(0xffff), u16(0xffff),
    u32(0xffffffff), u32(0xffffffff), u16(0),
  ])
  return Buffer.concat([zip64Rec, locator, plain])
}

function buildZip(specs, { zip64 = false } = {}) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const spec of specs) {
    const { local, central } = entryRecords({ ...spec, offset, zip64 })
    locals.push(local); centrals.push(central); offset += local.length
  }
  const cd = Buffer.concat(centrals)
  return Buffer.concat([...locals, cd, eocd({ count: specs.length, cdSize: cd.length, cdOffset: offset, zip64 })])
}

const page = (n) => Buffer.from(`\x89PNG page ${n} `.repeat(50))

test('ZIP64 EOCD + saturated fields + zip64 extras: list and extract stored/deflated pages', async () => {
  const zip = buildZip([
    { name: 'page1.png', data: page(1), method: 0 },
    { name: 'page2.png', data: page(2), method: 8 },
    { name: 'ComicInfo.xml', data: Buffer.from('<ComicInfo><Title>Gambit</Title></ComicInfo>'), method: 8 },
  ], { zip64: true })
  const blob = new Blob([zip])
  const meta = await parseComic(blob, 'Gambit.cbz')
  assert.deepEqual(meta.pageNames, ['page1.png', 'page2.png'])
  assert.equal(meta.title, 'Gambit')
  for (const n of [1, 2]) {
    const got = Buffer.from(await (await getComicPageBlob(blob, `page${n}.png`, 'Gambit.cbz')).arrayBuffer())
    assert.ok(got.equals(page(n)), `page${n} bytes differ`)
  }
})

test('plain ZIP (no ZIP64) still opens via range reader', async () => {
  const zip = buildZip([{ name: 'p1.jpg', data: page(9), method: 8 }])
  const meta = await parseComic(new Blob([zip]), 'small.cbz')
  assert.deepEqual(meta.pageNames, ['p1.jpg'])
})

test('fake >2GB sparse archive: bounded slices only, page past 2GB extracts', async () => {
  const BASE = 2_200_000_000 // > 2GiB, where whole-Blob reads die
  const specs = [
    { name: 'page1.png', data: page(1), method: 8 },
    { name: 'page2.png', data: page(2), method: 0 },
  ]
  const ranges = [] // { start, buf }
  const centrals = []
  let offset = BASE
  for (const spec of specs) {
    const { local, central } = entryRecords({ ...spec, offset, zip64: true })
    ranges.push({ start: offset, buf: local })
    centrals.push(central)
    offset += local.length
  }
  const cd = Buffer.concat(centrals)
  const tail = eocd({ count: specs.length, cdSize: cd.length, cdOffset: offset, zip64: true })
  ranges.push({ start: offset, buf: cd }, { start: offset + cd.length, buf: tail })
  const size = offset + cd.length + tail.length

  const slices = []
  const source = {
    size,
    slice(start, end) {
      slices.push(end - start)
      const out = Buffer.alloc(end - start)
      for (const r of ranges) {
        const s = Math.max(start, r.start)
        const e = Math.min(end, r.start + r.buf.length)
        if (e > s) r.buf.copy(out, s - start, s - r.start, e - r.start)
      }
      return new Blob([out])
    },
  }
  const zip = await openZipRange(source)
  assert.deepEqual(zip.entries.map((e) => e.name), ['page1.png', 'page2.png'])
  assert.ok(zip.entries[0].localHeaderOffset > 2 ** 31)
  for (const n of [1, 2]) {
    const blob = await zip.extract(zip.byName.get(`page${n}.png`), 'image/png')
    assert.ok(Buffer.from(await blob.arrayBuffer()).equals(page(n)))
  }
  assert.ok(Math.max(...slices) <= 1024 * 1024,
    `largest slice ${Math.max(...slices)} bytes — reader must stay range-bounded`)
})

test('truncated / non-zip archives fail with a clear error', async () => {
  await assert.rejects(() => openZipRange(new Blob([Buffer.alloc(100)])), /Not a ZIP/)
  const zip = buildZip([{ name: 'p1.png', data: page(1) }], { zip64: true })
  await assert.rejects(() => openZipRange(new Blob([zip.subarray(0, zip.length - 30)])), /ZIP|truncated/)
})
