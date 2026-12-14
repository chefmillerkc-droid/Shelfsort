// Cache tests — NO size cap (Casey, 2026-12-14: the 1.5GB cap
// rejected a 2.01GB omnibus CBZ). Run: node --test tests/cache.test.mjs
// In-memory backend (no IndexedDB in Node); the same createCache
// logic drives IndexedDB/native backends.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CACHE_CAP_BYTES,
  CacheCapacityError,
  planEviction,
  createCache,
} from '../src/lib/cache.js'

const entry = (id, size, lastAccess, pinned = false) => ({ id, size, lastAccess, pinned })
const item = (id, size) => ({ id, name: `${id}.epub`, format: 'epub', size })
const fetchOf = (size) => async () => new Blob([new Uint8Array(size)])

test('there is no cap', () => {
  assert.equal(CACHE_CAP_BYTES, Infinity)
})

test('planEviction: never evicts, always fits, reports projected total', () => {
  const plan = planEviction([entry('a', 900, 1, true), entry('b', 900, 2)], 5000, 1000)
  assert.deepEqual(plan.evict, [])
  assert.equal(plan.fits, true)
  assert.equal(plan.projectedBytes, 6800)
})

test('planEviction: re-caching same id replaces, not double-counts', () => {
  const plan = planEviction([entry('a', 900, 1)], 950, 1000, 'a')
  assert.deepEqual(plan.evict, [])
  assert.equal(plan.projectedBytes, 950)
})

test('ensure: downloads, caches, second call is from cache', async () => {
  const cache = createCache({ backend: 'memory' })
  let fetches = 0
  const fetchFn = async () => { fetches++; return new Blob([new Uint8Array(100)]) }
  const first = await cache.ensure(item('a', 100), fetchFn)
  assert.equal(first.fromCache, false)
  const second = await cache.ensure(item('a', 100), fetchFn)
  assert.equal(second.fromCache, true)
  assert.equal(fetches, 1)
  assert.equal(await cache.isCached('a'), true)
  assert.equal((await cache.usage()).bytes, 100)
})

test('ensure: nothing is ever evicted, however much accumulates', async () => {
  const cache = createCache({ backend: 'memory' })
  await cache.ensure(item('a', 400), fetchOf(400))
  await cache.ensure(item('b', 400), fetchOf(400))
  await cache.ensure(item('c', 400), fetchOf(400))
  await cache.ensure(item('d', 400), fetchOf(400))
  for (const id of ['a', 'b', 'c', 'd']) assert.equal(await cache.isCached(id), true)
  assert.equal((await cache.usage()).bytes, 1600)
})

test('ensure: item larger than the old 1.5GB cap stores fine', async () => {
  const cache = createCache({ backend: 'memory' })
  // Metadata size is the real-world case (2.01GB omnibus); the blob
  // here is small — what matters is no size gate rejects it.
  const stored = await cache.ensure(
    { id: 'gambit', name: 'Trial of Gambit.cbz', format: 'cbz', size: 2.01e9 },
    fetchOf(5000),
  )
  assert.equal(stored.fromCache, false)
  assert.equal(await cache.isCached('gambit'), true)
})

test('store: huge local import stores; pin intent recorded', async () => {
  const cache = createCache({ backend: 'memory' })
  const local = { id: 'local:big.cbz:2010000000', name: 'big.cbz', format: 'cbz', size: 2.01e9 }
  const stored = await cache.store(local, new Blob([new Uint8Array(5000)]), { pinned: true })
  assert.equal(stored.pinned, true)
  assert.ok(await cache.getBlob(local.id))
})

test('pin before download: intent applies when bytes arrive', async () => {
  const cache = createCache({ backend: 'memory' })
  await cache.pin('a')
  const stored = await cache.ensure(item('a', 600), fetchOf(600))
  assert.equal(stored.pinned, true)
  assert.equal((await cache.usage()).pinnedBytes, 600)
})

