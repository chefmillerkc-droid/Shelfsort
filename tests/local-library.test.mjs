// Persistent Local shelf: metadata store, dedupe, cache store/pin.
// Run: node --test tests/local-library.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatForFile, localItemId, localCoverId, makeLocalItem,
  loadLocalItems, saveLocalItems, upsertLocalItem, removeLocalItem,
  dataUrlToBlob, metadataStrategy, extractLocalMetadata,
  METADATA_WHOLE_FILE_LIMIT,
} from '../src/lib/localLibrary.js'
import { createCache } from '../src/lib/cache.js'
import { findReadAlongFor, buildShelfTree, searchItems } from '../src/lib/catalogDrive.js'

const fakeStorage = () => {
  const map = new Map()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
  }
}
const file = (name, size = 100) => ({ name, size, type: '', lastModified: 123 })

test('formatForFile accepts the reader/player formats incl. m4a', () => {
  for (const ext of ['epub', 'pdf', 'cbz', 'cbr', 'm4b', 'm4a', 'mp3']) {
    assert.equal(formatForFile(`Book.${ext.toUpperCase()}`), ext)
  }
  assert.equal(formatForFile('notes.txt'), null)
  assert.equal(formatForFile('noext'), null)
})

test('makeLocalItem: Local shelf, stable id, filename title fallback', () => {
  const item = makeLocalItem(file('03 Beneath the Sugar Sky.m4b', 500), {}, 999)
  assert.equal(item.id, 'local:03 Beneath the Sugar Sky.m4b:500')
  assert.equal(item.id, localItemId('03 Beneath the Sugar Sky.m4b', 500))
  assert.equal(item.shelf, 'Local')
  assert.equal(item.source, 'local')
  assert.equal(item.title, 'Beneath the Sugar Sky')
  assert.equal(item.coverId, null)
  assert.equal(item.addedAt, 999)
})

test('makeLocalItem: embedded metadata wins, cover id + series path', () => {
  const item = makeLocalItem(file('x.epub'), {
    title: 'Real Title', author: 'An Author', series: 'A Series', hasCover: true,
  })
  assert.equal(item.title, 'Real Title')
  assert.equal(item.author, 'An Author')
  assert.deepEqual(item.seriesPath, ['A Series'])
  assert.equal(item.coverId, localCoverId(item.id))
})

test('metadata store round-trips and drops invalid rows', () => {
  const storage = fakeStorage()
  const a = makeLocalItem(file('a.epub', 10), {}, 1)
  const b = makeLocalItem(file('b.m4a', 20), {}, 2)
  saveLocalItems([a, b], storage)
  assert.deepEqual(loadLocalItems(storage).map((i) => i.id), [a.id, b.id])
  storage.setItem('shelfsort-local-library-v1',
    JSON.stringify([a, { id: 'drive:1', name: 'x', format: 'epub' }, null, { id: 'local:y:1' }]))
  assert.deepEqual(loadLocalItems(storage).map((i) => i.id), [a.id])
  storage.setItem('shelfsort-local-library-v1', '{broken')
  assert.deepEqual(loadLocalItems(storage), [])
})

test('upsert dedupes same name+size, keeps original addedAt', () => {
  const first = makeLocalItem(file('a.epub', 10), {}, 100)
  const again = makeLocalItem(file('a.epub', 10), { title: 'New Meta' }, 200)
  const other = makeLocalItem(file('a.epub', 11), {}, 300) // different size = different book
  let r = upsertLocalItem([], first)
  assert.equal(r.replaced, false)
  r = upsertLocalItem(r.items, again)
  assert.equal(r.replaced, true)
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].addedAt, 100)
  assert.equal(r.items[0].title, 'New Meta')
  r = upsertLocalItem(r.items, other)
  assert.equal(r.items.length, 2)
  assert.deepEqual(removeLocalItem(r.items, first.id).map((i) => i.id), [other.id])
})

test('dataUrlToBlob decodes base64 covers', async () => {
  const blob = dataUrlToBlob(`data:image/jpeg;base64,${Buffer.from([1, 2, 3]).toString('base64')}`)
  assert.equal(blob.type, 'image/jpeg')
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2, 3])
  assert.equal(dataUrlToBlob('not a data url'), null)
})

