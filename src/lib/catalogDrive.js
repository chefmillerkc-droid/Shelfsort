// Catalog layer: normalize raw Drive / demo items into the item model,
// build the shelf tree that mirrors Drive folders, search, match covers
// from the "Book Covers" folder, and pair EPUB <-> M4B for read-along.
//
// Item model (ARCHITECTURE.md, single source of truth):
//   { id, name, title, author, size, mimeType, path, shelf,
//     seriesPath[], format }
// format: epub|pdf|cbz|cbr|m4b|mp3|cover|other
// shelf = top folder, seriesPath = folders between shelf and file.
//
// NO metadata guessing: title is the filename cleaned of its extension
// and a leading series/track number only ("01 - " etc.). Author is only
// ever copied from the raw item, never parsed out of a filename or
// fetched from anywhere. Folder structure is the organization.

import { SHELF_FOLDERS } from './driveConfig.js'
import { normalizeTitle } from './readalong.js'

export { SHELF_FOLDERS }
export { normalizeTitle }

const KNOWN_EXTS = new Set([
  'epub', 'pdf', 'cbz', 'cbr', 'm4b', 'mp3', 'm4a', 'zip', 'txt',
  'png', 'jpg', 'jpeg', 'webp', 'gif',
])
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])

function extOf(name) {
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(name || '')
  return m ? m[1].toLowerCase() : ''
}

// "01 - White Trash Warlock" -> "White Trash Warlock"
// "04.5 - Through This House" -> "Through This House"
// "1-01 Introduction"         -> "Introduction"
// "2_Harrow the Ninth"        -> "Harrow the Ninth"
// A bare leading year or issue number with no separator is kept:
// "1997 WW7300 Changeling…" stays as-is (it is part of the name).
export function stripLeadingNumber(s) {
  return s
    .replace(/^\d+(?:\.\d+)?-\d+\s+/, '') // 1-01 Introduction
    .replace(/^\d+(?:\.\d+)?\s*[-–—]\s+/, '') // 01 - Title / 04.5 - Title
    .replace(/^\d+(?:\.\d+)?[._]\s*/, '') // 01. Title / 2_Title
    .replace(/^\d{1,2}(?:\.\d+)?\s+(?=[A-Za-z])/, '') // "2 Harrow…" (underscores already spaced); 4-digit years kept
    .trim()
}

// Placeholder-cover initial: first letter of the title with any
// leading track/series number stripped ("03 Beneath the Sugar Sky"
// -> "B", not "0"). Falls back to the first alphanumeric, then '?'.
export function placeholderInitial(title) {
  const stripped = stripLeadingNumber(String(title || '').replace(/^[^A-Za-z0-9]+/, ''))
  const m = /[A-Za-z]/.exec(stripped) || /[A-Za-z0-9]/.exec(String(title || ''))
  return m ? m[0].toUpperCase() : '?'
}

// Display title from a filename: drop a known extension, drop the
// leading number, turn filename underscores into spaces. Nothing else
// is interpreted — "White Trash Warlock - David R. Slayton" keeps its
// author suffix in the title because that is what the file is named.
export function cleanTitle(name) {
  let s = String(name || '').trim()
  const ext = extOf(s)
  if (ext && KNOWN_EXTS.has(ext)) s = s.slice(0, -(ext.length + 1))
  s = s.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim()
  s = stripLeadingNumber(s)
  return s || String(name || '').trim()
}

// Cover files are named after the book file they came from, e.g.
// "01 - Ninth House - Leigh Bardugo.epub_1.png" or "Alias 004 ….cbr_2.png"
// (_1/_2 = page the image was extracted from; _1 is the front cover).
// Their title/key is the underlying book's cleaned title.
export function cleanCoverTitle(name) {
  let s = String(name || '').trim()
  const ext = extOf(s)
  if (ext && IMAGE_EXTS.has(ext)) s = s.slice(0, -(ext.length + 1))
  s = s.replace(/_\d+$/, '') // extracted-page suffix
  const inner = extOf(s)
  if (inner && KNOWN_EXTS.has(inner)) s = s.slice(0, -(inner.length + 1))
  return cleanTitle(s)
}

