// Cache cap / LRU tests. Run: node --test tests/cache.test.mjs
// Uses the pure eviction planner + in-memory backend (no IndexedDB in
// Node); the same createCache logic drives IndexedDB/native backends.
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

test('cap is exactly 1.5 GiB', () => {
  assert.equal(CACHE_CAP_BYTES, Math.floor(1.5 * 1024 ** 3))
})

test('planEviction: no eviction when it fits', () => {
  const plan = planEviction([entry('a', 100, 1)], 100, 1000)
  assert.deepEqual(plan.evict, [])
  assert.equal(plan.fits, true)
  assert.equal(plan.projectedBytes, 200)
})

test('planEviction: evicts least-recently-used first, only as much as needed', () => {
  const entries = [entry('new', 400, 300), entry('old', 400, 100), entry('mid', 400, 200)]
  const plan = planEviction(entries, 400, 1000)
  assert.deepEqual(plan.evict, ['old', 'mid'])
  assert.equal(plan.projectedBytes, 800)
  assert.equal(plan.fits, true)
})

test('planEviction: pinned items are never evicted; no room -> fits=false', () => {
  const entries = [entry('pinned', 900, 1, true), entry('free', 100, 2)]
  const plan = planEviction(entries, 500, 1000)
  assert.equal(plan.fits, false)
  assert.ok(!plan.evict.includes('pinned'))
})

test('planEviction: item larger than the whole cap throws a clear error', () => {
  assert.throws(() => planEviction([], 1001, 1000), CacheCapacityError)
  assert.throws(() => planEviction([], 1001, 1000), /larger than the whole/)
})

test('planEviction: re-caching same id replaces, not double-counts', () => {
  const plan = planEviction([entry('a', 900, 1)], 950, 1000, 'a')
  assert.deepEqual(plan.evict, [])
  assert.equal(plan.projectedBytes, 950)
})

test('ensure: downloads, caches, second call is from cache', async () => {
  const cache = createCache({ backend: 'memory', capBytes: 1000 })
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

test('ensure: evicts LRU unpinned before writing, never exceeds cap', async () => {
  const cache = createCache({ backend: 'memory', capBytes: 1000 })
  await cache.ensure(item('a', 400), fetchOf(400))
  await cache.ensure(item('b', 400), fetchOf(400))
  await cache.ensure(item('c', 400), fetchOf(400)) // evicts a (LRU)
  assert.equal(await cache.isCached('a'), false)
  assert.equal(await cache.isCached('b'), true)
  assert.equal(await cache.isCached('c'), true)
  const usage = await cache.usage()
  assert.ok(usage.bytes <= 1000, `usage ${usage.bytes} exceeds cap`)
  assert.equal(usage.bytes, 800)
})

test('ensure: reading an item makes it most-recently-used', async () => {
  const cache = createCache({ backend: 'memory', capBytes: 1000 })
  await cache.ensure(item('a', 400), fetchOf(400))
  await new Promise((r) => setTimeout(r, 2))
  await cache.ensure(item('b', 400), fetchOf(400))
  await new Promise((r) => setTimeout(r, 2))
  await cache.getBlob('a') // touch a -> b is now LRU
  await cache.ensure(item('c', 400), fetchOf(400))
  assert.equal(await cache.isCached('a'), true)
  assert.equal(await cache.isCached('b'), false)
})

test('pin protects from eviction; pin-before-download is honored', async () => {
  const cache = createCache({ backend: 'memory', capBytes: 1000 })
  await cache.pin('a') // intent before the bytes exist
  const stored = await cache.ensure(item('a', 600), fetchOf(600))
  assert.equal(stored.pinned, true)
  await cache.ensure(item('b', 400), fetchOf(400))
  // c needs 400: only b is evictable, freeing exactly enough.
  await cache.ensure(item('c', 400), fetchOf(400))
  assert.equal(await cache.isCached('a'), true)
  assert.equal(await cache.isCached('b'), false)
  assert.equal(await cache.isCached('c'), true)
  assert.equal((await cache.usage()).pinnedBytes, 600)
})

test('ensure: pinned-full cache fails BEFORE downloading or evicting', async () => {
  const cache = createCache({ backend: 'memory', capBytes: 1000 })
  await cache.ensure(item('pinned', 900), fetchOf(900))
  await cache.pin('pinned')
  await cache.ensure(item('free', 100), fetchOf(100))
  let fetched = false
  await assert.rejects(
    cache.ensure(item('big', 500), async () => { fetched = true; return new Blob([new Uint8Array(500)]) }),
    CacheCapacityError,
  )
  assert.equal(fetched, false) // known size -> refused up front
  assert.equal(await cache.isCached('free'), true) // nothing evicted for a doomed write
  assert.equal(await cache.isCached('big'), false)
})

test('ensure: item larger than cap throws and stores nothing', async () => {
  const cache = createCache({ backend: 'memory', capBytes: 1000 })
  await assert.rejects(cache.ensure(item('huge', 5000), fetchOf(5000)), CacheCapacityError)
  // Unknown/stale metadata size: actual blob size is authoritative.
  await assert.rejects(
    cache.ensure(item('sneaky', 10), fetchOf(5000)),
    CacheCapacityError,
  )
  assert.equal((await cache.usage()).bytes, 0)
  assert.deepEqual(await cache.list(), [])
})

test('unpin, remove, list, usage accounting', async () => {
  const cache = createCache({ backend: 'memory', capBytes: 1000 })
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
  assert.equal(usage.freeBytes, 800)
  assert.deepEqual((await cache.list()).map((e) => e.id), ['b'])
  assert.equal((await cache.getBlob('b')).size, 200)
  assert.equal(await cache.getBlob('missing'), null)
})