test('clearUnpinned: removes downloads, keeps pinned (local imports)', async () => {
  const cache = createCache({ backend: 'memory' })
  await cache.ensure(item('a', 300), fetchOf(300))
  await cache.ensure(item('b', 200), fetchOf(200))
  await cache.store(item('local1', 500), new Blob([new Uint8Array(500)]), { pinned: true })
  const { count, bytes } = await cache.clearUnpinned()
  assert.equal(count, 2)
  assert.equal(bytes, 500)
  assert.equal(await cache.isCached('a'), false)
  assert.equal(await cache.isCached('local1'), true)
  assert.equal((await cache.usage()).bytes, 500)
})

test('storage-full backend error surfaces as a plain CacheCapacityError', async () => {
  const fullBackend = {
    async getEntry() { return null },
    async listEntries() { return [] },
    async putEntry() { const e = new Error('quota exceeded'); e.name = 'QuotaExceededError'; throw e },
    async updateEntry() {},
    async deleteEntry() {},
    async getBlob() { return null },
    async getUri() { return null },
    async getPins() { return new Set() },
    async setPin() {},
  }
  const cache = createCache({ backend: fullBackend })
  await assert.rejects(
    cache.store(item('x', 100), new Blob([new Uint8Array(100)])),
    (e) => e instanceof CacheCapacityError && /Not enough free space/.test(e.message),
  )
})

test('unpin, remove, list, usage accounting', async () => {
  const cache = createCache({ backend: 'memory' })
  await cache.ensure(item('a', 300), fetchOf(300))
  await cache.ensure(item('b', 200), fetchOf(200))
  await cache.pin('a')
  await cache.unpin('a')
  assert.equal((await cache.usage()).pinnedBytes, 0)
  await cache.remove('a')
  assert.equal(await cache.isCached('a'), false)
  const usage = await cache.usage()
  assert.equal(usage.bytes, 200)
  assert.equal(usage.count, 1)
  assert.equal(usage.capBytes, Infinity)
  assert.equal(usage.freeBytes, Infinity)
  assert.deepEqual((await cache.list()).map((e) => e.id), ['b'])
  assert.equal((await cache.getBlob('b')).size, 200)
  assert.equal(await cache.getBlob('missing'), null)
})

// --- Chunked native writes (Invalid string length fix, 2026-12-14) --
import { planChunks, bytesToBase64, writeBlobChunked, NATIVE_CHUNK_BYTES } from '../src/lib/cache.js'

test('planChunks: boundaries cover exactly, chunk size multiple of 3', () => {
  assert.equal(NATIVE_CHUNK_BYTES % 3, 0)
  assert.deepEqual(planChunks(0, 6), [{ start: 0, end: 0 }])
  assert.deepEqual(planChunks(6, 6), [{ start: 0, end: 6 }])
  assert.deepEqual(planChunks(13, 6),
    [{ start: 0, end: 6 }, { start: 6, end: 12 }, { start: 12, end: 13 }])
  assert.throws(() => planChunks(10, 5), /multiple of 3/)
})

test('chunk base64 concatenates to whole-file base64 (no padding seams)', () => {
  const bytes = new Uint8Array(1000).map((_, i) => (i * 37) % 256)
  const joined = planChunks(bytes.length, 99)
    .map(({ start, end }) => bytesToBase64(bytes.subarray(start, end))).join('')
  assert.equal(joined, bytesToBase64(bytes))
  assert.equal(atob(joined).length, 1000)
})

function fakeFilesystem({ failOnAppend = -1 } = {}) {
  const files = new Map(); const calls = []
  return {
    files, calls,
    async writeFile({ path, data }) { calls.push(['write', path]); files.set(path, data) },
    async appendFile({ path, data }) {
      calls.push(['append', path])
      if (calls.filter((c) => c[0] === 'append').length === failOnAppend) throw new Error('disk gone')
      files.set(path, (files.get(path) || '') + data)
    },
    async deleteFile({ path }) { calls.push(['delete', path]); files.delete(path) },
    async rename({ from, to }) { calls.push(['rename', from, to]); files.set(to, files.get(from)); files.delete(from) },
  }
}

