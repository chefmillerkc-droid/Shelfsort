// Reader — EPUB reader (ShelfSort Drive-native, 2026-12-13 spec).
//
// Props contract:
//   <Reader item blob initialPosition onPosition onClose readAlong />
//   item            Catalog item ({ title, name, author, ... }); title
//                   falls back to the EPUB's own metadata, then filename.
//   blob            Blob/File of the EPUB bytes (already downloaded /
//                   cached by the parent). Parsed via lib/epub.js
//                   parseEpub + parseChapters; chapter images arrive as
//                   blob: URLs inside the chapter HTML and are revoked
//                   on unmount.
//   initialPosition { chapterIndex, pageIndex, percent } — any subset.
//                   chapterIndex+pageIndex win; percent (0-100) alone is
//                   mapped through chapter text-length weights.
//   onPosition(pos) Called with { chapterIndex, pageIndex, percent }
//                   whenever the settled position changes (including the
//                   restored position once pagination is ready, and with
//                   pageIndex 0 in scroll-fallback mode). Parent saves /
//                   syncs; debounce there if writes are expensive.
//   onClose()       Back button / Escape.
//   readAlong       Optional. Either a ReactNode rendered in the chrome,
//                   or { label?, onOpen?, chapterIndex? }:
//                   onOpen renders a read-along button; a chapterIndex
//                   that CHANGES after mount jumps the reader to that
//                   chapter (chapter-level sync with the audio player —
//                   no word-level sync is claimed).
//
// Pagination: lib/paginate.js paginateChapterDom against a hidden
// measurer styled exactly like the visible page. HARD RULE (from
// paginate.js): if measurement fails, the whole chapter is shown
// scrollable — text is never clipped behind overflow:hidden.
// Adjacent chapters are pre-paginated (cached) so the page revealed
// under a curl at a chapter boundary is the real first/last page, not
// a placeholder; a chapter-title placeholder covers the brief window
// before that cache is warm.
//
// Themes black (pure #000) / white / sepia, font size +/-, both kept in
// localStorage. Footer: "N pages left in chapter" left, book % right.
// Tap edges turn, center tap toggles chrome, swipe drags the curl
// (PageCurl), ArrowLeft/ArrowRight (+ PageUp/PageDown) turn for web
// testing, Escape closes drawer/settings, then the reader.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { parseEpub, parseChapters } from '../lib/epub.js'
import { paginateChapterDom, nextPageIndex } from '../lib/paginate.js'
import PageCurl from './PageCurl.jsx'
import TtsBar from './TtsBar.jsx'
import AskPanel from './AskPanel.jsx'
import { splitSentences, pageBreaksForSentences, highlightSentenceInHtml } from '../lib/tts.js'
import './reader.css'

const THEMES = ['black', 'white', 'sepia']
const FONT_MIN = 14
const FONT_MAX = 28
const PAD_X = 26 // page side padding; measurer width derives from this
const PAD_TOP = 14
const PAD_BOTTOM = 10

function stored(key, fallback) {
  try {
    const v = localStorage.getItem(key)
    return v == null ? fallback : v
  } catch { return fallback }
}
function store(key, value) {
  try { localStorage.setItem(key, String(value)) } catch { /* private mode etc. */ }
}

// Wait (briefly) for a chapter's images to decode so pagination
// measures their real height instead of 0. Timeout keeps a broken
// image from hanging the reader; CSS clamps image height to the page.
function preloadImages(html, timeoutMs = 900) {
  const srcs = [...String(html || '').matchAll(/<img[^>]+src="([^"]+)"/gi)].map((m) => m[1])
  if (!srcs.length) return Promise.resolve()
  const loads = srcs.map((src) => new Promise((resolve) => {
    const img = new Image()
    img.onload = img.onerror = () => resolve()
    img.src = src
  }))
  return Promise.race([
    Promise.all(loads),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ])
}

