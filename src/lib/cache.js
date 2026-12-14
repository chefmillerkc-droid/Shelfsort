// Offline cache, NO size cap (Casey, 2026-12-14 — the 1.5GB cap
// rejected his 2.01GB Trial of Gambit omnibus; device storage is the
// only limit, and he deletes items when he decides).
//
// One API over three backends, chosen automatically:
//   native (Capacitor) -> Filesystem Data dir, one file per item
//   web                -> IndexedDB (blobs + meta)
//   neither available  -> in-memory (tests, locked-down browsers)
//
// Rules:
//   - No cap, no eviction, no oversize rejection — any size stores.
//   - Real device-storage-full failures surface as CacheCapacityError
//     with a plain message (see putEntryWrapped).
//   - Pins remain as a marker: "Clear unpinned downloads" skips them,
//     and local imports are pinned so that action never eats them.
// No prefetching: bytes only arrive when ensure() is called on open.

// Static Capacitor imports: dynamic import() of these packages hung
// on device (2026-12-14). Web/tests: Capacitor.isNativePlatform()
// is false, backend detection falls through as before.
import { Capacitor } from '@capacitor/core'
import { Filesystem, Directory } from '@capacitor/filesystem'

export const CACHE_CAP_BYTES = Infinity // no cap; kept for API compat

export class CacheCapacityError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CacheCapacityError'
  }
}