test('writeBlobChunked: write+append+.part rename, progress, bytes intact', async () => {
  const fs = fakeFilesystem()
  const blob = new Blob([new Uint8Array(250).map((_, i) => i % 256)])
  const progress = []
  await writeBlobChunked(fs, { path: 'dir/book.m4b', directory: 'DATA' }, blob,
    { chunkBytes: 99, onProgress: (p) => progress.push(p) })
  assert.deepEqual(fs.calls.map((c) => c[0]), ['write', 'append', 'append', 'delete', 'rename'])
  assert.equal(fs.files.has('dir/book.m4b.part'), false)
  assert.equal(atob(fs.files.get('dir/book.m4b')).length, 250)
  assert.deepEqual(progress, [
    { loaded: 99, total: 250 }, { loaded: 198, total: 250 }, { loaded: 250, total: 250 }])
})

test('writeBlobChunked: failure rolls back .part, keeps previous copy', async () => {
  const fs = fakeFilesystem({ failOnAppend: 1 })
  fs.files.set('dir/book.m4b', 'previous-good')
  await assert.rejects(
    writeBlobChunked(fs, { path: 'dir/book.m4b', directory: 'DATA' },
      new Blob([new Uint8Array(250)]), { chunkBytes: 99 }),
    /disk gone/)
  assert.equal(fs.files.get('dir/book.m4b'), 'previous-good')
  assert.equal(fs.files.has('dir/book.m4b.part'), false)
})

test('writeBlobChunked: abort between chunks rolls back', async () => {
  const fs = fakeFilesystem()
  const ctl = new AbortController()
  await assert.rejects(
    writeBlobChunked(fs, { path: 'b.cbz', directory: 'DATA' },
      new Blob([new Uint8Array(250)]),
      { chunkBytes: 99, signal: ctl.signal, onProgress: () => ctl.abort() }),
    /cancelled/)
  assert.equal(fs.files.size, 0)
})

// --- Disk-backed native reads (read-back Invalid string length) ---
import {
  chooseReadStrategy, readNativeBlob, NativeBackend,
  SMALL_READ_BYTES, BASE64_FALLBACK_MAX_BYTES,
} from '../src/lib/cache.js'

test('chooseReadStrategy: small=base64, large=fetch, unknown=fetch', () => {
  const caps = { hasConvertFileSrc: true, hasFetch: true }
  assert.equal(chooseReadStrategy({ size: 1024, ...caps }), 'base64')
  assert.equal(chooseReadStrategy({ size: SMALL_READ_BYTES, ...caps }), 'base64')
  assert.equal(chooseReadStrategy({ size: SMALL_READ_BYTES + 1, ...caps }), 'fetch')
  assert.equal(chooseReadStrategy({ size: 2.01e9, ...caps }), 'fetch')
  assert.equal(chooseReadStrategy({ size: 0, ...caps }), 'fetch')
  assert.equal(chooseReadStrategy({ size: 1024 }), 'base64')
  assert.equal(chooseReadStrategy({ size: 2.01e9 }), 'unavailable')
  assert.equal(chooseReadStrategy({ size: 2.01e9, hasFetch: true }), 'unavailable')
})

function fakeReadFilesystem(bytes) {
  const calls = []
  return {
    calls,
    async getUri({ path }) { calls.push(['getUri', path]); return { uri: `file:///data/${path}` } },
    async readFile({ path }) {
      calls.push(['readFile', path])
      return { data: bytesToBase64(bytes) }
    },
  }
}

test('readNativeBlob: large file fetches via convertFileSrc, mime preserved, no base64', async () => {
  const payload = new Uint8Array(64).map((_, i) => i)
  const fs = fakeReadFilesystem(payload)
  const fetched = []
  const blob = await readNativeBlob(
    {
      Filesystem: fs,
      convertFileSrc: (uri) => uri.replace('file://', 'https://localhost/_capacitor_file_'),
      fetchFn: async (url) => {
        fetched.push(url)
        return { ok: true, blob: async () => new Blob([payload], { type: 'application/octet-stream' }) }
      },
    },
    { path: 'shelfsort-cache/big.m4b', directory: 'DATA', mimeType: 'audio/mp4', size: BASE64_FALLBACK_MAX_BYTES + 64 },
  ).catch((e) => e)
  // size deliberately > payload to prove fetch path chosen; mismatch
  // on a huge file must error, NOT fall back to base64.
  assert.match(String(blob.message), /size mismatch/)
  assert.deepEqual(fs.calls.map((c) => c[0]), ['getUri'])
  assert.match(fetched[0], /_capacitor_file_/)
})

