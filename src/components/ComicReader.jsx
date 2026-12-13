// ComicReader — CBZ/CBR (also CBT/CB7 via lib/comic) page-by-page.
//
// Props: <ComicReader item blob initialPage onPosition onClose />
//   item        catalog item ({ name, title, format, ... }); name's
//               extension picks the parser, format is the fallback.
//   blob        the downloaded archive as a Blob.
//   initialPage 0-based page index to open at (clamped).
//   onPosition  called with { pageIndex, pageCount, percent } on
//               open and on every page change.
//   onClose     back/Escape.
//
// Memory discipline (Casey's bug: comics wouldn't load; Spawn
// volumes are 250-430MB, Hellblazer ~500MB): the archive is parsed
// for its page INDEX only, then only the current page ±1 are ever
// extracted to object URLs; URLs outside that window are revoked.
// The whole archive is never extracted. One honest caveat: the
// existing lib/comic API takes the archive as a single ArrayBuffer
// and getComicPageBlob re-opens the archive per page, so the
// compressed bytes sit in RAM once and each CBR page turn re-opens
// the libarchive worker (measured in tests/comic.test.mjs against a
// real 287MB Spawn CBR). A streaming/range API in lib/comic would be
// the fix if on-phone turns feel slow; this component already asks
// for one page at a time, so it would not need to change.
//
// CBR bundling: lib/comic lazy-imports libarchive.js with Vite's
// `?worker` suffix, so the worker chunk + .wasm are bundled from
// node_modules at build time — no committed binaries, no CDN.
import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { parseComic, getComicPageBlob } from '../lib/comic.js'
import { pageTurnHaptic } from '../lib/haptics.js'
import './comic.css'

