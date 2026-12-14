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
// for its page INDEX only, then only a window around the current
// page (2 behind, 6 ahead — widened 2026-12-14 after Casey hit the
// extraction spinner tapping through fast) is extracted to object
// URLs; URLs outside that window are revoked.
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
import { detectPanels, panelTransform } from '../lib/panels.js'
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
export function useZoomPan({ onNext, onPrev, onCenterTap, resetKey, locked = false, onZoomGesture }) {
  const [transform, setTransform] = useState({ scale: 1, x: 0, y: 0 })
  const tRef = useRef(transform)
  const stageRef = useRef(null)
  const pointers = useRef(new Map())
  const gesture = useRef(null)
  const lastCenterTap = useRef(0)
  const centerTimer = useRef(null)
  const cbRef = useRef({ onNext, onPrev, onCenterTap, onZoomGesture, locked })
  cbRef.current = { onNext, onPrev, onCenterTap, onZoomGesture, locked }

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
  // Guided view drives the transform itself (panel fit can need a
  // larger pan offset than the pinch clamp allows), so it gets an
  // unclamped setter; `locked` stops gestures fighting it.
  const applyExternal = useCallback((next) => {
    const t = { scale: Math.min(5, Math.max(0.5, next.scale)), x: next.x, y: next.y }
    tRef.current = t
    setTransform(t)
  }, [])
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
        if (cbRef.current.locked) {
          gesture.current = { pinched: true, lockedPinch: true }
          cbRef.current.onZoomGesture?.()
          return
        }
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
      if (g.pinched && g.lockedPinch) return
      if (g.pinched && pts.length === 2) {
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)
        const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 }
        apply({
          scale: g.scale0 * (dist / Math.max(1, g.dist)),
          x: g.x0 + (mid.x - g.mid.x),
          y: g.y0 + (mid.y - g.mid.y),
        }, rect)
      } else if (!g.pinched && pts.length === 1) {
        if (cbRef.current.locked) { g.lastX = e.clientX; g.lastY = e.clientY; return }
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
    const locked = cbRef.current.locked
    if (!cancelled && (locked || !zoomed) && Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      if (!locked) reset()
      if (dx < 0) cbRef.current.onNext?.()
      else cbRef.current.onPrev?.()
      return
    }
    if (!cancelled && Math.hypot(dx, dy) < 10 && dur < 350) {
      const relX = (e.clientX - rect.left) / rect.width
      if ((locked || !zoomed) && relX < 0.3) { cbRef.current.onPrev?.(); return }
      if ((locked || !zoomed) && relX > 0.7) { cbRef.current.onNext?.(); return }
      // Centre (or anywhere while zoomed): double-tap zoom, else chrome.
      const now = performance.now()
      if (now - lastCenterTap.current < 320) {
        clearTimeout(centerTimer.current)
        lastCenterTap.current = 0
        if (locked) cbRef.current.onZoomGesture?.()
        else if (zoomed) reset()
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
    if (!zoomed && !locked) reset() // snap back an uncommitted drag
  }

  return { transform, handlers, stageRef, reset, applyExternal }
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
  const [guided, setGuided] = useState(false)
  const [panelIdx, setPanelIdx] = useState(0)
  const [imgInfo, setImgInfo] = useState(null) // { page, width, height }
  const [stageSize, setStageSize] = useState(null)
  const [panning, setPanning] = useState(false)
  const [, force] = useReducer((n) => n + 1, 0)

  const bufferRef = useRef(null)
  const cacheRef = useRef(new Map()) // index -> object URL (window: -2..+6)
  const panelsRef = useRef(new Map()) // index -> detected panel rects
  const detectingRef = useRef(new Set())
  const pendingLastRef = useRef(false) // prev-page jump wants last panel
  const inflightRef = useRef(new Set())
  const pageRef = useRef(0)
  pageRef.current = page
  const genRef = useRef(0)

  const pageCount = pageNames.length

  const pruneCache = useCallback(() => {
    for (const [idx, url] of cacheRef.current) {
      if (idx < pageRef.current - 2 || idx > pageRef.current + 6) {
        URL.revokeObjectURL(url)
        cacheRef.current.delete(idx)
      }
    }
  }, [])

  const ensurePage = useCallback(async (idx, names) => {
    if (idx < 0 || idx >= names.length) return
    if (cacheRef.current.has(idx) || inflightRef.current.has(idx)) return
    if (idx < pageRef.current - 2 || idx > pageRef.current + 6) return // stale prefetch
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
      // Current first, then ahead (reading direction), then behind.
      // Sequential: one extraction at a time, background ones never
      // block the current page (it is awaited first).
      for (const off of [0, 1, -1, 2, 3, 4, 5, 6, -2]) {
        if (!alive) return
        await ensurePage(page + off, pageNames)
      }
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

  // Guided view: next/prev step panel-by-panel, crossing page
  // boundaries at the ends. Panel rects are detected per page and
  // cached; a page whose detection fell back to one full-page rect
  // simply turns like normal.
  const guidedRef = useRef(false)
  guidedRef.current = guided
  const panelRef = useRef(0)
  panelRef.current = panelIdx

  const navNext = useCallback(() => {
    if (guidedRef.current) {
      const panels = panelsRef.current.get(pageRef.current)
      if (panels && panelRef.current < panels.length - 1) {
        pageTurnHaptic()
        setPanelIdx(panelRef.current + 1)
        return
      }
      setPanelIdx(0)
    }
    goTo(pageRef.current + 1, { haptic: true })
  }, [goTo])

  const navPrev = useCallback(() => {
    if (guidedRef.current) {
      if (panelRef.current > 0) {
        pageTurnHaptic()
        setPanelIdx(panelRef.current - 1)
        return
      }
      if (pageRef.current > 0) {
        const prev = panelsRef.current.get(pageRef.current - 1)
        if (prev) setPanelIdx(prev.length - 1)
        else { pendingLastRef.current = true; setPanelIdx(0) }
      }
    }
    goTo(pageRef.current - 1, { haptic: true })
  }, [goTo])

  const { transform, handlers, stageRef, reset, applyExternal } = useZoomPan({
    onNext: navNext,
    onPrev: navPrev,
    onCenterTap: () => setChrome((c) => !c),
    resetKey: page,
    locked: guided,
    // Pinch / double-tap in guided view exits to full page.
    onZoomGesture: () => { setGuided(false); reset() },
  })

  const toggleGuided = useCallback(() => {
    setGuided((g) => {
      if (!g) setPanelIdx(0)
      else reset()
      return !g
    })
  }, [reset])

  // Stage size for panel-fit math.
  useEffect(() => {
    const el = stageRef.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect()
      setStageSize({ width: r.width, height: r.height })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [stageRef])

  const currentUrlEarly = cacheRef.current.get(page)

  // Detect panels for the current page (guided only, cached).
  useEffect(() => {
    if (!guided || status !== 'ready' || !currentUrlEarly) return
    if (panelsRef.current.has(page) || detectingRef.current.has(page)) return
    detectingRef.current.add(page)
    const img = new Image()
    img.onload = () => {
      try {
        const scale = Math.min(1, 640 / img.naturalWidth)
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height)
        panelsRef.current.set(page, detectPanels(pixels))
      } catch {
        panelsRef.current.set(page, [{ x: 0, y: 0, w: 1, h: 1 }])
      }
      detectingRef.current.delete(page)
      if (pendingLastRef.current && pageRef.current === page) {
        pendingLastRef.current = false
        setPanelIdx(panelsRef.current.get(page).length - 1)
      }
      force()
    }
    img.onerror = () => {
      detectingRef.current.delete(page)
      panelsRef.current.set(page, [{ x: 0, y: 0, w: 1, h: 1 }])
      force()
    }
    img.src = currentUrlEarly
  }, [guided, status, page, currentUrlEarly])

  const panels = guided ? panelsRef.current.get(page) : null
  const panel = panels ? panels[Math.min(panelIdx, panels.length - 1)] : null

  // Drive the transform to the current panel: frame+zoom, then a
  // slow left->right pan across wide panels (crop reveals as it
  // moves). Tap/swipe advance cancels via effect cleanup.
  useEffect(() => {
    if (!guided || !panel || !stageSize || !imgInfo || imgInfo.page !== page) return undefined
    const t = panelTransform(panel, stageSize, imgInfo)
    applyExternal(t)
    setPanning(false)
    if (!t.pan) return undefined
    if (typeof window !== 'undefined'
      && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return undefined
    let raf = 0
    let endTimer = 0
    // Let the 0.45s frame-zoom settle, then hold at the panel's
    // left edge so the first balloons read at rest before the
    // slow reading-pace pan begins.
    const timer = setTimeout(() => {
      setPanning(true)
      const start = performance.now()
      const step = (now) => {
        const k = Math.min(1, (now - start) / t.pan.durationMs)
        const eased = k < 0.5 ? 2 * k * k : 1 - ((-2 * k + 2) ** 2) / 2
        applyExternal({ scale: t.scale, x: t.pan.fromX + (t.pan.toX - t.pan.fromX) * eased, y: t.y })
        if (k < 1) raf = requestAnimationFrame(step)
        else {
          // Hold at the right edge before settling (tap still
          // advances instantly via effect cleanup).
          endTimer = setTimeout(() => setPanning(false), t.pan.holdEndMs || 0)
        }
      }
      raf = requestAnimationFrame(step)
    }, 500 + (t.pan.holdStartMs || 0))
    return () => {
      clearTimeout(timer); clearTimeout(endTimer)
      cancelAnimationFrame(raf); setPanning(false)
    }
  }, [guided, panel, stageSize, imgInfo, page, applyExternal])

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.()
      else if (e.key === 'ArrowRight' || e.key === ' ') navNext()
      else if (e.key === 'ArrowLeft') navPrev()
      else if (e.key === 'g' || e.key === 'G') toggleGuided()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navNext, navPrev, toggleGuided, onClose])

  const currentUrl = cacheRef.current.get(page)

  // Dim-everything-but-the-panel overlay, in stage coordinates.
  let focusStyle = null
  if (guided && panel && panels.length > 1 && stageSize && imgInfo && imgInfo.page === page) {
    const t = panelTransform(panel, stageSize, imgInfo)
    const px = (stageSize.width - t.dw) / 2 + panel.x * t.dw
    const py = (stageSize.height - t.dh) / 2 + panel.y * t.dh
    // Follow the live transform so the dim overlay tracks the pan.
    focusStyle = {
      left: stageSize.width / 2 + (px - stageSize.width / 2) * transform.scale + transform.x,
      top: stageSize.height / 2 + (py - stageSize.height / 2) * transform.scale + transform.y,
      width: panel.w * t.dw * transform.scale,
      height: panel.h * t.dh * transform.scale,
    }
  }

  return (
    <div className="cr-reader" role="dialog" aria-label={title}>
      <div className="cr-stage" ref={stageRef} {...handlers}>
        {status === 'ready' && currentUrl && (
          <div
            className={`cr-page-wrap${guided ? ' cr-guided' : ''}${panning ? ' cr-panning' : ''}`}
            style={{ transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})` }}
          >
            <img
              className="cr-page-img" src={currentUrl} alt={`Page ${page + 1} of ${pageCount}`}
              draggable={false}
              onLoad={(e) => setImgInfo({
                page, width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight,
              })}
            />
          </div>
        )}
        {focusStyle && <div className={`cr-panel-focus${panning ? ' cr-panning' : ''}`} style={focusStyle} />}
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
        <button
          type="button"
          className={`cr-btn${guided ? ' cr-btn-active' : ''}`}
          aria-label="Toggle panel-by-panel guided view"
          aria-pressed={guided}
          onClick={toggleGuided}
        >▦ Guided</button>
      </div>
      <div className={`cr-chrome cr-chrome-bottom${chrome ? '' : ' cr-chrome-hidden'}`}>
        <button
          type="button" className="cr-btn" aria-label={guided ? 'Previous panel' : 'Previous page'}
          disabled={page <= 0 && (!guided || panelIdx <= 0)} onClick={navPrev}
        >‹</button>
        <div className="cr-indicator" aria-live="polite">
          {guided && panels
            ? <>panel <span className="cr-accent">{Math.min(panelIdx, panels.length - 1) + 1}</span>/{panels.length} · {page + 1}/{pageCount}</>
            : <><span className="cr-accent">{pageCount ? page + 1 : 0}</span> / {pageCount}</>}
        </div>
        <button
          type="button" className="cr-btn" aria-label={guided ? 'Next panel' : 'Next page'}
          disabled={page >= pageCount - 1 && (!guided || !panels || panelIdx >= panels.length - 1)}
          onClick={navNext}
        >›</button>
      </div>
    </div>
  )
}
