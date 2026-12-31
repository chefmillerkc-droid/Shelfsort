// PdfReader — full-page PDF via lib/pdf (pdfjs-dist, worker bundled
// by Vite's ?url import in lib/pdf.js; no CDN).
//
// Props mirror ComicReader:
//   <PdfReader item blob initialPage onPosition onClose />
//   initialPage 0-based; onPosition({ pageIndex, pageCount, percent }).
//
// The current page is rendered to canvas at devicePixelRatio so text
// stays sharp, fitted to the stage. Rendering happens into an
// offscreen canvas first and is then blitted, so a fast page turn
// never shows a half-rendered page and a stale render finishing
// late can't overwrite the current one (generation guard). Only one
// page canvas exists at a time. Pinch/pan/swipe/tap gestures are the
// shared useZoomPan hook from ComicReader.jsx.
import { useCallback, useEffect, useRef, useState } from 'react'
import { loadPdf, loadPdfStreaming, renderPdfPage } from '../lib/pdf.js'
import { pageTurnHaptic } from '../lib/haptics.js'
import { useZoomPan } from './ComicReader.jsx'
import './comic.css'

function friendlyPdfError(err) {
  const msg = String(err?.message || err || '')
  if (err?.name === 'PasswordException' || /password|encrypt/i.test(msg)) {
    return {
      title: 'This PDF is password-protected',
      detail: 'Password-protected PDFs can’t be opened in ShelfSort. Remove the password and try again.',
    }
  }
  if (/invalid pdf|missing pdf|unexpected response/i.test(msg)) {
    return {
      title: 'This file isn’t a readable PDF',
      detail: 'It may be damaged, incomplete, or not really a PDF.',
    }
  }
  return {
    title: 'Couldn’t open this PDF',
    detail: `The file may be damaged or incomplete. (${msg || 'unknown error'})`,
  }
}

