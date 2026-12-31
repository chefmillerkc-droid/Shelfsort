// ShelfSort 0.8 — Drive-native, simple + functional (Casey, 2026-12-13).
// Shelves mirror Drive folders. No metadata guessing/sync, no scanning.
// Play Books dark aesthetic per DESIGN_SPEC_2026-12-13.md.
import { useEffect, useMemo, useRef, useState } from 'react'
import Reader from './components/Reader.jsx'
import ComicReader from './components/ComicReader.jsx'
import PdfReader from './components/PdfReader.jsx'
import Player from './components/Player.jsx'
import ReadAlongBar from './components/ReadAlongBar.jsx'
import { buildCatalog, buildShelfTree, searchItems, findReadAlongFor, sortItems } from './lib/catalogDrive.js'
import { createCoverQueue, extractCoverBlob, extractedCoverId, EXTRACTABLE_FORMATS } from './lib/covers.js'
import * as drive from './lib/drive.js'
import { loadCatalog, saveCatalog, wasSignedIn, setWasSignedIn } from './lib/catalogStore.js'
import * as cache from './lib/cache.js'
import {
  LOCAL_ACCEPT, formatForFile, localCoverId, makeLocalItem,
  loadLocalItems, saveLocalItems, upsertLocalItem, removeLocalItem,
  extractLocalMetadata, shrinkCoverBlob,
} from './lib/localLibrary.js'
import {
  runNetworkProbes, loadCapacitorHttp, formatProbeReport,
} from './lib/networkDiag.js'
import { THEMES, loadThemeId, saveThemeId, applyTheme } from './lib/theme.js'
import {
  publishCarCatalog, fetchCarPositions, mergeCarPositions, stopCarPlayback,
} from './lib/androidAuto.js'