// ---------------------------------------------------------------------
// Shared pinch/pan/swipe/tap gesture hook (also used by PdfReader).
//
// - 1 finger, unzoomed: horizontal swipe turns the page (with a
//   resisted drag following the finger; snap-back if not committed).
// - Tap left/right edge: prev/next, immediately (no double-tap delay
//   on the edges — page turns must feel instant).
// - Tap centre: onCenterTap (chrome toggle), delayed 320ms so a
//   double-tap can win; double-tap centre toggles 1x <-> 2.5x zoom
//   anchored at the tap point.
// - 2 fingers: pinch zoom (1x-5x) + pan. 1 finger while zoomed: pan.
// - Wheel (desktop): zoom. Transform resets when resetKey changes
//   (page change), so every page opens full-page-fit.
export function useZoomPan({ onNext, onPrev, onCenterTap, resetKey }) {
  const [transform, setTransform] = useState({ scale: 1, x: 0, y: 0 })
  const tRef = useRef(transform)
  const stageRef = useRef(null)
  const pointers = useRef(new Map())
  const gesture = useRef(null)
  const lastCenterTap = useRef(0)
  const centerTimer = useRef(null)
  const cbRef = useRef({ onNext, onPrev, onCenterTap })
  cbRef.current = { onNext, onPrev, onCenterTap }

  const apply = useCallback((next, rect) => {
    const scale = Math.min(5, Math.max(1, next.scale))
    let { x, y } = next
    if (scale <= 1.001) { x = 0; y = 0 }
    else if (rect) {
      const maxX = ((scale - 1) * rect.width) / 2
      const maxY = ((scale - 1) * rect.height) / 2
      x = Math.min(maxX, Math.max(-maxX, x))
      y = Math.min(maxY, Math.max(-maxY, y))
    }
    const t = { scale, x, y }
    tRef.current = t
    setTransform(t)
  }, [])

  const reset = useCallback(() => apply({ scale: 1, x: 0, y: 0 }), [apply])
  useEffect(() => { reset() }, [resetKey, reset])
  useEffect(() => () => clearTimeout(centerTimer.current), [])

  // Non-passive wheel for desktop zoom testing.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return undefined
    const onWheel = (e) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const t = tRef.current
      const scale = Math.min(5, Math.max(1, t.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15)))
      const px = e.clientX - (rect.left + rect.width / 2)
      const py = e.clientY - (rect.top + rect.height / 2)
      const k = scale / t.scale
      apply({ scale, x: px - (px - t.x) * k, y: py - (py - t.y) * k }, rect)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [apply])

  const handlers = {
    onPointerDown(e) {
      e.currentTarget.setPointerCapture?.(e.pointerId)
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      const pts = [...pointers.current.values()]
      if (pts.length === 2) {
        clearTimeout(centerTimer.current)
        gesture.current = {
          pinched: true,
          dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
          mid: { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 },
          scale0: tRef.current.scale,
          x0: tRef.current.x,
          y0: tRef.current.y,
        }
      } else if (pts.length === 1) {
        gesture.current = {
          pinched: false,
          startX: e.clientX, startY: e.clientY,
          lastX: e.clientX, lastY: e.clientY,
          startT: performance.now(),
        }
      }
    },
    onPointerMove(e) {
      if (!pointers.current.has(e.pointerId) || !gesture.current) return
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      const rect = e.currentTarget.getBoundingClientRect()
      const g = gesture.current
      const pts = [...pointers.current.values()]
      if (g.pinched && pts.length === 2) {
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)
        const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 }
        apply({
          scale: g.scale0 * (dist / Math.max(1, g.dist)),
          x: g.x0 + (mid.x - g.mid.x),
          y: g.y0 + (mid.y - g.mid.y),
        }, rect)
      } else if (!g.pinched && pts.length === 1) {
        const t = tRef.current
        if (t.scale > 1.001) {
          apply({ scale: t.scale, x: t.x + (e.clientX - g.lastX), y: t.y + (e.clientY - g.lastY) }, rect)
        } else {
          // Resisted drag so the page follows the finger a little.
          const dx = e.clientX - g.startX
          const dy = e.clientY - g.startY
          if (Math.abs(dx) > Math.abs(dy)) {
            const drag = { scale: 1, x: dx * 0.35, y: 0 }
            tRef.current = drag
            setTransform(drag)
          }
        }
        g.lastX = e.clientX
        g.lastY = e.clientY
      }
    },
    onPointerUp(e) { finishPointer(e, false) },
    onPointerCancel(e) { finishPointer(e, true) },
  }

  function finishPointer(e, cancelled) {
    const g = gesture.current
    pointers.current.delete(e.pointerId)
    if (!g) return
    if (g.pinched) {
      if (pointers.current.size === 0) {
        gesture.current = null
        if (tRef.current.scale < 1.05) reset()
      }
      return
    }
    if (pointers.current.size > 0) return
    gesture.current = null
    const rect = e.currentTarget.getBoundingClientRect()
    const dx = e.clientX - g.startX
    const dy = e.clientY - g.startY
    const dur = performance.now() - g.startT
    const zoomed = tRef.current.scale > 1.001
    if (!cancelled && !zoomed && Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      reset()
      if (dx < 0) cbRef.current.onNext?.()
      else cbRef.current.onPrev?.()
      return
    }
    if (!cancelled && Math.hypot(dx, dy) < 10 && dur < 350) {
      const relX = (e.clientX - rect.left) / rect.width
      if (!zoomed && relX < 0.3) { cbRef.current.onPrev?.(); return }
      if (!zoomed && relX > 0.7) { cbRef.current.onNext?.(); return }
      // Centre (or anywhere while zoomed): double-tap zoom, else chrome.
      const now = performance.now()
      if (now - lastCenterTap.current < 320) {
        clearTimeout(centerTimer.current)
        lastCenterTap.current = 0
        if (zoomed) reset()
        else {
          const px = e.clientX - (rect.left + rect.width / 2)
          const py = e.clientY - (rect.top + rect.height / 2)
          apply({ scale: 2.5, x: px * (1 - 2.5), y: py * (1 - 2.5) }, rect)
        }
      } else {
        lastCenterTap.current = now
        clearTimeout(centerTimer.current)
        centerTimer.current = setTimeout(() => cbRef.current.onCenterTap?.(), 320)
      }
      return
    }
    if (!zoomed) reset() // snap back an uncommitted drag
  }

  return { transform, handlers, stageRef, reset }
}

