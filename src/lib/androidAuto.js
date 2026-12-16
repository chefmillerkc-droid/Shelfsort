// Android Auto (audiobooks only, Casey 2026-12-14/16).
//
// Architecture: the car talks to a native MediaLibraryService
// (ShelfSortAutoService.kt), which must work when the WebView is not
// running at all — Android Auto can start the service cold. So the
// JS side PUBLISHES a small catalog snapshot to native whenever the
// library/cache/positions change, and native persists it and serves
// the browse tree + playback from the already-downloaded cache files
// (filesDir/shelfsort-cache/, same store cache.js writes).
//
// Scope, deliberately: only DOWNLOADED audiobooks appear in the car.
// A book that is not on the device cannot be fetched from the car
// (Drive auth + download live in JS), and showing it as tappable
// would be a dead end at 65 mph. Download in ShelfSort first, then
// it is in the car. No TTS, no reading, no EPUB/comics.
//
// Positions: snapshot carries the JS resume position per book.
// While the car plays, native writes its own position updates to a
// side file; mergeCarPositions() folds newer car positions back into
// the app positions on launch so phone and car stay in sync.

import { Capacitor, registerPlugin } from '@capacitor/core'

export const CAR_AUDIO_FORMATS = new Set(['m4b', 'm4a', 'mp3'])

// Pure: build the snapshot native persists. items = catalog items,
// positions = {id: {positionSec, durationSec, updatedAt}},
// cachedIds = Set/array of ids with bytes on device.
export function buildCarCatalog(items, positions = {}, cachedIds = []) {
  const cached = cachedIds instanceof Set ? cachedIds : new Set(cachedIds)
  const books = []
  for (const item of items || []) {
    if (!item || !CAR_AUDIO_FORMATS.has(item.format)) continue
    if (!cached.has(item.id)) continue // car = downloaded only
    const pos = positions[item.id] || {}
    books.push({
      id: String(item.id),
      title: item.title || item.name || 'Audiobook',
      author: item.author || '',
      shelf: item.shelf || 'Audiobooks',
      seriesPath: Array.isArray(item.seriesPath) ? item.seriesPath.map(String) : [],
      format: item.format,
      positionSec: Number.isFinite(pos.positionSec) ? pos.positionSec
        : Number.isFinite(pos.position) ? pos.position : 0,
      durationSec: Number.isFinite(pos.durationSec) ? pos.durationSec : 0,
      updatedAt: Number.isFinite(pos.updatedAt) ? pos.updatedAt : 0,
    })
  }
  books.sort((a, b) =>
    a.seriesPath.join('/').localeCompare(b.seriesPath.join('/'), undefined, { numeric: true }) ||
    a.title.localeCompare(b.title, undefined, { numeric: true }))
  return { version: 1, publishedAt: Date.now(), books }
}

// Pure: fold native car position updates ({id:{positionSec,
// durationSec,updatedAt}}) into app positions. Newer updatedAt wins;
// car updates without a timestamp never clobber. Returns a new
// object, or the original reference when nothing changed.
export function mergeCarPositions(positions = {}, carPositions = {}) {
  let next = null
  for (const [id, car] of Object.entries(carPositions || {})) {
    if (!car || !Number.isFinite(car.positionSec)) continue
    const local = positions[id] || {}
    const carAt = Number.isFinite(car.updatedAt) ? car.updatedAt : 0
    const localAt = Number.isFinite(local.updatedAt) ? local.updatedAt : 0
    if (carAt <= localAt) continue
    if (!next) next = { ...positions }
    const durationSec = Number.isFinite(car.durationSec) && car.durationSec > 0
      ? car.durationSec : (local.durationSec || 0)
    next[id] = {
      ...local,
      positionSec: car.positionSec,
      durationSec,
      percent: durationSec ? car.positionSec / durationSec * 100 : (local.percent || 0),
      updatedAt: carAt,
    }
  }
  return next || positions
}

// Synchronous obtain, NEVER await the proxy itself: registerPlugin
// returns a thenable Proxy and awaiting it dispatches a native
// method named "then" that never settles (2026-12-14 root cause).
let pluginRef = null
function autoPlugin() {
  if (!Capacitor.isNativePlatform()) return null
  if (!pluginRef) pluginRef = registerPlugin('ShelfSortAuto')
  return pluginRef
}

let lastPublishedJson = ''
export async function publishCarCatalog(items, positions, cachedIds) {
  const plugin = autoPlugin()
  if (!plugin) return false
  const snapshot = buildCarCatalog(items, positions, cachedIds)
  // publishedAt changes every call; compare on books only so position
  // saves during playback do not churn native writes.
  const booksJson = JSON.stringify(snapshot.books)
  if (booksJson === lastPublishedJson) return false
  lastPublishedJson = booksJson
  await plugin.publishCatalog({ catalogJson: JSON.stringify(snapshot) })
  return true
}

export async function fetchCarPositions() {
  const plugin = autoPlugin()
  if (!plugin) return {}
  try {
    const res = await plugin.getCarPositions()
    return res?.positionsJson ? JSON.parse(res.positionsJson) : {}
  } catch { return {} }
}

// Opening a book in the app must not double-play against the car
// service's separate ExoPlayer. Fire-and-forget.
export function stopCarPlayback() {
  const plugin = autoPlugin()
  if (plugin) plugin.stopCarPlayback().catch(() => {})
}