export function detectFormat(name, mimeType = '', shelf = '') {
  if (shelf === 'Book Covers') return 'cover'
  const ext = extOf(name)
  const mime = String(mimeType || '').toLowerCase()
  // Extension first, MIME as fallback (some EPUBs in Drive have no
  // extension at all, e.g. "01 - Dungeon Crawler Carl").
  if (ext === 'epub' || mime === 'application/epub+zip') return 'epub'
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf'
  if (ext === 'cbz' || mime.includes('cbz') || mime.includes('comicbook+zip')) return 'cbz'
  if (ext === 'cbr' || mime.includes('cbr') || mime.includes('comicbook-rar')) return 'cbr'
  if (ext === 'm4b' || ext === 'm4a' || mime === 'audio/x-m4b') return 'm4b'
  if (ext === 'mp3' || mime === 'audio/mpeg') return 'mp3'
  if (IMAGE_EXTS.has(ext) || mime.startsWith('image/')) return 'cover'
  return 'other'
}

// Raw item: { id, name, size, mimeType, path, author? } from Drive
// indexing or public/demo-catalog.json. Path uses '/' separators and
// starts with the shelf folder.
export function normalizeItem(raw) {
  const path = String(raw?.path || raw?.name || '').replace(/^\/+/, '')
  const segments = path.split('/').filter(Boolean)
  const name = String(raw?.name || segments[segments.length - 1] || '')
  const shelf = SHELF_FOLDERS.includes(segments[0])
    ? segments[0]
    : String(raw?.shelf || segments[0] || '')
  const seriesPath = segments.length > 1 ? segments.slice(1, -1) : []
  const format = detectFormat(name, raw?.mimeType, shelf)
  return {
    id: String(raw?.id ?? path),
    name,
    title: format === 'cover' ? cleanCoverTitle(name) : cleanTitle(name),
    author: String(raw?.author || ''),
    size: Number(raw?.size) || 0,
    mimeType: String(raw?.mimeType || ''),
    path,
    shelf,
    seriesPath,
    format,
  }
}

// Accepts an array of raw items or the demo-catalog { items: [...] }.
export function normalizeItems(raw) {
  const list = Array.isArray(raw) ? raw : raw?.items || []
  return list.map(normalizeItem)
}

// Natural sort so "Book 2" comes before "Book 10" and series folders
// read in Drive order. Case/accent-insensitive.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
export function naturalCompare(a, b) {
  return collator.compare(String(a ?? ''), String(b ?? ''))
}
export function sortItems(items) {
  return [...items].sort(
    (x, y) => naturalCompare(x.name, y.name) || naturalCompare(x.path, y.path),
  )
}

// Shelf tree mirroring Drive folders exactly.
// Node: { name, path, count, items, children }
//   items    = files directly in this folder (natural-sorted)
//   children = subfolders (natural-sorted), same shape
//   count    = total files in this folder and below it
// Shelves come back in SHELF_FOLDERS order (only ones present), then
// any unexpected top folders alphabetically.
export function buildShelfTree(items) {
  const roots = new Map()
  const nodeFor = (parent, name, path) => {
    let node = parent.children.find((c) => c.name === name)
    if (!node) {
      node = { name, path, count: 0, items: [], children: [] }
      parent.children.push(node)
    }
    return node
  }
  for (const item of items) {
    const shelfName = item.shelf || '(no shelf)'
    if (!roots.has(shelfName)) {
      roots.set(shelfName, { name: shelfName, path: shelfName, count: 0, items: [], children: [] })
    }
    let node = roots.get(shelfName)
    let path = shelfName
    for (const segment of item.seriesPath || []) {
      path = `${path}/${segment}`
      node = nodeFor(node, segment, path)
    }
    node.items.push(item)
  }
  const finish = (node) => {
    node.items = sortItems(node.items)
    node.children.sort((a, b) => naturalCompare(a.name, b.name))
    node.children.forEach(finish)
    node.count = node.items.length + node.children.reduce((n, c) => n + c.count, 0)
    return node
  }
  const ordered = [
    ...SHELF_FOLDERS.filter((s) => roots.has(s)),
    ...[...roots.keys()].filter((s) => !SHELF_FOLDERS.includes(s)).sort(naturalCompare),
  ]
  return ordered.map((s) => finish(roots.get(s)))
}

// Token-AND search over title/name/path/series/shelf/author, accent-
// and case-insensitive. Covers are excluded unless asked for (they are
// artwork for other items, not search results). Empty query -> [].
// Ranked: title prefix, then title match, then path-only match;
// natural title order inside each rank.
export function searchItems(items, query, { limit = 200, includeCovers = false } = {}) {
  const tokens = normalizeTitle(query).split(' ').filter(Boolean)
  if (!tokens.length) return []
  const hits = []
  for (const item of items) {
    if (!includeCovers && item.format === 'cover') continue
    const titleKey = normalizeTitle(item.title)
    const haystack = normalizeTitle(
      [item.title, item.name, item.path, item.shelf, item.author].join(' '),
    )
    if (!tokens.every((t) => haystack.includes(t))) continue
    const phrase = tokens.join(' ')
    const rank = titleKey.startsWith(phrase) ? 0 : titleKey.includes(phrase) ? 1 : 2
    hits.push({ item, rank })
  }
  hits.sort((a, b) => a.rank - b.rank || naturalCompare(a.item.title, b.item.title))
  return hits.slice(0, limit).map((h) => h.item)
}