const BUILD_STAMP = typeof __BUILD_STAMP__ !== 'undefined' ? __BUILD_STAMP__ : 'dev'
const POS_KEY = 'shelfsort-positions-v1'
const loadPositions = () => { try { return JSON.parse(localStorage.getItem(POS_KEY) || '{}') } catch { return {} } }
const fmtSize = (n) => !n ? '0 B' : n > 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n > 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`
const hue = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) % 360; return h }

function Icon({ d, size = 24 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>
}
const I = {
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-4.3-4.3',
  home: 'M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10',
  library: 'M4 4h4v16H4zM10 4h4v16h-4zM16 5l4-1 3 15-4 1z',
  shelf: 'M4 5h16M4 12h16M4 19h16M7 5v7M12 12v7M17 5v7',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 0 0-2-1.2L14.2 3h-4l-.4 2.7a7 7 0 0 0-2 1.2l-2.3-1-2 3.4 2 1.5A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-1a7 7 0 0 0 2 1.2l.4 2.7h4l.4-2.7a7 7 0 0 0 2-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z',
  download: 'M12 3v12m0 0l-5-5m5 5l5-5M4 21h16',
  arrow: 'M5 12h14m-6-6l6 6-6 6',
  back: 'M19 12H5m6-6l-6 6 6 6',
  book: 'M4 19V5a2 2 0 0 1 2-2h14v16H6a2 2 0 0 0-2 2zm0 0a2 2 0 0 0 2 2h14',
  play: 'M7 4l13 8-13 8z',
  refresh: 'M20 12a8 8 0 1 1-2.3-5.6M20 4v4h-4',
  person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c0-4 4-6 8-6s8 2 8 6',
  comics: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 9h18M9 21V9',
  audio: 'M4 10v4h4l5 5V5L8 10H4zM16 9a4 4 0 0 1 0 6',
  layers: 'M12 3l9 5-9 5-9-5 9-5zM3 13l9 5 9-5',
}
const SHELF_ICONS = { Books: 'book', Comics: 'comics', Audiobooks: 'audio', TTRPGs: 'layers' }
const greeting = () => {
  const h = new Date().getHours()
  return h < 5 ? 'Good night' : h < 12 ? 'Good morning'
    : h < 17 ? 'Good afternoon' : h < 21 ? 'Good evening' : 'Good night'
}

// Cover resolution, lazy + progressive: only when a card scrolls
// into view, max 3 at once, object URLs cached for the session.
// Priority: Book Covers folder match / local cover (coverId) first;
// otherwise extract from the file itself via Drive range requests
// (EPUB/CBZ zip index, M4B covr, MP3 APIC — see covers.js; CBR/PDF
// stay placeholder until open). Extracted thumbnails cache under
// extractedCoverId(item) in the same store as books.
const coverUrlCache = new Map() // cover key -> object URL
async function fetchCoverBlob({ coverItem, item }) {
  if (coverItem?.id) {
    const entry = await cache.ensure(coverItem,
      String(coverItem.id).startsWith('local-cover:')
        ? async () => { throw new Error('local cover not in cache') }
        : drive.driveFetchFn)
    return entry?.blob || (entry instanceof Blob ? entry : null)
  }
  if (!item || !EXTRACTABLE_FORMATS.has(item.format)) return null
  const thumbId = extractedCoverId(item)
  const cached = await cache.getCachedBlob(thumbId).catch(() => null)
  if (cached?.size) return cached
  const raw = await extractCoverBlob(item, { rangeFetch: drive.driveRangeFetch })
  if (!raw) return null
  const thumb = await shrinkCoverBlob(raw).catch(() => null) || raw
  await cache.storeCached({ id: thumbId, name: `${item.title} cover`, format: 'cover' }, thumb)
    .catch(() => {}) // thumbnail cache is best-effort
  return thumb
}
const coverQueue = createCoverQueue({
  concurrency: 6,
  load: async (key, payload) => {
    // Retry transient failures (network blip, Drive throttle) with
    // backoff so a cover doesn't stay placeholder for the session.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const blob = await fetchCoverBlob(payload).catch(() => null)
      if (blob) {
        const url = URL.createObjectURL(blob)
        coverUrlCache.set(key, url)
        return url
      }
      if (attempt < 2) await new Promise((r) => setTimeout(r, 800 * (attempt + 1)))
    }
    return null
  },
})
function loadCoverUrl(coverItem, item = null) {
  const key = coverItem?.id || (item ? extractedCoverId(item) : null)
  if (!key) return Promise.resolve(null)
  if (coverUrlCache.has(key)) return Promise.resolve(coverUrlCache.get(key))
  return coverQueue.request(key, { coverItem, item })
}

function Cover({ item, square, cached, pinned, coverItem, canFetchCover }) {
  const h = hue(item.seriesPath?.join('/') || item.title)
  const ref = useRef(null)
  const coverKey = coverItem?.id || extractedCoverId(item)
  const [url, setUrl] = useState(() =>
    item.coverUrl || coverUrlCache.get(coverKey) || '')
  useEffect(() => {
    if (url || !canFetchCover) return undefined
    if (!coverItem && !EXTRACTABLE_FORMATS.has(item.format)) return undefined
    let cancelled = false
    let loading = false
    const load = () => {
      if (loading) return
      loading = true
      loadCoverUrl(coverItem, item).then((u) => {
        loading = false
        if (!cancelled && u) setUrl(u)
      })
    }
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') { load(); return undefined }
    // Stay subscribed: if the load failed, scrolling the card back
    // into view tries again instead of leaving a placeholder.
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) load()
    }, { rootMargin: '1200px' })
    io.observe(el)
    return () => { cancelled = true; io.disconnect() }
  }, [url, canFetchCover, coverItem, item])
  return (
    <div className={`cover${square ? ' square' : ''}`} ref={ref}>
      {url
        ? <img src={url} alt="" loading="lazy" onError={() => {
            coverUrlCache.delete(coverKey)
            setUrl('')
          }} />
        : <div className="ph" style={{ background: `linear-gradient(160deg,hsl(${h} 38% 30%),hsl(${(h + 40) % 360} 42% 16%))` }}>
            <div className="pt">{item.title}</div>
            {item.author ? <div className="pa">{item.author}</div> : null}
          </div>}
      {pinned ? <span className="pinbadge">PINNED</span> : null}
      {!cached ? <span className="dlbadge"><Icon d={I.download} size={15} /></span> : null}
    </div>
  )
}

export default function App() {
  const [catalogItems, setCatalogItems] = useState(() => loadCatalog())
  const [localItems, setLocalItems] = useState(() => loadLocalItems())
  const [notice, setNotice] = useState('')
  const items = useMemo(() => {
    const localIds = new Set(localItems.map((i) => i.id))
    return [...localItems, ...catalogItems.filter((i) => !localIds.has(i.id))]
  }, [localItems, catalogItems])
  const [mode, setMode] = useState('signedout') // signedout|drive
  const [err, setErr] = useState('')
  const [nav, setNav] = useState('home') // home|library|shelves|settings
  const [themeId, setThemeId] = useState(() => loadThemeId())
  useEffect(() => { applyTheme(themeId); saveThemeId(themeId) }, [themeId])
  const [tab, setTab] = useState('Books')
  const [query, setQuery] = useState('')
  const [folder, setFolder] = useState(null) // {shelf, seriesPath[]}
  const [detail, setDetail] = useState(null)
  const [open, setOpen] = useState(null) // {item, blob, kind, pair, epubChapters}
  const [readAlong, setReadAlong] = useState(null) // {item, blob, chapterIndex} docked in Reader
  const [epubChapters, setEpubChapters] = useState([])
  const [positions, setPositions] = useState(loadPositions)
  const [cachedIds, setCachedIds] = useState(new Set())
  const [pinnedIds, setPinnedIds] = useState(new Set())
  const [cacheUsage, setCacheUsage] = useState(null)
  const [busy, setBusy] = useState('')
  const [busyElapsed, setBusyElapsed] = useState(0)
  const busySinceRef = useRef(0)
  // Heartbeat: elapsed seconds in the busy banner prove JS timers are
  // alive in a screenshot (a frozen count = blocked JS thread; a
  // climbing count with a stuck stage = native call never returned).
  useEffect(() => {
    if (!busy) { setBusyElapsed(0); busySinceRef.current = 0; return undefined }
    if (!busySinceRef.current) busySinceRef.current = Date.now()
    const tick = () => setBusyElapsed(
      Math.floor((Date.now() - busySinceRef.current) / 1000))
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [busy])
  const [confirmDelete, setConfirmDelete] = useState(null)
  const [netTest, setNetTest] = useState(null) // {running, lines[], report}
  const [signing, setSigning] = useState(null) // {packageName, sha1} | {error}
  const netTestRef = useRef(false)
  const fileRef = useRef(null)
  const signInRef = useRef(false)

  const refreshCache = async () => {
    try {
      const list = await cache.listCached()
      setCachedIds(new Set(list.map((e) => e.id)))
      setPinnedIds(new Set(list.filter((e) => e.pinned).map((e) => e.id)))
      setCacheUsage(await cache.usage())
    } catch { /* cache unavailable (web private mode) — app still browses */ }
  }

  useEffect(() => {
    (async () => {
refreshCache()
      // Cold start: token was memory-only, so re-authorize silently
      // if Casey signed in before (grant resolves without UI).
      // First launch ever: bring the account picker up automatically
      // (Casey 2026-12-31) instead of waiting for a Sign in tap.
      if (wasSignedIn()) signIn(false, true)
      else signIn(false)
      // Android Auto: fold car-written positions back in (newer wins).
      try {
        const car = await fetchCarPositions()
        if (car && Object.keys(car).length) {
          setPositions((prev) => {
            const merged = mergeCarPositions(prev, car)
            if (merged !== prev) {
              try { localStorage.setItem(POS_KEY, JSON.stringify(merged)) } catch { /* full */ }
            }
            return merged
          })
        }
      } catch { /* car positions are best-effort */ }
    })()
  }, [])

  // Android Auto: publish downloaded-audiobook snapshot for the car
  // whenever library/cache/positions change. Native persists it, so
  // the car browses/plays with the WebView not running. Debounced;
  // publishCarCatalog itself skips unchanged snapshots.
  useEffect(() => {
    const id = setTimeout(() => {
      publishCarCatalog(items, positions, cachedIds).catch(() => {})
    }, 1500)
    return () => clearTimeout(id)
  }, [items, positions, cachedIds])

  const savePosition = (id, pos) => {
    setPositions((prev) => {
      const next = { ...prev, [id]: { ...pos, updatedAt: Date.now() } }
      try { localStorage.setItem(POS_KEY, JSON.stringify(next)) } catch { /* full */ }
      if (mode === 'drive') drive.writePositions(next).catch(() => {})
      return next
    })
  }

  const signIn = async (driveFileOnly = false, auto = false) => {
    if (signInRef.current) return // re-taps must not restart the deadline
    signInRef.current = true
    setBusy(auto ? 'Reconnecting to Google Drive…' : 'Signing in to Google…'); setErr('')
    try {
      await drive.signIn({ onStage: (label) => setBusy(label),
        scopesOverride: driveFileOnly ? drive.DRIVE_FILE_ONLY_SCOPES : null })
      if (driveFileOnly) {
        setNotice('drive.file-only authorization succeeded — restricted drive.readonly consent is the blocker. Tap Sign in for the full library scopes.')
        return
      }
      setBusy('Indexing your Drive library…')
      const raw = await drive.indexDrive({ onProgress: ({ filesFound }) => setBusy(`Indexing your Drive library… ${filesFound} files`) })
      const catalog = buildCatalog(raw)
      setCatalogItems(catalog)
      saveCatalog(catalog)
      setWasSignedIn(true)
      setMode('drive'); setFolder(null)
      try { const p = await drive.readPositions(); if (p?.positions) setPositions((prev) => drive.mergePositions(p.positions, prev)) } catch { /* local only */ }
    } catch (e) {
      if (auto) setNotice('Could not reconnect to Drive automatically — your library below is from last time. Tap Sign in to refresh it.')
      else setErr(String(e.message || e))
    } finally { signInRef.current = false; setBusy('') }
  }

  // Re-index Drive without signing in again (new uploads appear).
  const updateLibrary = async () => {
    if (signInRef.current) return
    signInRef.current = true
    setBusy('Updating library…'); setErr('')
    try {
      const raw = await drive.indexDrive({ onProgress: ({ filesFound }) => setBusy(`Updating library… ${filesFound} files`) })
      const catalog = buildCatalog(raw)
      setCatalogItems(catalog)
      saveCatalog(catalog)
      setNotice(`Library updated — ${catalog.length} items.`)
    } catch (e) {
      setErr(`Update failed: ${String(e.message || e)}`)
    } finally { signInRef.current = false; setBusy('') }
  }

  // Signing diagnostic (Settings, under Google Drive): installed
  // package + SHA-1 vs console Android client, for statusCode=8.
  const showSigningInfo = async () => {
    try {
      setSigning(await drive.getSigningInfo())
    } catch (e) {
      setSigning({ error: String(e?.message || e) })
    }
  }

  // Network diagnostic (Settings): five sequential probes splitting
  // app-network vs voice-source vs stack. Lines appear as each probe
  // settles; final report is copyable verbatim.
  const runNetworkTest = async () => {
    if (netTestRef.current) return
    netTestRef.current = true
    const startedAt = Date.now()
    setNetTest({ running: true, lines: [], report: '' })
    try {
      const capacitorHttp = loadCapacitorHttp() // sync: proxy is thenable, never await
      const lines = await runNetworkProbes({
        capacitorHttp,
        onLine: (line) => setNetTest((prev) => ({
          running: true, lines: [...(prev?.lines || []), line], report: '',
        })),
      })
      setNetTest({
        running: false, lines,
        report: formatProbeReport(lines, { startedAt }),
      })
    } catch (e) {
      setNetTest({
        running: false, lines: [],
        report: `ShelfSort network test failed to start: ${e?.name || 'Error'}: ${e?.message || e}`,
      })
    } finally { netTestRef.current = false }
  }

  const readable = useMemo(() => items.filter((i) => ['epub', 'pdf', 'cbz', 'cbr', 'm4b', 'mp3', 'm4a'].includes(i.format)), [items])
  const coverById = useMemo(() => {
    const map = new Map(items.filter((i) => i.format === 'cover').map((i) => [i.id, i]))
    for (const i of localItems) {
      if (i.coverId) map.set(i.coverId, { id: i.coverId, name: `${i.title} cover`, format: 'cover' })
    }
    return map
  }, [items, localItems])
  const coverProps = (item) => ({
    coverItem: item?.coverId ? coverById.get(item.coverId) || null : null,
    canFetchCover: (mode === 'drive' && item?.source !== 'local') ||
      String(item?.coverId || '').startsWith('local-cover:'),
  })
  const tree = useMemo(() => buildShelfTree(readable), [readable])
  const tabs = useMemo(() => tree.filter((n) => n.count > 0).map((n) => n.name), [tree])
  useEffect(() => { if (tabs.length && !tabs.includes(tab)) setTab(tabs[0]) }, [tabs, tab])

  const continueItems = useMemo(() => Object.entries(positions)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
    .map(([id, pos]) => ({ item: readable.find((i) => i.id === id), pos }))
    .filter((x) => x.item && (x.pos.percent || 0) > 0 && (x.pos.percent || 0) < 99)
    .slice(0, 12), [positions, readable])

  const shown = useMemo(() => {
    if (query.trim()) return searchItems(readable, query)
    let list = readable.filter((i) => i.shelf === tab)
    if (folder) list = list.filter((i) => i.shelf === folder.shelf &&
      folder.seriesPath.every((seg, idx) => i.seriesPath[idx] === seg))
    return sortItems(list) // ascending natural: v01..v09, 01..10
  }, [readable, query, tab, folder])

  const subfolders = useMemo(() => {
    if (query.trim()) return []
    const depth = folder ? folder.seriesPath.length : 0
    const map = new Map()
    for (const i of readable) {
      if (i.shelf !== tab) continue
      if (folder && !folder.seriesPath.every((seg, idx) => i.seriesPath[idx] === seg)) continue
      const seg = i.seriesPath[depth]
      if (seg) map.set(seg, (map.get(seg) || 0) + 1)
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
      .map(([name, count]) => ({ name, count }))
  }, [readable, tab, folder, query])

  const looseHere = useMemo(() => shown.filter((i) =>
    i.seriesPath.length === (folder ? folder.seriesPath.length : 0)), [shown, folder])

  // Shared download/cache path for openItem and read-along pair.
  async function loadBlob(item) {
    const isLocal = item.source === 'local'
    if (!isLocal && mode !== 'drive' && !cachedIds.has(item.id)) {
      throw new Error('Sign in with Google to download and open this from your Drive.')
    }
    setBusy(isLocal ? `Opening ${item.title}…` : `Downloading ${item.title}…`)
    try {
      const entry = await cache.ensure(item,
        isLocal
          ? async () => { throw new Error('This local file is no longer in app storage — import it again from Settings.') }
          : drive.driveFetchFn,
        ({ loaded, total, phase }) => setBusy(
          `${phase === 'saving' ? 'Saving' : 'Downloading'} ${item.title}… ${total ? Math.round(loaded / total * 100) + '%' : fmtSize(loaded)}`))
      const blob = entry?.blob || (entry instanceof Blob ? entry : null) || await cache.getCachedBlob(item.id)
      if (!blob) throw new Error(`Could not load ${item.title} from storage.`)
      await refreshCache()
      return blob
    } finally { setBusy('') }
  }

  // Combined read-along: EPUB stays open, paired audio docks in
  // ReadAlongBar. Toggling off unmounts the bar, stopping audio.
  async function toggleReadAlong(pair) {
    if (readAlong) { setReadAlong(null); return }
    stopCarPlayback() // car player must not double-play vs in-app
    setErr('')
    try {
      const blob = await loadBlob(pair)
      setReadAlong({ item: pair, blob, chapterIndex: null })
    } catch (e) { setReadAlong({ error: String(e.message || e) }) }
  }

  async function openItem(item, localBlob = null) {
    setErr('')
    let blob = localBlob
    let stream = null
    // PDFs stream from Drive by range request — no full download
    // before first page. Cached/local copies still open from disk.
    if (!blob && item.format === 'pdf' && item.source !== 'local'
        && mode === 'drive' && !cachedIds.has(item.id) && item.size) {
      stream = { size: Number(item.size),
        rangeFetch: (start, end) => drive.driveRangeFetch(item, start, end) }
    }
    if (!blob && !stream) {
      try { blob = await loadBlob(item) }
      catch (e) { setErr(String(e.message || e)); return }
    }
    if (['m4b', 'm4a', 'mp3'].includes(item.format)) stopCarPlayback()
    const kind = item.format === 'epub' ? 'epub'
      : ['cbz', 'cbr'].includes(item.format) ? 'comic'
      : item.format === 'pdf' ? 'pdf' : 'audio'
    const pair = findReadAlongFor(item, readable)
    // Player cover fallback: embedded art (extracted in the engine)
    // wins; the catalog/Drive cover is next. Resolve it now so the
    // player has it even when the file has no embedded cover.
    let itemWithCover = item
    if (kind === 'audio' && !item.coverUrl && item.coverId && (mode === 'drive' || item.source === 'local')) {
      const url = await loadCoverUrl(coverById.get(item.coverId)).catch(() => null)
      if (url) itemWithCover = { ...item, coverUrl: url }
    }
    setDetail(null)
    setOpen({ item: itemWithCover, blob, stream, kind, pair })
  }

  // Import local files into the persistent Local shelf: bytes into
  // the pinned cache, metadata into localStorage. Any failure rolls
  // back so no partial entry is left behind.
  async function importLocalFiles(fileList) {
    const files = [...(fileList || [])].filter(Boolean)
    if (!files.length) return
    setErr(''); setNotice('')
    let current = localItems
    const imported = []
    for (const file of files) {
      // One file at a time, with a yield between, so the WebView can
      // reclaim the previous file's buffers before the next import.
      await new Promise((r) => setTimeout(r, 0))
      const format = formatForFile(file.name)
      if (!format) { setErr(`Unsupported file: ${file.name}`); continue }
      let storedBook = false
      let storedCover = false
      let item = null
      try {
        setBusy(`Importing ${file.name} (${fmtSize(file.size)}) — reading metadata…`)
        let meta = await extractLocalMetadata(file, format)
        item = makeLocalItem(file, { ...meta, hasCover: Boolean(meta.coverBlob) })
        const wasPresent = current.some((i) => i.id === item.id)
        setBusy(`Importing ${file.name} (${fmtSize(file.size)}) — saving to your Local shelf… 0%`)
        await cache.storeCached(item, file, { pinned: true,
          onProgress: ({ loaded, total }) => setBusy(
            `Importing ${file.name} — saving to your Local shelf… ${total ? Math.round(loaded / total * 100) : 100}%`) })
        storedBook = true
        if (meta.coverBlob) {
          try {
            await cache.storeCached(
              { id: localCoverId(item.id), name: `${item.title} cover`, format: 'cover' },
              meta.coverBlob, { pinned: true })
            storedCover = true
          } catch { item = { ...item, coverId: null } } // cover is optional
        }
        meta = null // release cover/metadata refs before next file
        const { items: next, replaced } = upsertLocalItem(current, item)
        saveLocalItems(next) // throws -> rollback below
        current = next
        // Keep the File ref only for a single import (opened next);
        // multi-imports shouldn't retain every file until the end.
        imported.push({ item: next.find((i) => i.id === item.id),
          file: files.length === 1 ? file : null, replaced: replaced || wasPresent })
      } catch (e) {
        if (item && storedCover) await cache.removeCached(localCoverId(item.id)).catch(() => {})
        if (item && storedBook && !current.some((i) => i.id === item.id)) {
          await cache.removeCached(item.id).catch(() => {})
        }
        setErr(`Import failed for ${file.name}: ${String(e.message || e)}`)
      }
    }
    setBusy('')
    setLocalItems(current)
    await refreshCache()
    if (imported.length) {
      const names = imported.map(({ item, replaced }) =>
        `${item.title}${replaced ? ' (replaced existing copy)' : ''}`).join(', ')
      setNotice(`Saved to your Local shelf: ${names}. It stays in your library, pinned so it is never evicted.`)
      setTab('Local'); setFolder(null)
      if (imported.length === 1) {
        // Open it now, same as before — it is in the library either way.
        await openItem(imported[0].item, imported[0].file)
      } else {
        setNav('shelves')
      }
    }
  }

  async function deleteLocalItem(item) {
    try {
      const next = removeLocalItem(localItems, item.id)
      saveLocalItems(next)
      setLocalItems(next)
      await cache.removeCached(item.id).catch(() => {})
      if (item.coverId) await cache.removeCached(item.coverId).catch(() => {})
      setPositions((prev) => {
        const copy = { ...prev }
        delete copy[item.id]
        try { localStorage.setItem(POS_KEY, JSON.stringify(copy)) } catch { /* full */ }
        return copy
      })
      setDetail(null)
      setNotice(`Removed “${item.title}” from your Local shelf and freed ${fmtSize(item.size)}.`)
      await refreshCache()
    } catch (e) { setErr(String(e.message || e)) }
  }

  const togglePin = async (item) => {
    try {
      if (pinnedIds.has(item.id)) await cache.unpin(item.id)
      else {
        // Pin = offline copy: download whole file, then pin it.
        // Unpinned PDFs stream and are never stored whole.
        if (!cachedIds.has(item.id)) await loadBlob(item)
        await cache.pin(item.id)
        setNotice(`Pinned “${item.title}” — saved for offline reading.`)
      }
      await refreshCache()
    } catch (e) { setErr(String(e.message || e)) }
  }

  if (open) {
    const pos = positions[open.item.id] || {}
    const common = { item: open.item, blob: open.blob, stream: open.stream,
      onClose: () => { setOpen(null); setReadAlong(null); setEpubChapters([]) },
      onPosition: (p) => savePosition(open.item.id, p) }
    if (open.kind === 'epub') return (<>
      <Reader {...common} initialPosition={pos} libraryItems={readable}
        onChaptersLoaded={setEpubChapters}
        readAlong={open.pair ? {
          label: readAlong && !readAlong.error ? 'Stop read-along' : busy ? 'Loading audio…' : 'Read along',
          chapterIndex: readAlong?.chapterIndex ?? null,
          onOpen: () => toggleReadAlong(open.pair),
        } : undefined} />
      {readAlong?.error && (
        <div className="ss-rab" role="alert"><span className="ss-rab-title">
          Read-along failed: {readAlong.error}</span>
          <button type="button" className="ss-rab-btn" onClick={() => setReadAlong(null)}>✕</button></div>
      )}
      {readAlong && !readAlong.error && (
        <ReadAlongBar key={readAlong.item.id} item={readAlong.item}
          blobOrUri={readAlong.blob} epubChapters={epubChapters}
          initialPosition={positions[readAlong.item.id]?.positionSec
            ?? positions[readAlong.item.id]?.position ?? 0}
          onPosition={(positionSec, durationSec) => savePosition(readAlong.item.id,
            { positionSec, durationSec, percent: durationSec ? positionSec / durationSec * 100 : 0 })}
          onEpubChapter={(i) => setReadAlong((r) => (r ? { ...r, chapterIndex: i } : r))}
          onClose={() => setReadAlong(null)} />
      )}
    </>)
    if (open.kind === 'comic') return <ComicReader {...common} initialPage={pos.page || 0} />
    if (open.kind === 'pdf') return <PdfReader {...common} initialPage={pos.page || 0} />
    return <Player key={open.item.id} item={open.item} blobOrUri={open.blob} onClose={common.onClose}
      initialPosition={pos.positionSec ?? pos.position ?? 0} coverUrl={open.item.coverUrl}
      onPosition={(positionSec, durationSec) => savePosition(open.item.id,
        { positionSec, durationSec, percent: durationSec ? positionSec / durationSec * 100 : 0 })} />
  }

  const grid = (list) => (
    <div className="grid">
      {list.map((item) => (
        <button key={item.id} className="bookcard" onClick={() => { setDetail(item); setConfirmDelete(null) }}>
          <Cover item={item} {...coverProps(item)} square={['m4b', 'mp3', 'm4a'].includes(item.format)}
            cached={cachedIds.has(item.id)} pinned={pinnedIds.has(item.id)} />
          <div className="t">{item.title}</div>
          <div className="a">{item.author || item.seriesPath[item.seriesPath.length - 1] || item.format.toUpperCase()}</div>
          {positions[item.id]?.percent ? <div className="progressline"><i style={{ width: `${positions[item.id].percent}%` }} /></div> : null}
        </button>
      ))}
    </div>
  )

  return (
    <div className="app">
      {nav === 'home' ? (
        <>
          <div className="head">
            <div className="head-row">
              <h3>ShelfSort</h3>
              <button className="iconbtn" aria-label="Settings" onClick={() => setNav('settings')}>
                <Icon d={I.person} size={26} />
              </button>
            </div>
            <h1>{greeting()}, Casey</h1>
            <div className="tiles">
              {tabs.map((t) => (
                <button key={t} className="tile"
                  onClick={() => { setTab(t); setFolder(null); setNav('shelves') }}>
                  <Icon d={I[SHELF_ICONS[t]] || I.book} size={28} />
                  <span>{t}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="searchrow">
            <div className="searchpill">
              <Icon d={I.search} size={22} />
              <input value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder="Search your library" aria-label="Search" />
              {mode === 'drive' && (
                <button className="iconbtn" aria-label="Update library" title="Update library"
                  onClick={updateLibrary} disabled={Boolean(busy)}>
                  <Icon d={I.refresh} size={20} />
                </button>
              )}
            </div>
          </div>
        </>
      ) : (
        <div className="topbar">
          <div className="searchpill">
            <Icon d={I.search} size={22} />
            <input value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder="Search ShelfSort" aria-label="Search" />
            {mode === 'drive' && (
              <button className="iconbtn" aria-label="Update library" title="Update library"
                onClick={updateLibrary} disabled={Boolean(busy)}>
                <Icon d={I.refresh} size={20} />
              </button>
            )}
            <div className="avatar">C</div>
          </div>
          {(nav === 'library' || nav === 'shelves') && (
            <div className="tabs">
              {tabs.map((t) => (
                <button key={t} className={`tab${tab === t ? ' sel' : ''}`}
                  onClick={() => { setTab(t); setFolder(null) }}>{t}</button>
              ))}
            </div>
          )}
        </div>
      )}

      {busy ? <div className="banner">{busy} ({busyElapsed}s)</div> : null}
      {notice ? <div className="banner">{notice} <button onClick={() => setNotice('')}>OK</button></div> : null}
      {err ? <div className="banner err">{err}</div> : null}

      {nav === 'home' && (
        <>
          {query.trim() ? (
            <>
              {grid(shown)}
              {shown.length === 0 && <div className="empty">Nothing here for “{query}”.</div>}
            </>
          ) : (
            <>
              {continueItems.length > 0 && (
                <>
                  <div className="section"><h2>Continue reading</h2></div>
                  <div className="continue-row">
                    {continueItems.map(({ item, pos }) => (
                      <button key={item.id} className="continue-card" onClick={() => openItem(item)}>
                        <Cover item={item} {...coverProps(item)} cached={cachedIds.has(item.id)} pinned={pinnedIds.has(item.id)} />
                        <div className="t">{item.title}</div>
                        <div className="p">{Math.round(pos.percent || 0)}% complete</div>
                        <div className="progressline"><i style={{ width: `${pos.percent || 0}%` }} /></div>
                      </button>
                    ))}
                  </div>
                </>
              )}
              {mode !== 'drive' && catalogItems.length === 0 && (
                <div className="empty">
                  <p>Sign in with Google to see your Drive library here.</p>
                  <button className="btn" onClick={() => signIn(false)} disabled={Boolean(busy)}>Sign in with Google</button>
                  <p>Local imports work without signing in — add them in Settings.</p>
                </div>
              )}
              {tabs.map((t) => {
                const shelfItems = sortItems(readable.filter((i) => i.shelf === t)).slice(0, 9)
                if (!shelfItems.length) return null
                return (
                  <div key={t}>
                    <div className="section"><h2>{t}</h2></div>
                    {grid(shelfItems)}
                  </div>
                )
              })}
            </>
          )}
        </>
      )}

      {(nav === 'library' || nav === 'shelves') && (
        <>
          {folder && !query && (
            <div className="backrow">
              <button className="iconbtn" aria-label="Back" onClick={() =>
                setFolder(folder.seriesPath.length > 1
                  ? { shelf: folder.shelf, seriesPath: folder.seriesPath.slice(0, -1) } : null)}>
                <Icon d={I.back} /></button>
              <h2>{folder.seriesPath[folder.seriesPath.length - 1]}</h2>
            </div>
          )}
          {nav === 'shelves' && !query && subfolders.map(({ name, count }) => {
            const first = readable.find((i) => i.shelf === tab &&
              i.seriesPath[(folder ? folder.seriesPath.length : 0)] === name)
            return (
              <button key={name} className="shelfrow" onClick={() =>
                setFolder({ shelf: tab, seriesPath: [...(folder?.seriesPath || []), name] })}>
                <span className="stack">{first ? <Cover item={first} {...coverProps(first)} cached /> : null}</span>
                <span><span className="nm">{name}</span><div className="ct">{count} items</div></span>
                <span className="arrow"><Icon d={I.arrow} /></span>
              </button>
            )
          })}
          {grid(query.trim() || nav === 'library' ? shown : looseHere)}
          {shown.length === 0 && <div className="empty">Nothing here{query ? ` for “${query}”` : ''}.</div>}
        </>
      )}

      {nav === 'settings' && (
        <div className="section">
          <h2>Settings</h2>
          <div className="setrow"><div style={{ flex: 1 }}><div>Google Drive</div>
            <div className="d">{mode === 'drive' ? 'Signed in — library mirrors your Drive folders.' : 'Not signed in.'}</div>
            <button className="btn ghost" style={{ marginTop: 6 }} onClick={showSigningInfo}>Show signing info</button>
            {signing && (signing.error ? (
              <div className="d" style={{ marginTop: 6, fontFamily: 'monospace', wordBreak: 'break-word' }}>{signing.error}</div>
            ) : (
              <>
                <textarea readOnly rows={2}
                  value={`${signing.packageName}\nSHA-1 ${signing.sha1}`}
                  style={{ width: '100%', marginTop: 6, fontFamily: 'monospace', fontSize: 12 }}
                  onFocus={(e) => e.target.select()} />
                <button className="btn ghost" style={{ marginTop: 6 }} onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(`${signing.packageName} SHA-1 ${signing.sha1}`)
                    setNotice('Signing info copied.')
                  } catch { setNotice('Copy failed — long-press the text above to copy it.') }
                }}>Copy signing info</button>
              </>
            ))}</div>
            {mode === 'drive' && <button className="btn" onClick={updateLibrary} disabled={Boolean(busy)}>Update library</button>}
            {mode !== 'drive' && <><button className="btn" onClick={() => signIn(false)} disabled={Boolean(busy)}>Sign in</button>
            <button className="btn ghost" onClick={() => signIn(true)} disabled={Boolean(busy)}>Sign in (drive.file only)</button></>}
          </div>
          <div className="setrow"><div style={{ flex: 1 }}><div>Storage</div>
            <div className="d">{cacheUsage ? `${fmtSize(cacheUsage.bytes)} used · ${cachedIds.size} downloaded · ${pinnedIds.size} pinned` : 'Storage status unavailable.'}</div>
            <div className="d">No limit — ShelfSort keeps everything until you delete it.
              {localItems.length ? ` Local shelf: ${localItems.length} imported, ${fmtSize(localItems.reduce((n, i) => n + (i.size || 0), 0))}.` : ''}</div></div>
            {cachedIds.size > pinnedIds.size && <button className="btn ghost" onClick={async () => {
              const { count, bytes } = await cache.clearUnpinned()
              setNotice(`Cleared ${count} unpinned download${count === 1 ? '' : 's'} and freed ${fmtSize(bytes)}.`)
              await refreshCache()
            }}>Clear unpinned</button>}
          </div>
          <div className="setrow"><div><div>Import local files</div>
            <div className="d">EPUB, PDF, CBZ/CBR, M4B/M4A/MP3 from this device. Imports stay in your Local shelf.</div></div>
            <button className="btn ghost" onClick={() => fileRef.current?.click()}>Import</button>
            <input ref={fileRef} type="file" hidden multiple accept={LOCAL_ACCEPT}
              onChange={(e) => { importLocalFiles(e.target.files); e.target.value = '' }} />
          </div>
          <div className="setrow"><div style={{ flex: 1 }}><div>Network test</div>
            <div className="d">Five probes, up to 10 seconds each: native HTTP and WebView fetch against example.com, the Cori voice file, and Google. Shows whether the app can reach any network, only the voice source fails, or only one stack is broken.</div>
            {netTest && (
              <div style={{ marginTop: 8 }}>
                {netTest.lines.map((line) => (
                  <div key={line} className="d" style={{ fontFamily: 'monospace', wordBreak: 'break-word' }}>{line}</div>
                ))}
                {netTest.running && <div className="d">Running probe {netTest.lines.length + 1} of 5…</div>}
                {netTest.report && (
                  <>
                    <textarea readOnly value={netTest.report} rows={7}
                      style={{ width: '100%', marginTop: 8, fontFamily: 'monospace', fontSize: 12 }}
                      onFocus={(e) => e.target.select()} />
                    <button className="btn ghost" style={{ marginTop: 6 }} onClick={async () => {
                      try { await navigator.clipboard.writeText(netTest.report); setNotice('Network test results copied.') }
                      catch { setNotice('Copy failed — long-press the text above to copy it.') }
                    }}>Copy results</button>
                  </>
                )}
              </div>
            )}</div>
            <button className="btn ghost" onClick={runNetworkTest} disabled={Boolean(netTest?.running)}>
              {netTest?.running ? 'Testing…' : 'Test network'}
            </button>
          </div>
          <div className="setrow"><div style={{ flex: 1 }}><div>Theme</div>
            <div className="d">Colors for the whole app. Applies instantly.</div>
            <div className="themepick">
              {THEMES.map((t) => (
                <button key={t.id} className={`themechip${themeId === t.id ? ' sel' : ''}`}
                  onClick={() => setThemeId(t.id)} aria-pressed={themeId === t.id}>
                  <span className="sw" style={{ background: `linear-gradient(160deg, ${t.vars['--head2']}, ${t.vars['--accent-fill']} 60%, ${t.vars['--bg']} 61%)` }} />
                  {t.name}
                </button>
              ))}
            </div></div>
          </div>
          <div className="setrow"><div><div>ShelfSort 0.8 · build {BUILD_STAMP}</div>
            <div className="d">Drive-native. Simple and functional.</div></div></div>
        </div>
      )}

      {detail && (
        <div className="sheetwrap" onClick={() => setDetail(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <Cover item={detail} {...coverProps(detail)} square={['m4b', 'mp3', 'm4a'].includes(detail.format)}
              cached={cachedIds.has(detail.id)} pinned={pinnedIds.has(detail.id)} />
            <h2>{detail.title}</h2>
            <div className="sub">{detail.author || detail.seriesPath.join(' · ')}</div>
            <div className="meta">{detail.path}<br />{detail.format.toUpperCase()} · {fmtSize(detail.size)}
              {positions[detail.id]?.percent ? ` · ${Math.round(positions[detail.id].percent)}% complete` : ''}
              {cachedIds.has(detail.id) ? ' · downloaded' : ''}</div>
            <div className="btnrow">
              <button className="btn" onClick={() => openItem(detail)}>
                {['m4b', 'mp3', 'm4a'].includes(detail.format) ? '▶ Listen' : 'Read'}
              </button>
              {findReadAlongFor(detail, readable) && (
                <button className="btn ghost" onClick={() => openItem(findReadAlongFor(detail, readable))}>
                  {['m4b', 'mp3', 'm4a'].includes(detail.format) ? 'Read along (EPUB)' : 'Listen (read-along)'}
                </button>
              )}
              {detail.source === 'local' ? (
                <button className="btn ghost" onClick={() =>
                  confirmDelete === detail.id ? deleteLocalItem(detail) : setConfirmDelete(detail.id)}>
                  {confirmDelete === detail.id ? 'Tap again to remove' : 'Remove from Local'}
                </button>
              ) : (
                <button className="btn ghost" onClick={() => togglePin(detail)}>
                  {pinnedIds.has(detail.id) ? 'Unpin' : 'Pin offline'}
                </button>
              )}
              <button className="btn ghost" onClick={() => setDetail(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      <nav className="bottomnav"><div className="in">
        {[['home', 'Home', I.home], ['library', 'Library', I.library],
          ['shelves', 'Shelves', I.shelf], ['settings', 'Settings', I.gear]].map(([key, label, d]) => (
          <button key={key} className={`navitem${nav === key ? ' sel' : ''}`}
            onClick={() => { setNav(key); if (key !== 'library') setQuery('') }}>
            <span className="pill"><Icon d={d} size={23} /></span>{label}
          </button>
        ))}
      </div></nav>
    </div>
  )
}
