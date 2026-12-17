import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  loadCatalog, saveCatalog, wasSignedIn, setWasSignedIn,
} from '../src/lib/catalogStore.js'

const fakeStorage = () => {
  const map = new Map()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

test('catalog survives a cold start (close/reopen regression)', () => {
  const storage = fakeStorage()
  const items = [
    { id: 'a', title: 'Ninth House', shelf: 'Books', seriesPath: [], format: 'epub' },
    { id: 'b', title: 'Hellblazer v01', shelf: 'Comics', seriesPath: [], format: 'cbz' },
  ]
  assert.equal(saveCatalog(items, storage), true)
  assert.deepEqual(loadCatalog(storage), items)
})

test('corrupt or missing catalog loads as empty, never throws', () => {
  const storage = fakeStorage()
  assert.deepEqual(loadCatalog(storage), [])
  storage.setItem('shelfsort-drive-catalog-v1', '{not json')
  assert.deepEqual(loadCatalog(storage), [])
  storage.setItem('shelfsort-drive-catalog-v1', '{"nope":true}')
  assert.deepEqual(loadCatalog(storage), [])
  assert.deepEqual(loadCatalog(null), [])
})

test('signed-in flag round-trips for silent re-authorize on startup', () => {
  const storage = fakeStorage()
  assert.equal(wasSignedIn(storage), false)
  setWasSignedIn(true, storage)
  assert.equal(wasSignedIn(storage), true)
  setWasSignedIn(false, storage)
  assert.equal(wasSignedIn(storage), false)
})