export default function PdfReader({ item, blob, stream, initialPage = 0, onPosition, onClose }) {
  const title = item?.title || item?.name || 'PDF'
  const [status, setStatus] = useState('loading') // loading | ready | error
  const [error, setError] = useState(null)
  const [pageCount, setPageCount] = useState(0)
  const [page, setPage] = useState(0)
  const [chrome, setChrome] = useState(true)
  const [renderedPage, setRenderedPage] = useState(-1)
  const [resizeTick, setResizeTick] = useState(0)
  const [landscape, setLandscape] = useState(() => window.innerWidth > window.innerHeight)

  const docRef = useRef(null)
  const canvasRef = useRef(null)
  const canvas2Ref = useRef(null)
  const pageRef = useRef(0)
  pageRef.current = page
  const genRef = useRef(0)
  // Two-page spread in landscape: cover alone, then pairs (1-2, 3-4...).
  const spread = landscape && pageCount > 1
  const spreadRef = useRef(false)
  spreadRef.current = spread
  const leftPage = spread ? (page === 0 ? 0 : page % 2 === 1 ? page : page - 1) : page
  const rightPage = spread && leftPage > 0 && leftPage + 1 < pageCount ? leftPage + 1 : -1

  // Open the document once per file; destroy it on unmount/change so
  // pdf.js frees its worker-side page cache.
  useEffect(() => {
    const gen = ++genRef.current
    let cancelled = false
    setStatus('loading')
    setError(null)
    setRenderedPage(-1)
    ;(async () => {
      try {
        let doc
        if (stream?.size && stream?.rangeFetch) {
          doc = await loadPdfStreaming(stream.size, stream.rangeFetch)
        } else {
          if (!blob) throw new Error('No file data')
          const buffer = await blob.arrayBuffer()
          if (cancelled) return
          doc = await loadPdf(buffer)
        }
        if (cancelled || gen !== genRef.current) {
          doc.destroy?.().catch(() => {})
          return
        }
        docRef.current = doc
        const start = Math.min(Math.max(0, initialPage | 0), doc.numPages - 1)
        setPageCount(doc.numPages)
        setPage(start)
        pageRef.current = start
        setStatus('ready')
      } catch (err) {
        if (!cancelled && gen === genRef.current) {
          setError(friendlyPdfError(err))
          setStatus('error')
        }
      }
    })()
    return () => {
      cancelled = true
      if (docRef.current) {
        docRef.current.destroy?.().catch(() => {})
        docRef.current = null
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blob, item?.id])

  const goTo = useCallback((next, { haptic = false } = {}) => {
    const clamped = Math.min(Math.max(0, next), Math.max(0, pageCount - 1))
    if (clamped !== pageRef.current && haptic) pageTurnHaptic()
    setPage(clamped)
  }, [pageCount])

  const { transform, handlers, stageRef } = useZoomPan({
    onNext: () => goTo(pageRef.current + (spreadRef.current && pageRef.current > 0 ? 2 : 1), { haptic: true }),
    onPrev: () => goTo(pageRef.current - (spreadRef.current && pageRef.current > 1 ? 2 : 1), { haptic: true }),
    onCenterTap: () => setChrome((c) => !c),
    resetKey: page,
  })

  // Re-render at the new fit size on rotation/resize (debounced).
  useEffect(() => {
    let timer = null
    const onResize = () => {
      clearTimeout(timer)
      timer = setTimeout(() => { setLandscape(window.innerWidth > window.innerHeight); setResizeTick((n) => n + 1) }, 150)
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
    }
  }, [])

  // Render current page (1-based for pdf.js) fitted to the stage at
  // devicePixelRatio, via an offscreen canvas + blit.
  useEffect(() => {
    if (status !== 'ready' || !docRef.current || !canvasRef.current || !stageRef.current) return
    const gen = genRef.current
    const targetPage = page
    let alive = true
    ;(async () => {
      try {
        const doc = docRef.current
        const stage = stageRef.current.getBoundingClientRect()
        if (!stage.width || !stage.height) return
        const isSpread = stage.width > stage.height && doc.numPages > 1
        const left = isSpread ? (targetPage === 0 ? 0 : targetPage % 2 === 1 ? targetPage : targetPage - 1) : targetPage
        const right = isSpread && left > 0 && left + 1 < doc.numPages ? left + 1 : -1
        const dpr = Math.min(window.devicePixelRatio || 1, 3)
        const renderInto = async (pageIdx, canvas) => {
          if (!canvas) return
          if (pageIdx < 0) { canvas.style.display = 'none'; return }
          const pdfPage = await doc.getPage(pageIdx + 1)
          const base = pdfPage.getViewport({ scale: 1 })
          const availW = right >= 0 ? stage.width / 2 : stage.width
          const fit = Math.min(availW / base.width, stage.height / base.height)
          const off = document.createElement('canvas')
          await renderPdfPage(doc, pageIdx + 1, off, fit * dpr)
          if (!alive || gen !== genRef.current || pageRef.current !== targetPage) return
          canvas.width = off.width
          canvas.height = off.height
          canvas.style.display = 'block'
          canvas.style.width = `${Math.floor(base.width * fit)}px`
          canvas.style.height = `${Math.floor(base.height * fit)}px`
          canvas.getContext('2d').drawImage(off, 0, 0)
        }
        await renderInto(left, canvasRef.current)
        await renderInto(right, canvas2Ref.current)
        if (!alive || gen !== genRef.current || pageRef.current !== targetPage) return
        setRenderedPage(targetPage)
      } catch (err) {
        if (alive && gen === genRef.current) {
          setError(friendlyPdfError(err))
          setStatus('error')
        }
      }
    })()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, page, resizeTick, landscape])

  useEffect(() => {
    if (status === 'ready') onPosition?.({ pageIndex: page, pageCount, percent: pageCount ? (page + 1) / pageCount : 0 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, page, pageCount])

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.()
      else if (e.key === 'ArrowRight' || e.key === ' ') goTo(pageRef.current + 1, { haptic: true })
      else if (e.key === 'ArrowLeft') goTo(pageRef.current - 1, { haptic: true })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [goTo, onClose])

  const pageLoading = status === 'ready' && renderedPage !== page

  return (
    <div className="cr-reader" role="dialog" aria-label={title}>
      <div className="cr-stage" ref={stageRef} {...handlers}>
        <div
          className="cr-page-wrap"
          style={{
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
            visibility: renderedPage >= 0 ? 'visible' : 'hidden',
          }}
        >
          <canvas ref={canvasRef} className="cr-page-canvas" aria-label={`Page ${leftPage + 1} of ${pageCount}`} />
          <canvas ref={canvas2Ref} className="cr-page-canvas" style={{ display: 'none' }} aria-hidden="true" />
        </div>
        {status === 'loading' && (
          <div className="cr-message">
            <div className="cr-spinner" />
            <h2>Opening PDF…</h2>
          </div>
        )}
        {status === 'error' && error && (
          <div className="cr-message">
            <h2>{error.title}</h2>
            <p>{error.detail}</p>
            <button type="button" className="cr-btn" onClick={() => onClose?.()}>Back to library</button>
          </div>
        )}
        {pageLoading && <div className="cr-page-loading">Rendering page {page + 1}…</div>}
      </div>

      <div className={`cr-chrome cr-chrome-top${chrome ? '' : ' cr-chrome-hidden'}`}>
        <button type="button" className="cr-btn" aria-label="Close" onClick={() => onClose?.()}>←</button>
        <div className="cr-title">{title}</div>
      </div>
      <div className={`cr-chrome cr-chrome-bottom${chrome ? '' : ' cr-chrome-hidden'}`}>
        <button
          type="button" className="cr-btn" aria-label="Previous page"
          disabled={page <= 0} onClick={() => goTo(page - (spread && page > 1 ? 2 : 1), { haptic: true })}
        >‹</button>
        <div className="cr-indicator" aria-live="polite">
          <span className="cr-accent">{pageCount ? (rightPage >= 0 ? `${leftPage + 1}–${rightPage + 1}` : leftPage + 1) : 0}</span> / {pageCount}
        </div>
        <button
          type="button" className="cr-btn" aria-label="Next page"
          disabled={page >= pageCount - 1} onClick={() => goTo(page + (spread && page > 0 ? 2 : 1), { haptic: true })}
        >›</button>
      </div>
    </div>
  )
}
