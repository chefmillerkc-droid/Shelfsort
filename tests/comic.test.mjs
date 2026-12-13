// Comic extraction tests. Run: node --test tests/comic.test.mjs
//
// CBZ path: exercised end-to-end through src/lib/comic.js
// (parseComic / getComicPageBlob) against a synthetic archive from
// scripts/make-test-comics.mjs. comic.js is DOM-free on this path
// (cover data-URL via FileReader is best-effort and caught), so it
// runs in Node unchanged.
//
// CBR path: comic.js loads libarchive through Vite's `?worker`
// import, which only exists under Vite — that branch cannot run in
// plain Node. The large-file test below therefore drives the Node
// build of the SAME libarchive.js 2.0.2 wasm engine
// (libarchive.js/dist/libarchive-node.mjs) the same way comic.js
// does: list entries, natural-sort image names, extract ONE page at
// a time, reopening the archive per page (exactly what
// getComicPageBlob does today). It proves the engine + single-page
// strategy against a real ~287MB CBR; it does not prove the Vite
// worker bundling or on-phone memory, which need a device test.
//
// Large test is opt-in (never commit the file):
//   SHELFSORT_TEST_CBR=/tmp/spawn-v01.cbr node --test tests/comic.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { parseComic, getComicPageBlob, naturalCompare } from '../src/lib/comic.js'
import { buildTestCbz, makeTestPagePng } from '../scripts/make-test-comics.mjs'

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47]

function assertImageMagic(bytes, label) {
  const isPng = PNG_MAGIC.every((b, i) => bytes[i] === b)
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8
  const isWebp = Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF'
  const isGif = Buffer.from(bytes.subarray(0, 3)).toString('ascii') === 'GIF'
  assert.ok(isPng || isJpeg || isWebp || isGif, `${label}: not a recognised image (first bytes ${[...bytes.subarray(0, 4)]})`)
  return isPng ? 'png' : isJpeg ? 'jpeg' : isWebp ? 'webp' : 'gif'
}

test('CBZ: parseComic lists pages in natural order, ignores junk, reads ComicInfo', async () => {
  const buf = await buildTestCbz(12)
  const meta = await parseComic(buf, 'Synthetic Test Comic.cbz')
  assert.equal(meta.pageCount, 12)
  // Unpadded names: lexicographic sort would put page10 before page2.
  assert.deepEqual(meta.pageNames, Array.from({ length: 12 }, (_, i) => `page${i + 1}.png`))
  assert.equal(meta.title, 'Synthetic Test Comic')
  assert.equal(meta.series, 'Test Series')
  assert.equal(meta.seriesIndex, '3')
  assert.equal(meta.author, 'Fixture Generator')
})

test('CBZ: getComicPageBlob extracts first/middle/last page only, byte-exact', async () => {
  const buf = await buildTestCbz(12)
  const { pageNames } = await parseComic(buf, 'x.cbz')
  for (const idx of [0, 5, 11]) {
    const blob = await getComicPageBlob(buf, pageNames[idx], 'x.cbz')
    const bytes = Buffer.from(await blob.arrayBuffer())
    assert.equal(assertImageMagic(bytes, pageNames[idx]), 'png')
    assert.ok(bytes.equals(makeTestPagePng(idx)), `${pageNames[idx]} bytes differ from generated page ${idx}`)
  }
})

test('CBZ: missing page and unsupported archive fail clearly', async () => {
  const buf = await buildTestCbz(3)
  await assert.rejects(() => getComicPageBlob(buf, 'page99.png', 'x.cbz'), /Page not found/)
  await assert.rejects(() => parseComic(buf, 'x.rar'), /Unsupported comic archive/)
  await assert.rejects(() => parseComic(new ArrayBuffer(16), 'x.cbz'))
})

const CBR_PATH = process.env.SHELFSORT_TEST_CBR
test('CBR (real large file): list + single-page extraction of first/middle/last', {
  skip: CBR_PATH ? false : 'set SHELFSORT_TEST_CBR=/path/to/real.cbr to run',
  timeout: 600_000,
}, async () => {
  const { Archive } = await import('libarchive.js/dist/libarchive-node.mjs')
  const size = statSync(CBR_PATH).size
  const rss = () => Math.round(process.memoryUsage().rss / 1048576)
  console.log(`[cbr] file ${CBR_PATH} ${(size / 1048576).toFixed(1)}MB, rss before read ${rss()}MB`)

  let t = performance.now()
  const data = readFileSync(CBR_PATH)
  console.log(`[cbr] read into memory ${Math.round(performance.now() - t)}ms, rss ${rss()}MB`)
  const name = CBR_PATH.split('/').pop()

  // Parse phase, mirroring comic.js parseLibarchiveComic: open, list,
  // natural-sort image entries. No page extraction except cover in
  // comic.js; here none at all.
  t = performance.now()
  const archive = await Archive.open(new File([data], name))
  const encrypted = await archive.hasEncryptedData().catch(() => null)
  const entries = (await archive.getFilesArray())
    .filter((e) => e.file && typeof e.file.extract === 'function')
    .map((e) => ({ fullPath: `${e.path || ''}${e.file.name}`, entry: e.file }))
  const imageNames = entries
    .map((e) => e.fullPath)
    .filter((n) => /\.(jpe?g|png|gif|webp|avif|bmp)$/i.test(n) && !/(^|\/)__MACOSX\//.test(n))
    .sort(naturalCompare)
  await archive.close().catch(() => {})
  console.log(`[cbr] open+list ${Math.round(performance.now() - t)}ms, ${entries.length} entries, ` +
    `${imageNames.length} image pages, encrypted=${encrypted}, rss ${rss()}MB`)
  assert.ok(imageNames.length > 50, `expected a full volume, got ${imageNames.length} pages`)
  assert.equal(encrypted, false)

  // Extraction phase, mirroring getComicPageBlob: a FRESH archive
  // open per page, extract exactly one entry. This is the reader's
  // real per-page cost today and the number that decides whether
  // reopening per page is viable on a phone for 250-500MB CBRs.
  for (const idx of [0, Math.floor(imageNames.length / 2), imageNames.length - 1]) {
    const pageName = imageNames[idx]
    t = performance.now()
    const a = await Archive.open(new File([data], name))
    const byName = new Map(
      (await a.getFilesArray())
        .filter((e) => e.file && typeof e.file.extract === 'function')
        .map((e) => [`${e.path || ''}${e.file.name}`, e.file]),
    )
    const listMs = performance.now() - t
    t = performance.now()
    const file = await byName.get(pageName).extract()
    const bytes = Buffer.from(await file.arrayBuffer())
    const extractMs = performance.now() - t
    await a.close().catch(() => {})
    const kind = assertImageMagic(bytes, pageName)
    assert.ok(bytes.length > 10_000, `${pageName} suspiciously small: ${bytes.length} bytes`)
    console.log(`[cbr] page ${idx + 1}/${imageNames.length} ${pageName}: ${kind} ` +
      `${(bytes.length / 1024).toFixed(0)}KB, reopen+list ${Math.round(listMs)}ms, ` +
      `extract ${Math.round(extractMs)}ms, rss ${rss()}MB`)
  }
})
