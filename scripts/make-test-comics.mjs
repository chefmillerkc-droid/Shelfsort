// Synthetic comic fixtures for tests (no binary fixtures committed).
//
// Generates a CBZ (zip via jszip) of generated PNG pages. PNGs are
// encoded here in pure JS (zlib deflate + CRC32) so the fixture needs
// no image library and runs anywhere Node does. Each page is a solid
// colour whose hue rotates by page, with a black bar whose height
// grows with the page number — pages are visually distinguishable and
// byte-distinct, which lets tests prove they extracted the right page.
//
// Library use (tests):  import { buildTestCbz } from '../scripts/make-test-comics.mjs'
// CLI use:              node scripts/make-test-comics.mjs [out.cbz] [pageCount]
import { deflateSync } from 'node:zlib'
import JSZip from 'jszip'

// --- minimal PNG encoder (8-bit RGB, no interlace) --------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

export function makePng(width, height, rgbAt) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colour type: truecolour RGB
  const raw = Buffer.alloc(height * (1 + width * 3))
  let o = 0
  for (let y = 0; y < height; y++) {
    raw[o++] = 0 // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b] = rgbAt(x, y)
      raw[o++] = r; raw[o++] = g; raw[o++] = b
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

// Page i (0-based): distinct solid colour + black bar of height
// (i+1)*4 px at the top, so page identity survives a visual check too.
export function makeTestPagePng(i, width = 200, height = 300) {
  const r = (i * 67) % 256
  const g = (i * 131 + 40) % 256
  const b = (i * 197 + 90) % 256
  const bar = Math.min(height, (i + 1) * 4)
  return makePng(width, height, (x, y) => (y < bar ? [0, 0, 0] : [r, g, b]))
}

// Build a CBZ ArrayBuffer. Page names are deliberately UNPADDED
// (page1.png … page12.png) and inserted out of order, so a reader
// that sorts lexicographically instead of naturally fails the test.
// A ComicInfo.xml and a non-image junk entry are included, as in real
// archives.
export async function buildTestCbz(pageCount = 12) {
  const zip = new JSZip()
  const order = [...Array(pageCount).keys()].reverse()
  for (const i of order) zip.file(`page${i + 1}.png`, makeTestPagePng(i))
  zip.file('ComicInfo.xml', [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<ComicInfo><Title>Synthetic Test Comic</Title><Series>Test Series</Series>',
    '<Number>3</Number><Writer>Fixture Generator</Writer></ComicInfo>',
  ].join(''))
  zip.file('notes.txt', 'not a page — must be ignored by the reader')
  zip.file('__MACOSX/._page1.png', 'junk — must be ignored')
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { writeFileSync } = await import('node:fs')
  const out = process.argv[2] || '/tmp/test-comic.cbz'
  const pages = Number(process.argv[3] || 12)
  const buf = await buildTestCbz(pages)
  writeFileSync(out, Buffer.from(buf))
  console.log(`wrote ${out}: ${pages} pages, ${buf.byteLength} bytes`)
}