export default function Reader({ item, blob, initialPosition, onPosition, onClose, readAlong, libraryItems, onChaptersLoaded }) {
  const [status, setStatus] = useState('loading') // loading | ready | error
  const [error, setError] = useState('')
  const [meta, setMeta] = useState(null)
  const [chapters, setChapters] = useState([])
  const [chapterIndex, setChapterIndex] = useState(0)
  const [pages, setPages] = useState([])
  const [pageIndex, setPageIndex] = useState(0)
  const [fallback, setFallback] = useState(false) // scrollable chapter
  const [theme, setTheme] = useState(() => {
    const t = stored('shelfsort.reader.theme', 'black')
    return THEMES.includes(t) ? t : 'black'
  })
  const [fontSize, setFontSize] = useState(() => {
    const n = parseInt(stored('shelfsort.reader.fontSize', '19'), 10)
    return Number.isFinite(n) ? Math.min(FONT_MAX, Math.max(FONT_MIN, n)) : 19
  })
  const [chrome, setChrome] = useState(true)
  const [drawer, setDrawer] = useState(false)
  const [settings, setSettings] = useState(false)
  const [command, setCommand] = useState(null)
  const [listen, setListen] = useState(false)
  const [ask, setAsk] = useState(false)
  const [ttsSentence, setTtsSentence] = useState(0)
  const [adjacentTick, setAdjacentTick] = useState(0) // bump when pre-pagination lands

  const stageWrapRef = useRef(null)
  const measurerRef = useRef(null)
  const pageCacheRef = useRef(new Map()) // `${chapter}|${font}|${w}x${h}` -> pages[]
  const pendingPageRef = useRef(null) // page to land on after next pagination ('last' | number)
  const stateRef = useRef({})
  stateRef.current = { chapterIndex, pageIndex, pages, chapters, fallback, fontSize, status }

  const title = (item && (item.title || item.name)) || (meta && meta.title) || 'Book'
  const chapter = chapters[chapterIndex] || null

  // Book percent by chapter text-length weights (paginating the whole
  // book up front would be slow and is unnecessary for a % readout).
  const weights = useMemo(() => {
    const lens = chapters.map((c) => Math.max(1, (c.text || '').length))
    const total = lens.reduce((a, b) => a + b, 0) || 1
    return { lens, total }
  }, [chapters])

  const percent = useMemo(() => {
    if (!chapters.length) return 0
    const before = weights.lens.slice(0, chapterIndex).reduce((a, b) => a + b, 0)
    const frac = fallback || pages.length <= 1
      ? (pages.length <= 1 && !fallback ? 1 : 0)
      : pageIndex / (pages.length - 1)
    return Math.min(100, Math.max(0, ((before + frac * weights.lens[chapterIndex]) / weights.total) * 100))
  }, [chapters, weights, chapterIndex, pageIndex, pages, fallback])

  // ---- load + parse ----
  useEffect(() => {
    let cancelled = false
    let blobUrls = []
    ;(async () => {
      try {
        if (!blob) throw new Error('No book file was provided to the reader.')
        const buf = blob instanceof ArrayBuffer ? blob : await blob.arrayBuffer()
        const [parsedMeta, parsedChapters] = await Promise.all([
          parseEpub(buf, (item && item.name) || 'Unknown book').catch(() => null),
          parseChapters(buf),
        ])
        if (cancelled) return
        if (!parsedChapters.length) throw new Error('This EPUB has no readable chapters.')
        blobUrls = parsedChapters.flatMap((c) =>
          [...String(c.html || '').matchAll(/src="(blob:[^"]+)"/g)].map((m) => m[1]))
        // Restore position: chapter/page win, else map percent.
        const pos = initialPosition || {}
        let ci = Number.isInteger(pos.chapterIndex) ? pos.chapterIndex : null
        let pi = Number.isInteger(pos.pageIndex) ? pos.pageIndex : 0
        if (ci == null && typeof pos.percent === 'number' && pos.percent > 0) {
          const lens = parsedChapters.map((c) => Math.max(1, (c.text || '').length))
          const total = lens.reduce((a, b) => a + b, 0)
          let target = (Math.min(100, pos.percent) / 100) * total
          ci = 0
          while (ci < lens.length - 1 && target > lens[ci]) { target -= lens[ci]; ci++ }
          pendingPageRef.current = { frac: lens[ci] ? target / lens[ci] : 0 }
        } else {
          pendingPageRef.current = pi
        }
        setMeta(parsedMeta)
        setChapters(parsedChapters)
        // Combined read-along: App needs chapter titles to map
        // audio chapters onto EPUB chapters.
        onChaptersLoaded?.(parsedChapters.map((c) => ({ title: c.title })))
        setChapterIndex(Math.min(parsedChapters.length - 1, Math.max(0, ci || 0)))
        setStatus('ready')
      } catch (e) {
        if (cancelled) return
        setError(e && e.message ? e.message : 'Could not open this EPUB.')
        setStatus('error')
      }
    })()
    return () => {
      cancelled = true
      for (const u of blobUrls) { try { URL.revokeObjectURL(u) } catch { /* already gone */ } }
    }
    // Parse once per blob; item/initialPosition are read at open time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blob])

  // ---- pagination ----
  const paginate = useCallback(async (ci, { land = null } = {}) => {
    const wrap = stageWrapRef.current
    const measurer = measurerRef.current
    const ch = stateRef.current.chapters[ci]
    if (!wrap || !measurer || !ch) return
    const w = wrap.clientWidth
    const h = wrap.clientHeight
    const font = stateRef.current.fontSize
    if (!w || !h) return // first paint; ResizeObserver retries
    const key = `${ci}|${font}|${w}x${h}`
    let newPages = pageCacheRef.current.get(key)
    if (!newPages) {
      await preloadImages(ch.html)
      // Size/font may have moved on while images decoded.
      if (wrap.clientWidth !== w || wrap.clientHeight !== h || stateRef.current.fontSize !== font) return
      measurer.style.width = `${Math.max(1, w - PAD_X * 2)}px`
      try {
        newPages = paginateChapterDom(ch.html, measurer, h - PAD_TOP - PAD_BOTTOM)
      } catch {
        // Never clip: whole chapter, scrollable.
        setFallback(true)
        setPages([{ html: ch.html, text: ch.text || '' }])
        setPageIndex(0)
        return
      }
      if (pageCacheRef.current.size > 8) pageCacheRef.current.clear()
      pageCacheRef.current.set(key, newPages)
    }
    if (stateRef.current.chapterIndex !== ci) return // user moved on
    const count = Math.max(1, newPages.length)
    let p = stateRef.current.pageIndex
    if (land === 'last') p = count - 1
    else if (land && typeof land === 'object' && typeof land.frac === 'number') p = Math.round(land.frac * (count - 1))
    else if (typeof land === 'number') p = land
    else if (stateRef.current.pages.length > 1) {
      // Re-pagination (font/resize): keep the same fraction through.
      p = Math.round((stateRef.current.pageIndex / (stateRef.current.pages.length - 1)) * (count - 1))
    }
    setFallback(false)
    setPages(newPages)
    setPageIndex(Math.min(count - 1, Math.max(0, p)))
  }, [])

  // Paginate on chapter/font change and on stage resize (debounced).
  useEffect(() => {
    if (status !== 'ready') return
    const land = pendingPageRef.current
    pendingPageRef.current = null
    paginate(chapterIndex, { land })
  }, [status, chapterIndex, fontSize, paginate])

  useEffect(() => {
    if (status !== 'ready' || !stageWrapRef.current) return
    let timer = null
    let last = { w: 0, h: 0 }
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      const el = stageWrapRef.current
      if (!el) return
      if (Math.abs(el.clientWidth - last.w) <= 2 && Math.abs(el.clientHeight - last.h) <= 2) return
      last = { w: el.clientWidth, h: el.clientHeight }
      clearTimeout(timer)
      timer = setTimeout(() => paginate(stateRef.current.chapterIndex), 150)
    }) : null
    if (ro) ro.observe(stageWrapRef.current)
    return () => { clearTimeout(timer); if (ro) ro.disconnect() }
  }, [status, paginate])

  // Pre-paginate neighbours so a boundary curl reveals the real page.
  useEffect(() => {
    if (status !== 'ready' || fallback || !pages.length) return
    const wrap = stageWrapRef.current
    const measurer = measurerRef.current
    if (!wrap || !measurer) return
    const w = wrap.clientWidth
    const h = wrap.clientHeight
    if (!w || !h) return
    let cancelled = false
    const timer = setTimeout(async () => {
      for (const ci of [chapterIndex + 1, chapterIndex - 1]) {
        if (cancelled || ci < 0 || ci >= chapters.length) continue
        const key = `${ci}|${fontSize}|${w}x${h}`
        if (pageCacheRef.current.has(key)) continue
        await preloadImages(chapters[ci].html)
        if (cancelled) return
        measurer.style.width = `${Math.max(1, w - PAD_X * 2)}px`
        try {
          const ps = paginateChapterDom(chapters[ci].html, measurer, h - PAD_TOP - PAD_BOTTOM)
          if (pageCacheRef.current.size > 8) pageCacheRef.current.clear()
          pageCacheRef.current.set(key, ps)
          setAdjacentTick((t) => t + 1)
        } catch { /* placeholder page covers this chapter instead */ }
      }
    }, 80)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [status, fallback, pages, chapterIndex, chapters, fontSize])

  // ---- position reporting ----
  useEffect(() => {
    if (status !== 'ready' || !pages.length || !onPosition) return
    onPosition({
      chapterIndex,
      pageIndex: fallback ? 0 : pageIndex,
      percent: Math.round(percent * 10) / 10,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, chapterIndex, pageIndex, pages, fallback])

  useEffect(() => { store('shelfsort.reader.theme', theme) }, [theme])
  useEffect(() => { store('shelfsort.reader.fontSize', fontSize) }, [fontSize])

  // Read-along chapter sync: follow changes after mount only.
  const readAlongChapter = readAlong && typeof readAlong === 'object' ? readAlong.chapterIndex : null
  const prevReadAlongChapter = useRef(readAlongChapter)
  useEffect(() => {
    const prev = prevReadAlongChapter.current
    prevReadAlongChapter.current = readAlongChapter
    if (readAlongChapter == null || readAlongChapter === prev || status !== 'ready') return
    if (readAlongChapter >= 0 && readAlongChapter < chapters.length && readAlongChapter !== chapterIndex) {
      pendingPageRef.current = 0
      setChapterIndex(readAlongChapter)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readAlongChapter, status])

  // ---- turning ----
  const goToChapter = useCallback((ci, land) => {
    pendingPageRef.current = land
    setChapterIndex(ci)
    setDrawer(false)
  }, [])

  const handleCommit = useCallback((dir) => {
    const s = stateRef.current
    if (s.fallback) {
      const ci = s.chapterIndex + dir
      if (ci >= 0 && ci < s.chapters.length) goToChapter(ci, dir > 0 ? 0 : 'last')
      return
    }
    const r = nextPageIndex(s.pageIndex, Math.max(1, s.pages.length), dir)
    if (!r.chapterChange) { setPageIndex(r.page); return }
    const ci = s.chapterIndex + dir
    if (ci < 0 || ci >= s.chapters.length) return // book edge (PageCurl also guards)
    goToChapter(ci, dir > 0 ? 0 : 'last')
  }, [goToChapter])

  // Keyboard (web testing + accessibility).
  useEffect(() => {
    const onKey = (e) => {
      const tag = e.target && e.target.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (e.key === 'Escape') {
        if (drawer) setDrawer(false)
        else if (settings) setSettings(false)
        else if (onClose) onClose()
      } else if (!fallback && (e.key === 'ArrowRight' || e.key === 'PageDown')) {
        e.preventDefault()
        setCommand({ dir: 1, nonce: Date.now() + Math.random() })
      } else if (!fallback && (e.key === 'ArrowLeft' || e.key === 'PageUp')) {
        e.preventDefault()
        setCommand({ dir: -1, nonce: Date.now() + Math.random() })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawer, settings, fallback, onClose])

  const chapterSentences = useMemo(
    () => (chapter ? splitSentences(chapter.text || '') : []), [chapter])
  const pageBreaks = useMemo(
    () => pageBreaksForSentences(pages, chapterSentences),
    [pages, chapterSentences])
  // Fresh refs for the TTS sentence callback: the engine captures
  // onSentence when Play is tapped, so closing over pageIndex /
  // pageBreaks state made every sentence compare against the stale
  // starting page and command a turn nearly every sentence
  // (device #51, pages racing). Refs always read current values.
  const pageBreaksRef = useRef([0])
  pageBreaksRef.current = pageBreaks
  const highlightHtml = (html) => {
    if (!listen) return html
    return highlightSentenceInHtml(html, chapterSentences[ttsSentence])
  }

  // ---- page nodes for PageCurl ----
  // Memoized per html string: PageCurl re-renders only at rest/turn
  // mount now, but a fresh element would still re-parse innerHTML on
  // those renders. Same html -> same element -> React skips the DOM.
  const pageNodeCacheRef = useRef(new Map())
  const pageNode = (html) => {
    const key = html || ''
    let node = pageNodeCacheRef.current.get(key)
    if (!node) {
      if (pageNodeCacheRef.current.size > 8) pageNodeCacheRef.current.clear()
      node = (
        <div className="ss-page">
          <div className="ss-page-inner" dangerouslySetInnerHTML={{ __html: key }} />
        </div>
      )
      pageNodeCacheRef.current.set(key, node)
    }
    return node
  }
  const placeholderNode = (ci) => (
    <div className="ss-page">
      <div className="ss-page-inner ss-page-placeholder">
        <p>{(chapters[ci] && chapters[ci].title) || `Chapter ${ci + 1}`}</p>
      </div>
    </div>
  )
  const cachedPages = (ci) => {
    const wrap = stageWrapRef.current
    if (!wrap) return null
    return pageCacheRef.current.get(`${ci}|${fontSize}|${wrap.clientWidth}x${wrap.clientHeight}`) || null
  }

  let nextNode = null
  let prevNode = null
  if (status === 'ready' && pages.length && !fallback) {
    if (pageIndex < pages.length - 1) nextNode = () => pageNode(pages[pageIndex + 1].html)
    else if (chapterIndex < chapters.length - 1) {
      const adj = cachedPages(chapterIndex + 1)
      nextNode = () => (adj && adj.length ? pageNode(adj[0].html) : placeholderNode(chapterIndex + 1))
    }
    if (pageIndex > 0) prevNode = () => pageNode(pages[pageIndex - 1].html)
    else if (chapterIndex > 0) {
      const adj = cachedPages(chapterIndex - 1)
      prevNode = () => (adj && adj.length ? pageNode(adj[adj.length - 1].html) : placeholderNode(chapterIndex - 1))
    }
  }
  void adjacentTick // re-render trigger for cached neighbour pages

  const pagesLeft = Math.max(0, pages.length - 1 - pageIndex)
  const rootStyle = {
    '--ss-font-size': `${fontSize}px`,
    '--ss-pad-x': `${PAD_X}px`,
    '--ss-pad-top': `${PAD_TOP}px`,
    '--ss-pad-bottom': `${PAD_BOTTOM}px`,
  }

  return (
    <div className={`ss-reader ss-theme-${theme}`} style={rootStyle} role="dialog" aria-label={`Reading ${title}`}>
      <header className={`ss-reader-chrome${chrome ? '' : ' ss-hidden'}`}>
        <button type="button" className="ss-icon-btn" aria-label="Close reader" onClick={onClose}>←</button>
        <div className="ss-reader-heading">
          <div className="ss-reader-title">{title}</div>
          {chapter && <div className="ss-reader-chapter">{chapter.title}</div>}
        </div>
        {readAlong && typeof readAlong === 'object' && readAlong.onOpen && (
          <button type="button" className="ss-text-btn" onClick={readAlong.onOpen}>
            {readAlong.label || 'Read along'}
          </button>
        )}
        {React.isValidElement(readAlong) && readAlong}
        <button type="button" className="ss-text-btn" aria-label="Listen (neural TTS)"
          onClick={() => { setListen((v) => !v); setAsk(false) }}>Listen</button>
        <button type="button" className="ss-text-btn" aria-label="Ask AI"
          onClick={() => { setAsk((v) => !v); setListen(false) }}>Ask</button>
        <button
          type="button" className="ss-icon-btn" aria-label="Chapters"
          onClick={() => { setDrawer((v) => !v); setSettings(false) }}
        >☰</button>
        <button
          type="button" className="ss-icon-btn ss-aa" aria-label="Reader settings"
          onClick={() => { setSettings((v) => !v); setDrawer(false) }}
        >Aa</button>
      </header>

      {settings && (
        <div className="ss-reader-settings">
          <div className="ss-theme-row" role="radiogroup" aria-label="Reader theme">
            {THEMES.map((t) => (
              <button
                key={t} type="button" role="radio" aria-checked={theme === t}
                className={`ss-swatch ss-swatch-${t}${theme === t ? ' ss-selected' : ''}`}
                onClick={() => setTheme(t)}
              >{t === 'black' ? 'Black' : t === 'white' ? 'White' : 'Sepia'}</button>
            ))}
          </div>
          <div className="ss-font-row">
            <button
              type="button" className="ss-text-btn" aria-label="Smaller text"
              disabled={fontSize <= FONT_MIN}
              onClick={() => setFontSize((f) => Math.max(FONT_MIN, f - 1))}
            >A−</button>
            <span className="ss-font-size">{fontSize}px</span>
            <button
              type="button" className="ss-text-btn" aria-label="Larger text"
              disabled={fontSize >= FONT_MAX}
              onClick={() => setFontSize((f) => Math.min(FONT_MAX, f + 1))}
            >A+</button>
          </div>
        </div>
      )}

      <div className="ss-reader-stagewrap" ref={stageWrapRef}>
        {status === 'loading' && <div className="ss-reader-status">Opening book…</div>}
        {status === 'error' && (
          <div className="ss-reader-status">
            <p>{error}</p>
            <button type="button" className="ss-text-btn" onClick={onClose}>Close</button>
          </div>
        )}
        {status === 'ready' && fallback && chapter && (
          <div
            className="ss-reader-scroll ss-page-inner"
            dangerouslySetInnerHTML={{ __html: chapter.html }}
            onClick={(e) => {
              if (e.target.closest && e.target.closest('a')) e.preventDefault()
            }}
          />
        )}
        {status === 'ready' && !fallback && pages.length > 0 && (
          <PageCurl
            page={() => pageNode(highlightHtml(pages[Math.min(pageIndex, pages.length - 1)].html))}
            nextPage={nextNode}
            prevPage={prevNode}
            onCommit={handleCommit}
            onCenterTap={() => setChrome((v) => !v)}
            theme={theme}
            command={command}
            disabled={drawer || settings}
          />
        )}
        {/* Hidden measurer: paginateChapterDom renders blocks in here.
            Sized/styled to match the visible page exactly. */}
        <div className="ss-reader-measurer" ref={measurerRef} aria-hidden="true" />
      </div>

      <footer className="ss-reader-footer">
        {fallback ? (
          <>
            <button
              type="button" className="ss-footer-btn" disabled={chapterIndex <= 0}
              onClick={() => goToChapter(chapterIndex - 1, 'last')}
            >← Prev chapter</button>
            <span>Chapter {chapterIndex + 1} of {chapters.length}</span>
            <button
              type="button" className="ss-footer-btn" disabled={chapterIndex >= chapters.length - 1}
              onClick={() => goToChapter(chapterIndex + 1, 0)}
            >Next chapter →</button>
          </>
        ) : (
          <>
            <span>{pagesLeft} {pagesLeft === 1 ? 'page' : 'pages'} left in chapter</span>
            <span>{Math.floor(percent)}%</span>
          </>
        )}
      </footer>

      {listen && chapter && (
        <TtsBar
          bookId={item.id}
          sentences={chapterSentences}
          currentSentence={ttsSentence}
          onSentence={(i) => {
            // Single source of truth for auto page-turn: here.
            // TtsBar used to ALSO fire onPageAdvance for the same
            // sentence — double advance, pages racing (device #51).
            setTtsSentence(i)
            const breaks = pageBreaksRef.current
            const cur = stateRef.current.pageIndex
            const pg = breaks.reduce((acc, b, idx) => (i >= b ? idx : acc), 0)
            if (pg !== cur && pg < (stateRef.current.pages?.length || 0)) {
              setCommand({ dir: pg > cur ? 1 : -1, nonce: Date.now() + Math.random() })
            }
          }}
          onClose={() => setListen(false)}
        />
      )}
      {ask && (
        <AskPanel
          item={item}
          chapterTitle={chapter ? chapter.title : ''}
          pageText={pages[pageIndex] ? (pages[pageIndex].text || '') : (chapter ? chapter.text : '')}
          selection={typeof window !== 'undefined' ? String(window.getSelection?.() || '') : ''}
          libraryItems={libraryItems || []}
          onClose={() => setAsk(false)}
        />
      )}
      {drawer && (
        <div className="ss-drawer-backdrop" onClick={() => setDrawer(false)}>
          <nav className="ss-drawer" aria-label="Chapters" onClick={(e) => e.stopPropagation()}>
            <div className="ss-drawer-title">{title}</div>
            {chapters.map((c, i) => (
              <button
                key={i} type="button"
                className={`ss-drawer-item${i === chapterIndex ? ' ss-current' : ''}`}
                aria-current={i === chapterIndex ? 'true' : undefined}
                onClick={() => goToChapter(i, 0)}
              >
                <span className="ss-drawer-item-title">{c.title || `Chapter ${i + 1}`}</span>
                {i === chapterIndex && <span className="ss-drawer-item-here">reading</span>}
              </button>
            ))}
          </nav>
        </div>
      )}
    </div>
  )
}