test('readNativeBlob: fetch success returns blob with stored mime type', async () => {
  const payload = new Uint8Array(100).map((_, i) => 255 - i)
  const fs = fakeReadFilesystem(payload)
  const blob = await readNativeBlob(
    {
      Filesystem: fs,
      convertFileSrc: (uri) => `https://localhost/_capacitor_file_${uri}`,
      fetchFn: async () => ({ ok: true, blob: async () => new Blob([payload], { type: 'application/octet-stream' }) }),
    },
    // size above SMALL_READ_BYTES would mismatch payload; use a
    // payload-sized entry but force fetch via unknown-size rule:
    { path: 'x.cbz', directory: 'DATA', mimeType: 'application/vnd.comicbook+zip', size: 0 },
  )
  assert.equal(blob.size, 100)
  assert.equal(blob.type, 'application/vnd.comicbook+zip')
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), payload)
  assert.deepEqual(fs.calls.map((c) => c[0]), ['getUri'])
})

test('readNativeBlob: small file uses base64 readFile, never fetch', async () => {
  const payload = new Uint8Array([1, 2, 3, 4])
  const fs = fakeReadFilesystem(payload)
  let fetches = 0
  const blob = await readNativeBlob(
    { Filesystem: fs, convertFileSrc: (u) => u, fetchFn: async () => { fetches++; throw new Error('no') } },
    { path: 'cover.jpg', directory: 'DATA', mimeType: 'image/jpeg', size: 4 },
  )
  assert.equal(fetches, 0)
  assert.equal(blob.type, 'image/jpeg')
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), payload)
})

test('readNativeBlob: fetch failure falls back to base64 only within bound', async () => {
  const payload = new Uint8Array(50).fill(7)
  const fs = fakeReadFilesystem(payload)
  const deps = {
    Filesystem: fs, convertFileSrc: (u) => u,
    fetchFn: async () => { throw new Error('net down') },
  }
  // Mid-size -> fetch first, bounded fallback succeeds.
  const blob = await readNativeBlob(deps, { path: 'a.epub', directory: 'DATA', mimeType: '', size: SMALL_READ_BYTES + 50 })
  assert.equal(blob.size, 50)
  // Huge file -> no base64 attempt, clear error.
  await assert.rejects(
    readNativeBlob(deps, { path: 'g.cbz', directory: 'DATA', size: BASE64_FALLBACK_MAX_BYTES + 1 }),
    /Disk-backed read failed.*net down/)
  assert.equal(fs.calls.filter((c) => c[0] === 'readFile').length, 1)
})

test('NativeBackend.getBlob: routes through disk-backed read with entry meta', async () => {
  const payload = new Uint8Array(20).fill(9)
  const fs = fakeReadFilesystem(payload)
  fs.readFile = async ({ path, encoding }) => {
    fs.calls.push(['readFile', path])
    if (encoding === 'utf8') {
      return { data: JSON.stringify({ entries: { big: { id: 'big', fileName: 'big.m4b', size: 0, mimeType: 'audio/mp4' } }, pins: [] }) }
    }
    return { data: bytesToBase64(payload) }
  }
  const backend = new NativeBackend(fs, { Data: 'DATA' }, {
    convertFileSrc: (uri) => `https://localhost/_capacitor_file_${uri}`,
    fetchFn: async () => ({ ok: true, blob: async () => new Blob([payload]) }),
  })
  const blob = await backend.getBlob('big')
  assert.equal(blob.size, 20)
  assert.equal(blob.type, 'audio/mp4')
  assert.equal(await backend.getBlob('missing'), null)
})