test('cache.store: no cap — local + Drive bytes coexist, clearUnpinned keeps local', async () => {
  const cache = createCache({ backend: 'memory' })
  const local = makeLocalItem(file('big.m4b', 600))
  await cache.store(local, new Blob([new Uint8Array(600)]), { pinned: true })
  // No cap: a Drive download stores alongside, evicting nothing.
  await cache.ensure({ id: 'drive1', name: 'd.epub', format: 'epub', size: 600 },
    async () => new Blob([new Uint8Array(600)]))
  let usage = await cache.usage()
  assert.equal(usage.bytes, 1200)
  assert.equal(usage.pinnedBytes, 600)
  // Clear-unpinned removes the Drive download, never the local import.
  await cache.clearUnpinned()
  usage = await cache.usage()
  assert.equal(usage.bytes, 600)
  assert.ok(await cache.getBlob(local.id))
})

test('cache.store: re-import replaces bytes, remove frees space', async () => {
  const cache = createCache({ backend: 'memory' })
  const item = makeLocalItem(file('a.epub', 100))
  await cache.store(item, new Blob([new Uint8Array(100)]), { pinned: true })
  await cache.store(item, new Blob([new Uint8Array(100).fill(7)]), { pinned: true })
  assert.equal((await cache.usage()).bytes, 100) // not double-counted
  const blob = await cache.getBlob(item.id)
  assert.equal(new Uint8Array(await blob.arrayBuffer())[0], 7)
  await cache.remove(item.id)
  assert.equal((await cache.usage()).bytes, 0)
  assert.equal(await cache.getBlob(item.id), null)
})

test('local items appear in shelf tree, search, and read-along pairing', () => {
  const epub = makeLocalItem(file('The Devils.epub', 10))
  const m4a = makeLocalItem(file('The Devils.m4a', 20))
  const tree = buildShelfTree([epub, m4a])
  assert.equal(tree.length, 1)
  assert.equal(tree[0].name, 'Local')
  assert.equal(tree[0].count, 2)
  assert.deepEqual(searchItems([epub, m4a], 'devils').map((i) => i.id).sort(),
    [epub.id, m4a.id].sort())
  assert.equal(findReadAlongFor(epub, [epub, m4a])?.id, m4a.id)
  assert.equal(findReadAlongFor(m4a, [epub, m4a])?.id, epub.id)
})

test('metadataStrategy: audio always slice-based, whole-file parsers size-capped', () => {
  assert.equal(metadataStrategy('m4b', 2 * 1024 ** 3), 'audio-slice')
  assert.equal(metadataStrategy('mp3', 600 * 1024 ** 2), 'audio-slice')
  assert.equal(metadataStrategy('epub', 1024), 'whole')
  assert.equal(metadataStrategy('cbz', METADATA_WHOLE_FILE_LIMIT), 'comic-slice')
  assert.equal(metadataStrategy('cbz', 2 * 1024 ** 3), 'comic-slice') // ZIP64 range reader
  assert.equal(metadataStrategy('pdf', 500 * 1024 ** 2), 'skip')
})

test('extractLocalMetadata: oversize comic uses slice reads only, never throws', async () => {
  const huge = { name: 'Gambit.cbz', size: 2 * 1024 ** 3,
    slice: () => new Blob([]),
    arrayBuffer: async () => { throw new Error('must not be read whole') } }
  assert.deepEqual(await extractLocalMetadata(huge, 'cbz'),
    { title: '', author: '', series: '', coverBlob: null })
})

test('extractLocalMetadata: garbage audio imports with empty metadata', async () => {
  const junk = new Blob([new Uint8Array(2048)])
  junk.name = 'junk.m4b'
  const meta = await extractLocalMetadata(junk, 'm4b')
  assert.equal(meta.coverBlob, null)
})

test('dataUrlToBlob refuses oversize covers', () => {
  assert.equal(dataUrlToBlob(`data:image/jpeg;base64,${'A'.repeat(13 * 1024 * 1024)}`), null)
})