// --- Cover matching -------------------------------------------------
// A cover matches the item whose cleaned title normalizes to the same
// key as the cover's underlying filename. Fallback: same key with a
// trailing " - Author" segment dropped from both sides, only when that
// is unambiguous (exactly one cover). No fuzzy guessing beyond that.

function matchKey(title) {
  return normalizeTitle(title)
}
function authorStrippedKey(title) {
  const cut = String(title).lastIndexOf(' - ')
  return normalizeTitle(cut > 0 ? String(title).slice(0, cut) : title)
}

// Prefer the _1 (front) extraction when a book has several cover pages.
function coverRank(item) {
  const m = /_(\d+)\.[^.]+$/.exec(item.name)
  return m ? Number(m[1]) : 1
}

export function buildCoverIndex(items) {
  const byKey = new Map()
  const byStrippedKey = new Map()
  for (const item of items) {
    if (item.format !== 'cover') continue
    const key = matchKey(item.title)
    if (key) {
      const prev = byKey.get(key)
      if (!prev || coverRank(item) < coverRank(prev)) byKey.set(key, item)
    }
    const stripped = authorStrippedKey(item.title)
    if (stripped) {
      const list = byStrippedKey.get(stripped) || []
      list.push(item)
      byStrippedKey.set(stripped, list)
    }
  }
  return { byKey, byStrippedKey }
}

export function findCoverFor(item, coverIndex) {
  if (!item || item.format === 'cover') return null
  const exact = coverIndex.byKey.get(matchKey(item.title))
  if (exact) return exact
  const candidates = coverIndex.byStrippedKey.get(authorStrippedKey(item.title)) || []
  // Unambiguous only, and prefer a front-cover extraction among equals.
  const fronts = candidates.filter((c) => coverRank(c) === 1)
  const pool = fronts.length ? fronts : candidates
  return pool.length === 1 ? pool[0] : null
}

// Returns new items with coverId set (null when no cover matches).
export function attachCovers(items) {
  const index = buildCoverIndex(items)
  return items.map((item) => ({ ...item, coverId: findCoverFor(item, index)?.id ?? null }))
}

// --- Read-along pairing (EPUB <-> M4B) ------------------------------
// Same matching idea as readalong.js (normalized-title equality), on
// filename titles. M4B/M4A only: MP3s here are per-chapter tracks, not a
// whole audiobook, so they never pair. Exact normalized title first;
// author-stripped fallback only when unambiguous on both sides.

export function findReadAlongPairs(items) {
  const epubs = items.filter((i) => i.format === 'epub')
  const audios = items.filter((i) => i.format === 'm4b' || i.format === 'm4a')
  const audioByKey = new Map()
  const audioByStripped = new Map()
  for (const a of audios) {
    const key = matchKey(a.title)
    if (key && !audioByKey.has(key)) audioByKey.set(key, a)
    const stripped = authorStrippedKey(a.title)
    if (stripped) audioByStripped.set(stripped, [...(audioByStripped.get(stripped) || []), a])
  }
  const pairs = []
  const usedAudio = new Set()
  for (const epub of epubs) {
    let audio = audioByKey.get(matchKey(epub.title))
    if (!audio || usedAudio.has(audio.id)) {
      const candidates = (audioByStripped.get(authorStrippedKey(epub.title)) || [])
        .filter((a) => !usedAudio.has(a.id))
      audio = candidates.length === 1 ? candidates[0] : null
    }
    if (!audio) {
      // Last resort, still deterministic and unambiguous-only (the
      // containment idea from readalong.js matchScore): same title
      // tokens in any order ("Joe Abercrombie - The Devils" epub vs
      // "The Devils - Joe Abercrombie" m4b), or one author-stripped
      // title containing the other ("The Wolf Gift" vs "Wolf Gift",
      // "Red Seas Under Red Skies Gentleman Bastard 2" vs the m4b).
      // Short titles never containment-match ("Revan" stays unpaired
      // rather than guessing among Star Wars books).
      const epubKey = authorStrippedKey(epub.title)
      const epubTokens = new Set(matchKey(epub.title).split(' ').filter(Boolean))
      const candidates = audios.filter((a) => {
        if (usedAudio.has(a.id)) return false
        const audioKey = authorStrippedKey(a.title)
        const audioTokens = new Set(matchKey(a.title).split(' ').filter(Boolean))
        const sameTokens =
          epubTokens.size === audioTokens.size &&
          [...epubTokens].every((t) => audioTokens.has(t))
        const shorter = epubKey.length < audioKey.length ? epubKey : audioKey
        const containment =
          shorter.split(' ').length >= 2 &&
          (epubKey.includes(audioKey) || audioKey.includes(epubKey))
        return sameTokens || containment
      })
      audio = candidates.length === 1 ? candidates[0] : null
    }
    if (audio && !usedAudio.has(audio.id)) {
      usedAudio.add(audio.id)
      pairs.push({ epubId: epub.id, audioId: audio.id, title: epub.title })
    }
  }
  return pairs
}

