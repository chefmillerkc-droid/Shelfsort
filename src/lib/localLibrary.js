// Persistent Local shelf: files Casey imports from the device stay in
// the library across launches (2026-12-14 — previously a local file
// opened once and vanished on close).
//
// Storage split, reusing existing systems only:
//   bytes    -> the cache (cache.js, no size cap), PINNED, so
//               "Clear unpinned" can never delete an imported book.
//               Native = Capacitor Filesystem Data dir; web = IndexedDB.
//   metadata -> localStorage JSON (small: title/author/format/size/
//               dates/coverId). Cover bytes also live in the cache as
//               a pinned pseudo-item, never as a data URL in storage.
// Item ids keep the old transient shape `local:<name>:<size>` so any
// reading position saved before this feature still resumes.

import { cleanTitle } from './catalogDrive.js'
import { cleanMetaText, isPlausibleTitle } from './audio.js'

export const LOCAL_LIBRARY_KEY = 'shelfsort-local-library-v1'
export const LOCAL_FORMATS = {
  epub: 'epub', pdf: 'pdf', cbz: 'cbz', cbr: 'cbr',
  m4b: 'm4b', m4a: 'm4a', mp3: 'mp3',
}
export const LOCAL_ACCEPT = Object.keys(LOCAL_FORMATS).map((e) => `.${e}`).join(',')

export function formatForFile(name) {
  const ext = (String(name || '').split('.').pop() || '').toLowerCase()
  return LOCAL_FORMATS[ext] || null
}

export function localItemId(name, size) {
  return `local:${name}:${size}`
}

export function localCoverId(itemId) {
  return `local-cover:${itemId}`
}

// Build the catalog item for an imported file. `meta` is best-effort
// embedded metadata ({title, author, series}); filename title is the
// fallback, matching the no-guessing rule for Drive items.
export function makeLocalItem(file, meta = {}, now = Date.now()) {
  const format = formatForFile(file.name)
  if (!format) throw new Error(`Unsupported file: ${file.name}`)
  const id = localItemId(file.name, file.size)
  const series = cleanMetaText(meta.series || '')
  // Embedded title wins only when plausible: a ripper credit with a
  // social handle / mojibake in ©nam (God's Junk Drawer, 2026-12-14)
  // falls back to the filename, minus a trailing [ASIN] tag.
  const embedded = cleanMetaText(meta.title || '')
  const filename = cleanTitle(file.name).replace(/\s*\[[A-Z0-9]{10}\]\s*$/i, '').trim()
  const author = cleanMetaText(meta.author || '')
  return {
    id,
    name: file.name,
    title: (isPlausibleTitle(embedded) ? embedded : '') || filename,
    author: isPlausibleTitle(author) ? author : '',
    size: file.size || 0,
    mimeType: file.type || '',
    path: `Local/${file.name}`,
    shelf: 'Local',
    seriesPath: series ? [series] : [],
    format,
    source: 'local',
    coverId: meta.hasCover ? localCoverId(id) : null,
    addedAt: meta.addedAt || now,
    lastModified: file.lastModified || null,
  }
}

const isValidLocalItem = (i) =>
  i && typeof i.id === 'string' && i.id.startsWith('local:') &&
  typeof i.name === 'string' && LOCAL_FORMATS[i.format] === i.format

export function loadLocalItems(storage = globalThis.localStorage) {
  try {
    const raw = JSON.parse(storage?.getItem(LOCAL_LIBRARY_KEY) || '[]')
    if (!Array.isArray(raw)) return []
    return raw.filter(isValidLocalItem).map((i) => ({
      ...i, shelf: 'Local', source: 'local',
      seriesPath: Array.isArray(i.seriesPath) ? i.seriesPath : [],
      coverId: i.coverId || null,
    }))
  } catch {
    return []
  }
}

export function saveLocalItems(items, storage = globalThis.localStorage) {
  // Throws on quota failure so the caller can roll back the import
  // instead of leaving bytes with no library entry.
  storage.setItem(LOCAL_LIBRARY_KEY, JSON.stringify(items))
}

// Insert or replace by id (same name+size = same book re-imported).
// Returns { items, replaced } — replaced keeps the original addedAt
// and reading position (same id), bytes are swapped by the caller.
export function upsertLocalItem(items, item) {
  const idx = items.findIndex((i) => i.id === item.id)
  if (idx === -1) return { items: [...items, item], replaced: false }
  const next = [...items]
  next[idx] = { ...item, addedAt: items[idx].addedAt || item.addedAt }
  return { items: next, replaced: true }
}

export function removeLocalItem(items, id) {
  return items.filter((i) => i.id !== id)
}