export function friendlyComicError(err, filename) {
  const msg = String(err?.message || err || '')
  if (/encrypt|password/i.test(msg)) {
    return {
      title: 'This comic is password-protected',
      detail: 'Encrypted archives can’t be opened in ShelfSort. Remove the password from the file and try again.',
    }
  }
  if (/unsupported/i.test(msg)) {
    return {
      title: 'Unsupported comic format',
      detail: `${filename} isn’t a CBZ, CBR, CBT or CB7 archive ShelfSort can open.`,
    }
  }
  if (/no images/i.test(msg)) {
    return {
      title: 'No pages found',
      detail: 'This archive doesn’t contain any page images (JPG, PNG, WebP…). It may be incomplete or not really a comic.',
    }
  }
  return {
    title: 'Couldn’t open this comic',
    detail: `The archive may be damaged or incomplete. (${msg || 'unknown error'})`,
  }
}

export default function ComicReader({ item, blob, initialPage = 0, onPosition, onClose }) {
  const filename = item?.name || `comic.${item?.format || 'cbz'}`
  const title = item?.title || item?.name || 'Comic'
  const [status, setStatus] = useState('loading') // loading | ready | error
  const [error, setError] = useState(null)
  const [pageNames, setPageNames] = useState([])
  const [page, setPage] = useState(0)
  const [chrome, setChrome] = useState(true)
  const [, force] = useReducer((n) => n + 1, 0)

  const bufferRef = useRef(null)
  const cacheRef = useRef(new Map()) // index -> object URL (current ±1 only)
  const inflightRef = useRef(new Set())
  const pageRef = useRef(0)
  pageRef.current = page
  const genRef = useRef(0)

  const pageCount = pageNames.length

  const pruneCache = useCallback(() => {
    const keep = new Set([pageRef.current - 1, pageRef.current, pageRef.current + 1])
    for (const [idx, url] of cacheRef.current) {
      if (!keep.has(idx)) {
        URL.revokeObjectURL(url)
        cacheRef.current.delete(idx)
      }
    }
  }, [])

  const ensurePage = useCallback(async (idx, names) => {
    if (idx < 0 || idx >= names.length) return
    if (cacheRef.current.has(idx) || inflightRef.current.has(idx)) return
    const gen = genRef.current
    inflightRef.current.add(idx)
    try {
      const pageBlob = await getComicPageBlob(bufferRef.current, names[idx], filename)
      if (gen !== genRef.current) return
      cacheRef.current.set(idx, URL.createObjectURL(pageBlob))
      pruneCache()
      force()
    } catch (err) {
      if (gen === genRef.current && idx === pageRef.current) {
        setError(friendlyComicError(err, filename))
        setStatus('error')
      }
      // Neighbour prefetch failures are silent; turning to that page
      // retries and surfaces the error then.
    } finally {
      inflightRef.current.delete(idx)
    }
  }, [filename, pruneCache])

  // Open: index the archive, jump to initialPage.
  useEffect(() => {
    const gen = ++genRef.current
    let cancelled = false
    setStatus('loading')
    setError(null)
    ;(async () => {
      try {
        if (!blob) throw new Error('No file data')
        const buffer = await blob.arrayBuffer()
        if (cancelled) return
        bufferRef.current = buffer
        const meta = await parseComic(buffer, filename)
        if (cancelled || gen !== genRef.current) return
        const start = Math.min(Math.max(0, initialPage | 0), meta.pageNames.length - 1)
        setPageNames(meta.pageNames)
        setPage(start)
        pageRef.current = start
        setStatus('ready')
      } catch (err) {
        if (!cancelled && gen === genRef.current) {
          setError(friendlyComicError(err, filename))
          setStatus('error')
        }
      }
    })()
    return () => { cancelled = true }
    // Reopen only for a different file, not on callback identity churn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blob, item?.id, filename])

  // Extract current page, then prefetch neighbours sequentially
  // (one extraction at a time keeps peak memory at ~1 page).
  useEffect(() => {
    if (status !== 'ready') return
    pruneCache()
    let alive = true
    ;(async () => {
      await ensurePage(page, pageNames)
      if (!alive) return
      await ensurePage(page + 1, pageNames)
      if (!alive) return
      await ensurePage(page - 1, pageNames)
    })()
    return () => { alive = false }
  }, [status, page, pageNames, ensurePage, pruneCache])

  useEffect(() => {
    if (status === 'ready') onPosition?.({ pageIndex: page, pageCount, percent: pageCount ? (page + 1) / pageCount : 0 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, page, pageCount])

  // Revoke every URL and drop the archive buffer on unmount.
  useEffect(() => () => {
    genRef.current++
    for (const url of cacheRef.current.values()) URL.revokeObjectURL(url)
    cacheRef.current.clear()
    bufferRef.current = null
  }, [])

  const goTo = useCallback((next, { haptic = false } = {}) => {
    const clamped = Math.min(Math.max(0, next), Math.max(0, pageCount - 1))
    if (clamped !== pageRef.current && haptic) pageTurnHaptic()
    setPage(clamped)
  }, [pageCount])

  const { transform, handlers, stageRef } = useZoomPan({
    onNext: () => goTo(pageRef.current + 1, { haptic: true }),
    onPrev: () => goTo(pageRef.current - 1, { haptic: true }),
    onCenterTap: () => setChrome((c) => !c),
    resetKey: page,
  })

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.()
      else if (e.key === 'ArrowRight' || e.key === ' ') goTo(pageRef.current + 1, { haptic: true })
      else if (e.key === 'ArrowLeft') goTo(pageRef.current - 1, { haptic: true })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [goTo, onClose])

  const currentUrl = cacheRef.current.get(page)

  return (
    <div className="cr-reader" role="dialog" aria-label={title}>
      <div className="cr-stage" ref={stageRef} {...handlers}>
        {status === 'ready' && currentUrl && (
          <div
            className="cr-page-wrap"
            style={{ transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})` }}
          >
            <img className="cr-page-img" src={currentUrl} alt={`Page ${page + 1} of ${pageCount}`} draggable={false} />
          </div>
        )}
        {status === 'ready' && !currentUrl && (
          <div className="cr-message">
            <div className="cr-spinner" />
            <p>Extracting page {page + 1}…</p>
          </div>
        )}
        {status === 'loading' && (
          <div className="cr-message">
            <div className="cr-spinner" />
            <h2>Opening comic…</h2>
            <p>Indexing pages — large volumes can take a few seconds.</p>
          </div>
        )}
        {status === 'error' && error && (
          <div className="cr-message">
            <h2>{error.title}</h2>
            <p>{error.detail}</p>
            <button type="button" className="cr-btn" onClick={() => onClose?.()}>Back to library</button>
          </div>
        )}
      </div>

      <div className={`cr-chrome cr-chrome-top${chrome ? '' : ' cr-chrome-hidden'}`}>
        <button type="button" className="cr-btn" aria-label="Close" onClick={() => onClose?.()}>←</button>
        <div className="cr-title">{title}</div>
      </div>
      <div className={`cr-chrome cr-chrome-bottom${chrome ? '' : ' cr-chrome-hidden'}`}>
        <button
          type="button" className="cr-btn" aria-label="Previous page"
          disabled={page <= 0} onClick={() => goTo(page - 1, { haptic: true })}
        >‹</button>
        <div className="cr-indicator" aria-live="polite">
          <span className="cr-accent">{pageCount ? page + 1 : 0}</span> / {pageCount}
        </div>
        <button
          type="button" className="cr-btn" aria-label="Next page"
          disabled={page >= pageCount - 1} onClick={() => goTo(page + 1, { haptic: true })}
        >›</button>
      </div>
    </div>
  )
}