// Returns new items with readAlongId set on both members of a pair
// (null otherwise).
export function attachReadAlong(items) {
  const partner = new Map()
  for (const pair of findReadAlongPairs(items)) {
    partner.set(pair.epubId, pair.audioId)
    partner.set(pair.audioId, pair.epubId)
  }
  return items.map((item) => ({ ...item, readAlongId: partner.get(item.id) ?? null }))
}

export function findReadAlongFor(item, items) {
  if (!item) return null
  const pair = findReadAlongPairs(items).find(
    (p) => p.epubId === item.id || p.audioId === item.id,
  )
  if (!pair) return null
  const partnerId = pair.epubId === item.id ? pair.audioId : pair.epubId
  return items.find((i) => i.id === partnerId) || null
}

// --- Audiobook grouping ---------------------------------------------
// One entry per book. MP3 parts/originals must not flood the library
// (Beyond Order x20, Mistborn parts, Wayward Children parts, Alan
// Watts lectures, duplicate Ninth House MP3+M4B — device screenshots
// 2026-12-14). Rules, Drive catalog only (Local shelf never passes
// through here):
//  1. Same title in same folder chain: m4b/m4a beats mp3; duplicate
//     m4bs keep the largest.
//  2. MP3s in a folder with exactly one m4b are that book's originals
//     -> hidden. MP3s under an "MP3 Originals" folder whose ancestor
//     chain holds a matching m4b -> hidden.
//  3. MP3-only part sets (part-like names / shared prefix / chapter-
//     like titles, >=2 in one folder) collapse to one representative
//     entry carrying `parts` (natural order) + summed size. The
//     player is single-file, so opening plays the first part;
//     sequential part playback is not wired yet.
//  Distinct full-title MP3s sharing a series folder (October Daye
//  books) are separate books and stay separate.

const AUDIO_FORMATS = new Set(['m4b', 'mp3'])
const dirKey = (i) => [i.shelf, ...(i.seriesPath || [])].join('/')
const isOriginalsDir = (i) => (i.seriesPath || []).some((s) => /mp3 originals/i.test(s))

function partLike(item) {
  const base = item.name.replace(/\.[^.]+$/, '')
  return (
    /^\d+$/.test(base.trim()) || // "1", "12"
    /^part\s+(one|two|three|four|five|six|seven|eight|nine|ten|\d+)$/i.test(base.trim()) ||
    /^[A-Z]{3,}\d{2,}[A-Z]?$/i.test(base.trim()) || // MISTBORN0101P
    /\b(part|pt|disc|cd|chapter|ch)\s*0*\d+\b/i.test(base) ||
    /\s0*\d{1,3}$/.test(base.trim()) // "Lost in the Moment and Found 001"
  )
}
function chapterLike(item) {
  return partLike(item) ||
    /^(introduction|prologue|epilogue|interlude|preface|credits?)$/i.test(item.title.trim())
}
function sharedPrefix(items) {
  const prefixes = items.map((i) =>
    normalizeTitle(i.name.replace(/\.[^.]+$/, '').replace(/[\s._-]*(part|pt|disc|cd)?[\s._-]*0*\d+$/i, '')))
  const counts = new Map()
  for (const p of prefixes) if (p) counts.set(p, (counts.get(p) || 0) + 1)
  return [...counts.values()].some((n) => n >= 2 && n >= items.length / 2)
}