// Whole-file metadata parsers (epub/comic/pdf take an ArrayBuffer)
// are only run up to this size. Above it, import skips embedded
// metadata/cover and uses the filename title — a 2GB comic must not
// be copied into heap just to read its first page (2026-12-14 crash
// audit). Audio is exempt: readAudioMetadata seeks box headers and
// slices, never loading the file.
export const METADATA_WHOLE_FILE_LIMIT = 50 * 1024 * 1024
export function metadataStrategy(format, size) {
  if (format === 'm4b' || format === 'm4a' || format === 'mp3') return 'audio-slice'
  // CBZ parses via the ZIP64 range reader — tail + central
  // directory + cover slice only, so a 2GB omnibus still gets
  // ComicInfo/cover metadata at import.
  if (format === 'cbz') return 'comic-slice'
  return (size || 0) <= METADATA_WHOLE_FILE_LIMIT ? 'whole' : 'skip'
}

export function dataUrlToBlob(dataUrl) {
  // Covers are capped at 8MB upstream; refuse anything wildly larger
  // instead of atob-ing a poster scan into heap.
  if (!dataUrl || dataUrl.length > 12 * 1024 * 1024) return null
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl)
  if (!m) return null
  const [, mime = 'application/octet-stream', b64, data] = m
  if (!b64) return new Blob([decodeURIComponent(data)], { type: mime })
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

// Covers are thumbnails, not artwork: downscale to <=512px JPEG when
// the platform can, so a multi-MB first-page scan doesn't eat cache.
// Falls back to the original up to 2MB, else no cover (placeholder).
export async function shrinkCoverBlob(blob, maxBytes = 2 * 1024 * 1024) {
  if (!blob) return null
  if (blob.size > 8 * 1024 * 1024) return null // poster scan, not a cover
  let bmp = null
  try {
    if (typeof createImageBitmap !== 'undefined' && typeof document !== 'undefined') {
      // Decode already-downscaled when the platform supports it, so a
      // 4000x4000 embedded cover never becomes a ~64MB bitmap.
      try {
        bmp = await createImageBitmap(blob, { resizeWidth: 512, resizeQuality: 'medium' })
      } catch {
        bmp = await createImageBitmap(blob)
      }
      const scale = Math.min(1, 512 / Math.max(bmp.width, bmp.height))
      if (scale < 1) {
        const canvas = document.createElement('canvas')
        canvas.width = Math.round(bmp.width * scale)
        canvas.height = Math.round(bmp.height * scale)
        canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height)
        const out = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.82))
        if (out) return out
      }
    }
  } catch { /* fall through to size check */ }
  finally { bmp?.close?.() }
  return blob.size <= maxBytes ? blob : null
}

// Best-effort embedded metadata + cover. Never throws: a file with
// broken metadata still imports under its filename title.
// Returns { title, author, series, coverBlob }.
export async function extractLocalMetadata(file, format) {
  const empty = { title: '', author: '', series: '', coverBlob: null }
  const strategy = metadataStrategy(format, file.size)
  if (strategy === 'skip') return empty // filename title; bytes still import
  let meta
  try {
    if (strategy === 'audio-slice') {
      const { readAudioMetadata } = await import('./playerEngine.js')
      const m = await readAudioMetadata(file, file.name)
      meta = { title: m.title || '', author: m.author || '', series: '', coverBlob: m.coverBlob }
    } else if (strategy === 'comic-slice') {
      const { parseComic } = await import('./comic.js')
      const m = await parseComic(file, file.name)
      meta = { title: m.titleFromFilename ? '' : m.title, author: m.author || '',
        series: m.series || '', coverBlob: dataUrlToBlob(m.coverDataUrl) }
    } else {
      // Whole-file parsers, bounded by METADATA_WHOLE_FILE_LIMIT.
      // The buffer is released as soon as this block exits.
      const buf = await file.arrayBuffer()
      if (format === 'epub') {
        const { parseEpub } = await import('./epub.js')
        const m = await parseEpub(buf, file.name)
        meta = { title: m.titleFromFilename ? '' : m.title, author: m.author || '',
          series: m.series || '', coverBlob: dataUrlToBlob(m.coverDataUrl) }
      } else if (format === 'cbz' || format === 'cbr') {
        const { parseComic } = await import('./comic.js')
        const m = await parseComic(buf, file.name)
        meta = { title: m.titleFromFilename ? '' : m.title, author: m.author || '',
          series: m.series || '', coverBlob: dataUrlToBlob(m.coverDataUrl) }
      } else if (format === 'pdf') {
        const { parsePdf } = await import('./pdf.js')
        const m = await parsePdf(buf, file.name)
        meta = { title: m.titleFromFilename ? '' : m.title, author: m.author || '',
          series: '', coverBlob: dataUrlToBlob(m.coverDataUrl) }
      } else return empty
    }
  } catch { return empty /* metadata is best-effort; import proceeds */ }
  // Cover shrink is isolated: its failure costs the cover, never
  // the title/author, and never the import.
  try { meta.coverBlob = await shrinkCoverBlob(meta.coverBlob) }
  catch { meta.coverBlob = null }
  return meta
}
