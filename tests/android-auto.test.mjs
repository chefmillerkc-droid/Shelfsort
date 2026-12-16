import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildCarCatalog, mergeCarPositions } from '../src/lib/androidAuto.js'

const item = (over) => ({
  id: 'a', title: 'Book', author: 'Author', shelf: 'Audiobooks',
  seriesPath: ['Series'], format: 'm4b', ...over,
})

test('car catalog: downloaded audiobooks only, no TTS/reading formats', () => {
  const items = [
    item({ id: 'm4b1' }),
    item({ id: 'mp3-1', format: 'mp3', title: 'Parts' }),
    item({ id: 'local1', format: 'm4a', shelf: 'Local', seriesPath: [] }),
    item({ id: 'epub1', format: 'epub' }),
    item({ id: 'cbz1', format: 'cbz' }),
    item({ id: 'pdf1', format: 'pdf' }),
    item({ id: 'not-downloaded' }),
  ]
  const snap = buildCarCatalog(items, {}, new Set(['m4b1', 'mp3-1', 'local1', 'epub1', 'cbz1', 'pdf1']))
  assert.deepEqual(snap.books.map((b) => b.id).sort(), ['local1', 'm4b1', 'mp3-1'])
})

test('car catalog carries resume position and series path', () => {
  const snap = buildCarCatalog(
    [item({ id: 'x', seriesPath: ['Mistborn', 'Era 1'] })],
    { x: { positionSec: 123.5, durationSec: 3600, updatedAt: 42 } },
    ['x'],
  )
  assert.equal(snap.books[0].positionSec, 123.5)
  assert.equal(snap.books[0].durationSec, 3600)
  assert.equal(snap.books[0].updatedAt, 42)
  assert.deepEqual(snap.books[0].seriesPath, ['Mistborn', 'Era 1'])
})

test('mergeCarPositions: newer car position wins, older never clobbers', () => {
  const local = { a: { positionSec: 100, durationSec: 1000, percent: 10, updatedAt: 500 } }
  const newer = mergeCarPositions(local, { a: { positionSec: 400, durationSec: 1000, updatedAt: 900 } })
  assert.equal(newer.a.positionSec, 400)
  assert.equal(newer.a.percent, 40)
  const older = mergeCarPositions(local, { a: { positionSec: 400, durationSec: 1000, updatedAt: 100 } })
  assert.equal(older, local) // unchanged reference
  const noStamp = mergeCarPositions(local, { a: { positionSec: 400 } })
  assert.equal(noStamp, local)
})

test('native Auto service is declared for Android Auto discovery', () => {
  const manifest = readFileSync(
    'native/tts-plugin/android/src/main/AndroidManifest.xml', 'utf8')
  assert.match(manifest, /ShelfSortAutoService/)
  assert.match(manifest, /androidx\.media3\.session\.MediaLibraryService/)
  assert.match(manifest, /android\.media\.browse\.MediaBrowserService/)
  assert.match(manifest, /com\.google\.android\.gms\.car\.application/)
  const desc = readFileSync(
    'native/tts-plugin/android/src/main/res/xml/automotive_app_desc.xml', 'utf8')
  assert.match(desc, /<uses name="media" \/>/)
})

test('Auto plugin registered in BOTH MainActivity writers (DriveAuth lesson)', () => {
  const patch = readFileSync('scripts/patch-main-activity.mjs', 'utf8')
  assert.match(patch, /registerPlugin\(ShelfSortAutoPlugin\.class\)/)
  const install = readFileSync('native/tts-plugin/install.mjs', 'utf8')
  assert.match(install, /registerPlugin\(ShelfSortAutoPlugin\.class\)/)
})

test('media3 deps pinned to playlist plugin version for dedupe', () => {
  const gradle = readFileSync('native/tts-plugin/android/build.gradle', 'utf8')
  assert.match(gradle, /media3-exoplayer:1\.11\.1/)
  assert.match(gradle, /media3-session:1\.11\.1/)
})
