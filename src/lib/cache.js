// Offline cache with a HARD 1.5GB cap (Casey, 2026-12-13 — the old app
// bloated to ~4GB; that must not happen again).
//
// One API over three backends, chosen automatically:
//   native (Capacitor) -> Filesystem Data dir, one file per item
//   web                -> IndexedDB (blobs + meta)
//   neither available  -> in-memory (tests, locked-down browsers)
//
// Rules, enforced here and nowhere else:
//   - Stored bytes NEVER exceed CACHE_CAP_BYTES.
//   - Eviction happens BEFORE the new file is written, oldest-accessed
//     unpinned first (LRU). Pinned items are never evicted.
//   - An item larger than the whole cap is refused with a clear error;
//     it is never stored partially and never evicts everything trying.
//   - If pinned items alone leave no room, ensure() fails BEFORE
//     evicting or downloading anything it would then throw away.
// No prefetching: bytes only arrive when ensure() is called on open.

export const CACHE_CAP_BYTES = Math.floor(1.5 * 1024 * 1024 * 1024) // 1.5 GiB

export class CacheCapacityError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CacheCapacityError'
  }
}

const fmtBytes = (n) =>
  n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)}GB` : `${Math.round(n / 1024 ** 2)}MB`

// Pure eviction planner (unit-tested without IndexedDB).
// entries: [{ id, size, pinned, lastAccess }]
// Returns { evict: [ids in eviction order], projectedBytes, fits }.
// fits=false means even evicting every unpinned item cannot make room
// (pinned items hold the space) — callers must then evict NOTHING.
// Throws CacheCapacityError when the incoming item alone exceeds cap.
export function planEviction(entries, incomingBytes, capBytes = CACHE_CAP_BYTES, incomingId = null) {
  if (incomingBytes > capBytes) {
    throw new CacheCapacityError(
      `Item is ${fmtBytes(incomingBytes)}, larger than the whole ${fmtBytes(capBytes)} cache cap — it cannot be cached.`,
    )
  }
  // Re-caching an id replaces its old copy; don't count it twice and
  // never "evict" the item being written.
  const others = entries.filter((e) => e.id !== incomingId)
  let projected = others.reduce((n, e) => n + (e.size || 0), 0) + incomingBytes
  const evict = []
  if (projected > capBytes) {
    const candidates = others
      .filter((e) => !e.pinned)
      .sort((a, b) => (a.lastAccess || 0) - (b.lastAccess || 0))
    for (const candidate of candidates) {
      if (projected <= capBytes) break
      evict.push(candidate.id)
      projected -= candidate.size || 0
    }
  }
  return { evict, projectedBytes: projected, fits: projected <= capBytes }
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

// Capacitor Filesystem backend. Files live in Directory.Data under
// shelfsort-cache/; a small index.json holds meta + pin intents.
// NOTE: the Filesystem plugin moves data as base64, so writing a very
// large audiobook passes through memory as base64 — acceptable for a
// personal app, and getUri() gives ExoPlayer a real file URI to stream
// from disk afterwards. A download-to-file plugin would remove the
// base64 step but is not installed; do not fake it.
class NativeBackend {
  constructor(filesystem, directory) {
    this.Filesystem = filesystem
    this.Directory = directory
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
  async putEntry(entry, blob) {
    const index = await this.loadIndex()
    const fileName = this.fileNameFor(entry)
    await this.Filesystem.mkdir({ path: this.dir, directory: this.Directory.Data, recursive: true }).catch(() => {})
    await this.Filesystem.writeFile({
      path: `${this.dir}/${fileName}`, directory: this.Directory.Data,
      data: await blobToBase64(blob),
    })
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
    const { data } = await this.Filesystem.readFile({
      path: `${this.dir}/${entry.fileName}`, directory: this.Directory.Data,
    })
    return base64ToBlob(data, entry.mimeType || '')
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

async function blobToBase64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < buf.length; i += CHUNK) {
    binary += String.fromCharCode(...buf.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}
function base64ToBlob(base64, type) {
  const binary = atob(base64)
  const buf = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i)
  return new Blob([buf], { type })
}

async function detectBackend() {
  // Native first. Dynamic imports keep Capacitor out of Node tests and
  // the web bundle's critical path; any failure falls through to web.
  try {
    const { Capacitor } = await import('@capacitor/core')
    if (Capacitor?.isNativePlatform?.()) {
      const { Filesystem, Directory } = await import('@capacitor/filesystem')
      return new NativeBackend(Filesystem, Directory)
    }
  } catch { /* not native / plugin absent */ }
  if (typeof indexedDB !== 'undefined') return new IdbBackend()
  return new MemoryBackend()
}

// --- Cache ----------------------------------------------------------

export function createCache({ capBytes = CACHE_CAP_BYTES, backend = null } = {}) {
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
      // Refuse oversize / no-room BEFORE downloading a byte.
      if (item.size) {
        const plan = planEviction(await b.listEntries(), item.size, capBytes, item.id)
        if (!plan.fits) {
          throw new CacheCapacityError(
            `No room in the ${fmtBytes(capBytes)} cache: pinned items hold too much space. Unpin something first.`,
          )
        }
      }
      if (typeof fetchFn !== 'function') {
        throw new Error('cache.ensure: fetchFn is required for an uncached item')
      }
      const fetched = await fetchFn(item, onProgress)
      const blob = fetched instanceof Blob ? fetched : fetched?.blob || new Blob([fetched])
      // Actual size is authoritative (Drive metadata can be stale).
      const plan = planEviction(await b.listEntries(), blob.size, capBytes, item.id)
      if (!plan.fits) {
        throw new CacheCapacityError(
          `No room in the ${fmtBytes(capBytes)} cache: pinned items hold too much space. Unpin something first.`,
        )
      }
      for (const evictId of plan.evict) await b.deleteEntry(evictId) // evict BEFORE write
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
      await b.putEntry(entry, blob)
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
  // (local-file import) instead of fetching. Same cap/eviction rules
  // as ensure(); re-storing an id replaces its bytes. Pinned stores
  // also record the pin intent so the entry can never be evicted.
  async function store(item, blob, { pinned = false } = {}) {
    if (!item?.id) throw new Error('cache.store: item.id is required')
    if (!(blob instanceof Blob)) throw new Error('cache.store: blob is required')
    const b = await getBackend()
    const plan = planEviction(await b.listEntries(), blob.size, capBytes, item.id)
    if (!plan.fits) {
      throw new CacheCapacityError(
        `No room in the ${fmtBytes(capBytes)} cache: pinned items hold too much space. Unpin or remove something first.`,
      )
    }
    for (const evictId of plan.evict) await b.deleteEntry(evictId)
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
    await b.putEntry(entry, blob)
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
      capBytes,
      freeBytes: Math.max(0, capBytes - bytes),
      count: entries.length,
      pinnedBytes: entries.filter((e) => e.pinned).reduce((n, e) => n + (e.size || 0), 0),
    }
  }

  return {
    capBytes,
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
  }
}

// Default singleton used by the app; tests build their own via
// createCache({ backend: 'memory', capBytes: <small> }).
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