const fmtBytes = (n) =>
  n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)}GB` : `${Math.round(n / 1024 ** 2)}MB`

// Kept for API compat: with no cap, nothing is ever evicted and
// everything fits. projectedBytes still reports the resulting total.
export function planEviction(entries, incomingBytes, capBytes = CACHE_CAP_BYTES, incomingId = null) {
  const others = entries.filter((e) => e.id !== incomingId)
  const projected = others.reduce((n, e) => n + (e.size || 0), 0) + incomingBytes
  return { evict: [], projectedBytes: projected, fits: true }
}

// --- Backends -------------------------------------------------------
// Backend contract (all async):
//   getEntry(id) -> entry|null   entry: {id,size,pinned,lastAccess,name,format}
//   listEntries() -> entry[]
//   putEntry(entry, blob)
//   updateEntry(entry)           meta only — never rewrites bytes
//   deleteEntry(id)
//   getBlob(id) -> Blob|null
//   getUri(id) -> string|null    (native file URI / web object URL)
//   getPins() -> Set<id>         pin intents for not-yet-cached items
//   setPin(id, pinned)

class MemoryBackend {
  constructor() {
    this.entries = new Map()
    this.blobs = new Map()
    this.pins = new Set()
  }
  async getEntry(id) { return this.entries.get(id) || null }
  async listEntries() { return [...this.entries.values()] }
  async putEntry(entry, blob) { this.entries.set(entry.id, entry); this.blobs.set(entry.id, blob) }
  async updateEntry(entry) { if (this.entries.has(entry.id)) this.entries.set(entry.id, entry) }
  async deleteEntry(id) { this.entries.delete(id); this.blobs.delete(id) }
  async getBlob(id) { return this.blobs.get(id) || null }
  async getUri(id) {
    const blob = this.blobs.get(id)
    return blob && globalThis.URL?.createObjectURL ? URL.createObjectURL(blob) : null
  }
  async getPins() { return new Set(this.pins) }
  async setPin(id, pinned) { pinned ? this.pins.add(id) : this.pins.delete(id) }
}

class IdbBackend {
  // Meta and blobs in separate stores so LRU touches / pin flips never
  // rewrite (or even read) a several-hundred-MB audiobook blob.
  constructor(dbName = 'shelfsort-cache') {
    this.dbName = dbName
    this.dbPromise = null
  }
  db() {
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(this.dbName, 1)
        req.onupgradeneeded = () => {
          req.result.createObjectStore('meta', { keyPath: 'id' })
          req.result.createObjectStore('blobs', { keyPath: 'id' })
          req.result.createObjectStore('pins', { keyPath: 'id' })
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
    }
    return this.dbPromise
  }
  async tx(store, mode, run) {
    const db = await this.db()
    return new Promise((resolve, reject) => {
      const request = run(db.transaction(store, mode).objectStore(store))
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }
  async getEntry(id) {
    return (await this.tx('meta', 'readonly', (s) => s.get(id))) || null
  }
  async listEntries() {
    return this.tx('meta', 'readonly', (s) => s.getAll())
  }
  async putEntry(entry, blob) {
    await this.tx('blobs', 'readwrite', (s) => s.put({ id: entry.id, blob }))
    await this.tx('meta', 'readwrite', (s) => s.put(entry))
  }
  async updateEntry(entry) {
    await this.tx('meta', 'readwrite', (s) => s.put(entry))
  }
  async deleteEntry(id) {
    await this.tx('meta', 'readwrite', (s) => s.delete(id))
    await this.tx('blobs', 'readwrite', (s) => s.delete(id))
  }
  async getBlob(id) {
    const row = await this.tx('blobs', 'readonly', (s) => s.get(id))
    return row?.blob || null
  }
  async getUri(id) {
    const blob = await this.getBlob(id)
    return blob ? URL.createObjectURL(blob) : null // caller revokes
  }
  async getPins() {
    const rows = await this.tx('pins', 'readonly', (s) => s.getAll())
    return new Set(rows.map((r) => r.id))
  }
  async setPin(id, pinned) {
    await this.tx('pins', 'readwrite', (s) => (pinned ? s.put({ id }) : s.delete(id)))
  }
}


// --- Chunked native writes ------------------------------------------
// The Filesystem bridge moves data as base64 strings. Converting a
// whole large file at once (God's Junk Drawer M4B, 2026-12-14)
// blows the JS string limit: "Invalid string length". So native
// writes slice the Blob into 6 MiB chunks (multiple of 3, so each
// chunk's base64 has no padding and appends concatenate cleanly),
// encode one chunk at a time, writeFile the first and appendFile
// the rest. Peak memory ~ one chunk + its base64 (~14 MB) at any
// file size — a 2 GB omnibus imports the same way a 3 MB EPUB does.
export const NATIVE_CHUNK_BYTES = 6 * 1024 * 1024

// Pure chunk planner: [{start, end}] covering [0, size). Empty file
// still yields one zero-length chunk so writeFile creates the file.
export function planChunks(size, chunkBytes = NATIVE_CHUNK_BYTES) {
  if (!(chunkBytes > 0) || chunkBytes % 3 !== 0) {
    throw new Error('planChunks: chunkBytes must be a positive multiple of 3')
  }
  if (!size) return [{ start: 0, end: 0 }]
  const chunks = []
  for (let start = 0; start < size; start += chunkBytes) {
    chunks.push({ start, end: Math.min(size, start + chunkBytes) })
  }
  return chunks
}

export function bytesToBase64(bytes) {
  let binary = ''
  const STEP = 0x8000
  for (let i = 0; i < bytes.length; i += STEP) {
    binary += String.fromCharCode(...bytes.subarray(i, i + STEP))
  }
  return btoa(binary)
}

// Write a Blob to the native Filesystem in chunks. Writes to
// `<path>.part` first and renames into place only on success, so a
// failure/cancel never leaves a partial file — and never destroys a
// previous good copy being replaced. onProgress({loaded,total})
// after each chunk; opts.signal (AbortSignal) cancels between chunks.
export async function writeBlobChunked(Filesystem, { path, directory }, blob, { onProgress, signal, chunkBytes = NATIVE_CHUNK_BYTES } = {}) {
  const partPath = `${path}.part`
  try {
    const chunks = planChunks(blob.size, chunkBytes)
    for (let i = 0; i < chunks.length; i++) {
      if (signal?.aborted) throw new DOMException('Write cancelled', 'AbortError')
      const { start, end } = chunks[i]
      const buf = new Uint8Array(await blob.slice(start, end).arrayBuffer())
      const data = bytesToBase64(buf)
      if (i === 0) {
        await Filesystem.writeFile({ path: partPath, directory, data, recursive: true })
      } else {
        await Filesystem.appendFile({ path: partPath, directory, data })
      }
      onProgress?.({ loaded: end, total: blob.size })
    }
    // Rename into place; remove any previous copy first (Android
    // rename won't overwrite). The good bytes are already on disk
    // as .part, so this window can't lose the new copy.
    await Filesystem.deleteFile({ path, directory }).catch(() => {})
    await Filesystem.rename({ from: partPath, to: path, directory, toDirectory: directory })
  } catch (e) {
    await Filesystem.deleteFile({ path: partPath, directory }).catch(() => {})
    throw e
  }
}

// --- Disk-backed native reads ---------------------------------------
// Read-back twin of the chunked-write fix: Filesystem.readFile
// returns the whole file as ONE base64 string, so reopening a very
// large cached item after restart hits the same "Invalid string
// length" wall. Instead, get the file URI, run it through
// Capacitor.convertFileSrc, and fetch() it — the WebView serves it
// from disk and the resulting Blob is disk-backed, so comic/EPUB/
// audio opens slice/stream from it without a giant JS string.
// Base64 readFile remains only for small files (covers, EPUBs —
// cheaper than a fetch round-trip) and as a bounded fallback when
// the fetch path fails on a file small enough to survive it.
export const SMALL_READ_BYTES = 8 * 1024 * 1024
export const BASE64_FALLBACK_MAX_BYTES = 32 * 1024 * 1024

// Pure strategy picker. Unknown size (0/missing) is treated as
// large — fetch first, since base64 is the dangerous path.
export function chooseReadStrategy({ size = 0, hasConvertFileSrc = false, hasFetch = false } = {}) {
  const canFetch = hasConvertFileSrc && hasFetch
  if (size > 0 && size <= SMALL_READ_BYTES) return 'base64'
  if (canFetch) return 'fetch'
  // No fetch path: base64 only if the file can survive it.
  if (size > 0 && size > BASE64_FALLBACK_MAX_BYTES) return 'unavailable'
  return 'base64'
}

export async function readNativeBlob(
  { Filesystem, convertFileSrc = null, fetchFn = null },
  { path, directory, mimeType = '', size = 0 },
) {
  const doFetch = fetchFn || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null)
  const strategy = chooseReadStrategy({
    size, hasConvertFileSrc: typeof convertFileSrc === 'function', hasFetch: Boolean(doFetch),
  })
  const readBase64 = async () => {
    const { data } = await Filesystem.readFile({ path, directory })
    return base64ToBlob(data, mimeType || '')
  }
  if (strategy === 'base64') return readBase64()
  if (strategy === 'unavailable') {
    throw new Error(
      `Cannot read ${fmtBytes(size)} cached file: disk-backed read unavailable ` +
      'and whole-file base64 would exceed the string limit.',
    )
  }
  try {
    const { uri } = await Filesystem.getUri({ path, directory })
    const res = await doFetch(convertFileSrc(uri))
    if (!res?.ok) throw new Error(`HTTP ${res?.status ?? '?'}`)
    const blob = await res.blob()
    if (size > 0 && blob.size !== size) {
      throw new Error(`size mismatch (got ${blob.size}, expected ${size})`)
    }
    // Preserve stored mime: Capacitor's file server often answers
    // application/octet-stream, and callers (audio player) key off
    // blob.type. Blob([blob]) references the disk-backed bytes —
    // no copy.
    return mimeType && blob.type !== mimeType
      ? new Blob([blob], { type: mimeType })
      : blob
  } catch (e) {
    // Bounded fallback only: retrying a huge file as base64 would
    // just trade this error for "Invalid string length".
    if (size > 0 && size <= BASE64_FALLBACK_MAX_BYTES) return readBase64()
    throw new Error(`Disk-backed read failed for cached file (${e?.message || e})`)
  }
}

// Capacitor Filesystem backend. Files live in Directory.Data under
// shelfsort-cache/; a small index.json holds meta + pin intents.
// Writes go through writeBlobChunked (6 MiB slices) and reads
// through readNativeBlob (fetch from disk) — never a whole-file
// base64 string either direction. getUri() gives ExoPlayer a real
// file URI to stream from disk afterwards.
export class NativeBackend {
  constructor(filesystem, directory, { convertFileSrc = null, fetchFn = null } = {}) {
    this.Filesystem = filesystem
    this.Directory = directory
    this.convertFileSrc = convertFileSrc
    this.fetchFn = fetchFn
    this.dir = 'shelfsort-cache'
    this.index = null // { entries: {id: entry}, pins: [id] }
  }
  async loadIndex() {
    if (this.index) return this.index
    try {
      const { data } = await this.Filesystem.readFile({
        path: `${this.dir}/index.json`, directory: this.Directory.Data, encoding: 'utf8',
      })
      this.index = JSON.parse(data)
    } catch {
      this.index = { entries: {}, pins: [] }
    }
    this.index.entries ||= {}
    this.index.pins ||= []
    return this.index
  }
  async saveIndex() {
    await this.Filesystem.mkdir({ path: this.dir, directory: this.Directory.Data, recursive: true }).catch(() => {})
    await this.Filesystem.writeFile({
      path: `${this.dir}/index.json`, directory: this.Directory.Data,
      data: JSON.stringify(this.index), encoding: 'utf8',
    })
  }
  fileNameFor(entry) {
    const safeId = String(entry.id).replace(/[^A-Za-z0-9._-]/g, '_')
    const ext = /\.[A-Za-z0-9]{2,5}$/.exec(entry.name || '')?.[0] || ''
    return `${safeId}${ext}`
  }
  async getEntry(id) {
    const index = await this.loadIndex()
    return index.entries[id] || null
  }
  async listEntries() {
    const index = await this.loadIndex()
    return Object.values(index.entries)
  }
  async putEntry(entry, blob, onProgress) {
    const index = await this.loadIndex()
    const fileName = this.fileNameFor(entry)
    await this.Filesystem.mkdir({ path: this.dir, directory: this.Directory.Data, recursive: true }).catch(() => {})
    await writeBlobChunked(this.Filesystem,
      { path: `${this.dir}/${fileName}`, directory: this.Directory.Data },
      blob, { onProgress })
    index.entries[entry.id] = { ...entry, fileName }
    await this.saveIndex()
  }
  async updateEntry(entry) {
    const index = await this.loadIndex()
    if (index.entries[entry.id]) {
      index.entries[entry.id] = { ...index.entries[entry.id], ...entry }
      await this.saveIndex()
    }
  }
  async deleteEntry(id) {
    const index = await this.loadIndex()
    const entry = index.entries[id]
    if (entry?.fileName) {
      await this.Filesystem.deleteFile({
        path: `${this.dir}/${entry.fileName}`, directory: this.Directory.Data,
      }).catch(() => {})
    }
    delete index.entries[id]
    await this.saveIndex()
  }
  async getBlob(id) {
    const entry = await this.getEntry(id)
    if (!entry?.fileName) return null
    return readNativeBlob(
      { Filesystem: this.Filesystem, convertFileSrc: this.convertFileSrc, fetchFn: this.fetchFn },
      {
        path: `${this.dir}/${entry.fileName}`, directory: this.Directory.Data,
        mimeType: entry.mimeType || '', size: entry.size || 0,
      },
    )
  }
  async getUri(id) {
    const entry = await this.getEntry(id)
    if (!entry?.fileName) return null
    const { uri } = await this.Filesystem.getUri({
      path: `${this.dir}/${entry.fileName}`, directory: this.Directory.Data,
    })
    return uri
  }
  async getPins() {
    const index = await this.loadIndex()
    return new Set(index.pins)
  }
  async setPin(id, pinned) {
    const index = await this.loadIndex()
    index.pins = pinned
      ? [...new Set([...index.pins, id])]
      : index.pins.filter((p) => p !== id)
    await this.saveIndex()
  }
}

function base64ToBlob(base64, type) {
  const binary = atob(base64)
  const buf = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i)
  return new Blob([buf], { type })
}

async function detectBackend() {
  // Native first; any failure falls through to web.
  try {
    if (Capacitor?.isNativePlatform?.()) {
      return new NativeBackend(Filesystem, Directory, {
        convertFileSrc: Capacitor.convertFileSrc?.bind(Capacitor) || null,
      })
    }
  } catch { /* not native / plugin absent */ }
  if (typeof indexedDB !== 'undefined') return new IdbBackend()
  return new MemoryBackend()
}

// Wrap backend writes so a full device reads as a plain storage
// error, not a raw plugin/IndexedDB exception.
async function putEntryWrapped(backend, entry, blob, onProgress) {
  try {
    await backend.putEntry(entry, blob, onProgress)
  } catch (e) {
    const msg = String(e?.message || e)
    if (/quota|no space|not enough|storage.*full|ENOSPC/i.test(msg) || e?.name === 'QuotaExceededError') {
      throw new CacheCapacityError(
        `Not enough free space on this device to store ${entry.name || 'this item'} (${fmtBytes(blob.size)}). Delete something and try again.`,
      )
    }
    throw e
  }
}

// --- Cache ----------------------------------------------------------

export function createCache({ backend = null } = {}) { // capBytes arg ignored: no cap
  let backendPromise = null
  const inFlight = new Map()
  const getBackend = () => {
    if (!backendPromise) {
      backendPromise = Promise.resolve(
        backend === 'memory' ? new MemoryBackend()
        : backend === 'indexeddb' ? new IdbBackend()
        : backend || detectBackend(),
      )
    }
    return backendPromise
  }
  const now = () => Date.now()

  async function touch(id) {
    const b = await getBackend()
    const entry = await b.getEntry(id)
    if (!entry) return null
    entry.lastAccess = now()
    await b.updateEntry(entry) // meta only, bytes untouched
    return entry
  }

  // ensure(item, fetchFn, onProgress)
  // item: catalog item (id, size, name, format, mimeType).
  // fetchFn(item, onProgress) -> Promise<Blob> (e.g. drive download).
  // Resolves { id, size, pinned, fromCache, blob, uri } — blob/uri may
  // be null on native when only a file URI is wanted; use getBlob /
  // getUri to fetch whichever form the reader/player needs.
  async function ensure(item, fetchFn, onProgress) {
    if (!item?.id) throw new Error('cache.ensure: item.id is required')
    if (inFlight.has(item.id)) return inFlight.get(item.id)
    const job = (async () => {
      const b = await getBackend()
      const existing = await b.getEntry(item.id)
      if (existing) {
        const entry = await touch(item.id)
        return { ...entry, fromCache: true, blob: await b.getBlob(item.id), uri: await b.getUri(item.id) }
      }
      if (typeof fetchFn !== 'function') {
        throw new Error('cache.ensure: fetchFn is required for an uncached item')
      }
      const fetched = await fetchFn(item, onProgress)
      const blob = fetched instanceof Blob ? fetched : fetched?.blob || new Blob([fetched])
      const pins = await b.getPins()
      const entry = {
        id: item.id,
        name: item.name || '',
        format: item.format || '',
        mimeType: item.mimeType || blob.type || '',
        size: blob.size,
        pinned: pins.has(item.id),
        lastAccess: now(),
      }
      await putEntryWrapped(b, entry, blob,
        onProgress && (({ loaded, total }) => onProgress({ loaded, total, phase: 'saving' })))
      return { ...entry, fromCache: false, blob, uri: await b.getUri(item.id) }
    })()
    inFlight.set(item.id, job)
    try {
      return await job
    } finally {
      inFlight.delete(item.id)
    }
  }

  // store(item, blob, { pinned }) — write bytes we already have
  // (local-file import) instead of fetching. No size limit;
  // re-storing an id replaces its bytes.
  async function store(item, blob, { pinned = false, onProgress } = {}) {
    if (!item?.id) throw new Error('cache.store: item.id is required')
    if (!(blob instanceof Blob)) throw new Error('cache.store: blob is required')
    const b = await getBackend()
    if (pinned) await b.setPin(item.id, true)
    const entry = {
      id: item.id,
      name: item.name || '',
      format: item.format || '',
      mimeType: item.mimeType || blob.type || '',
      size: blob.size,
      pinned: pinned || (await b.getPins()).has(item.id),
      lastAccess: now(),
    }
    await putEntryWrapped(b, entry, blob, onProgress)
    return { ...entry, fromCache: false, blob, uri: await b.getUri(item.id) }
  }

  async function pin(idOrItem) {
    const id = typeof idOrItem === 'string' ? idOrItem : idOrItem?.id
    const b = await getBackend()
    await b.setPin(id, true) // intent survives even before download
    const entry = await b.getEntry(id)
    if (entry && !entry.pinned) {
      entry.pinned = true
      await b.updateEntry(entry)
    }
    return entry
  }

  async function unpin(idOrItem) {
    const id = typeof idOrItem === 'string' ? idOrItem : idOrItem?.id
    const b = await getBackend()
    await b.setPin(id, false)
    const entry = await b.getEntry(id)
    if (entry && entry.pinned) {
      entry.pinned = false
      await b.updateEntry(entry)
    }
    return entry
  }

  async function usage() {
    const b = await getBackend()
    const entries = await b.listEntries()
    const bytes = entries.reduce((n, e) => n + (e.size || 0), 0)
    return {
      bytes,
      capBytes: Infinity,
      freeBytes: Infinity,
      count: entries.length,
      pinnedBytes: entries.filter((e) => e.pinned).reduce((n, e) => n + (e.size || 0), 0),
    }
  }

  return {
    capBytes: Infinity,
    ensure,
    store,
    pin,
    unpin,
    usage,
    async isCached(id) {
      const b = await getBackend()
      return Boolean(await b.getEntry(id))
    },
    async list() {
      const b = await getBackend()
      const entries = await b.listEntries()
      return entries.sort((a, b2) => (b2.lastAccess || 0) - (a.lastAccess || 0))
    },
    async getBlob(id) {
      const b = await getBackend()
      const blob = await b.getBlob(id)
      if (blob) await touch(id)
      return blob
    },
    async getUri(id) {
      const b = await getBackend()
      const uri = await b.getUri(id)
      if (uri) await touch(id)
      return uri
    },
    async remove(id) {
      const b = await getBackend()
      await b.deleteEntry(id)
      await b.setPin(id, false)
    },
    async clear() {
      const b = await getBackend()
      for (const entry of await b.listEntries()) await b.deleteEntry(entry.id)
    },
    // Delete every unpinned entry (Drive downloads + covers). Pinned
    // items — local imports above all — are untouched.
    async clearUnpinned() {
      const b = await getBackend()
      let count = 0
      let bytes = 0
      for (const entry of await b.listEntries()) {
        if (entry.pinned) continue
        await b.deleteEntry(entry.id)
        count++
        bytes += entry.size || 0
      }
      return { count, bytes }
    },
  }
}

// Default singleton used by the app; tests build their own via
// createCache({ backend: 'memory' }).
export const cache = createCache()
export const ensure = (...args) => cache.ensure(...args)
export const storeCached = (...args) => cache.store(...args)
export const pin = (...args) => cache.pin(...args)
export const unpin = (...args) => cache.unpin(...args)
export const usage = (...args) => cache.usage(...args)
export const listCached = (...args) => cache.list(...args)
export const isCached = (...args) => cache.isCached(...args)
export const removeCached = (...args) => cache.remove(...args)
export const getCachedBlob = (...args) => cache.getBlob(...args)
export const getCachedUri = (...args) => cache.getUri(...args)
export const clearUnpinned = (...args) => cache.clearUnpinned(...args)