export function groupAudiobooks(items) {
  const audio = items.filter((i) => AUDIO_FORMATS.has(i.format) && i.shelf === 'Audiobooks' && i.source !== 'local')
  if (!audio.length) return items
  const hide = new Set()
  const m4bs = audio.filter((i) => i.format === 'm4b')
  const mp3s = audio.filter((i) => i.format === 'mp3')

  // Rule 1a: duplicate m4b same title + folder -> keep largest.
  const m4bByKey = new Map()
  for (const m of m4bs) {
    const key = `${dirKey(m)}|${matchKey(m.title)}`
    const prev = m4bByKey.get(key)
    if (!prev) m4bByKey.set(key, m)
    else if ((m.size || 0) > (prev.size || 0)) { hide.add(prev.id); m4bByKey.set(key, m) }
    else hide.add(m.id)
  }
  const liveM4bs = m4bs.filter((m) => !hide.has(m.id))

  // Rule 1b/2: hide mp3 originals where an m4b covers the book.
  const m4bDirs = new Map() // dirKey -> [m4b]
  for (const m of liveM4bs) m4bDirs.set(dirKey(m), [...(m4bDirs.get(dirKey(m)) || []), m])
  for (const p of mp3s) {
    const sameDir = m4bDirs.get(dirKey(p)) || []
    if (sameDir.some((m) => matchKey(m.title) === matchKey(p.title) ||
        authorStrippedKey(m.title) === authorStrippedKey(p.title))) { hide.add(p.id); continue }
    if (sameDir.length === 1 && mp3s.filter((x) => dirKey(x) === dirKey(p)).length >= 2) {
      hide.add(p.id); continue // parts/originals of the folder's one book
    }
    if (isOriginalsDir(p)) {
      // Ancestor chain: any m4b in a parent folder, or whose title
      // matches a folder segment above MP3 Originals.
      const segments = (p.seriesPath || []).map((s) => authorStrippedKey(cleanTitle(s)))
      const covered = liveM4bs.some((m) => {
        const mDir = dirKey(m)
        const pDir = dirKey(p)
        return pDir.startsWith(`${mDir}/`) &&
          (segments.includes(authorStrippedKey(m.title)) || m4bDirs.get(mDir)?.length === 1)
      })
      if (covered) hide.add(p.id)
    }
  }

  // Rule 3: collapse mp3-only part sets per folder.
  const remainingMp3 = mp3s.filter((p) => !hide.has(p.id))
  const byDir = new Map()
  for (const p of remainingMp3) byDir.set(dirKey(p), [...(byDir.get(dirKey(p)) || []), p])
  const representatives = new Map() // repId -> grouped item
  for (const list of byDir.values()) {
    if (list.length < 2) continue
    const partish = list.filter(partLike).length
    const chapterish = list.filter(chapterLike).length
    const isPartSet = partish >= Math.ceil(list.length / 2) ||
      chapterish === list.length || sharedPrefix(list) || isOriginalsDir(list[0])
    if (!isPartSet) continue
    const parts = sortItems(list)
    const folder = list[0].seriesPath?.[list[0].seriesPath.length - 1]
    const folderTitle = folder && !/mp3 originals/i.test(folder)
      ? cleanTitle(folder)
      : cleanTitle(list[0].seriesPath?.[list[0].seriesPath.length - 2] || parts[0].title)
    const rep = {
      ...parts[0],
      title: folderTitle || parts[0].title,
      size: parts.reduce((n, p) => n + (p.size || 0), 0),
      partCount: parts.length,
      parts: parts.map((p) => ({ id: p.id, name: p.name, path: p.path, size: p.size })),
    }
    representatives.set(rep.id, rep)
    for (const p of parts.slice(1)) hide.add(p.id)
  }

  return items
    .filter((i) => !hide.has(i.id))
    .map((i) => representatives.get(i.id) || i)
}

// Convenience: normalize + group audiobooks + covers + read-along.
export function buildCatalog(rawItems) {
  return attachReadAlong(attachCovers(groupAudiobooks(normalizeItems(rawItems))))
}

// Demo mode: real Drive metadata (1394 items) bundled at
// public/demo-catalog.json. Metadata only — opening an item in demo
// mode cannot fetch bytes until Casey signs in.
export async function loadDemoCatalog(fetchFn, url) {
  const doFetch = fetchFn || globalThis.fetch
  if (!doFetch) throw new Error('loadDemoCatalog: no fetch available')
  const base = (typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL) || './'
  const res = await doFetch(url || `${base}demo-catalog.json`)
  if (!res.ok) throw new Error(`loadDemoCatalog: HTTP ${res.status} loading demo catalog`)
  return buildCatalog(await res.json())
}
