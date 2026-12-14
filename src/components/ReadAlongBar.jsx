// ReadAlongBar.jsx — docked audiobook controls inside the EPUB
// Reader (combined read-along). The Reader stays open; this bar
// owns the player engine for the paired M4B and reports the EPUB
// chapter the audio is in, so Reader follows via its existing
// readAlong.chapterIndex prop. Chapter-level sync only.
// Props: <ReadAlongBar item blobOrUri epubChapters initialPosition
//          onPosition onEpubChapter onClose />
import React, { useEffect, useRef, useState } from 'react'
import { createPlayerEngine, formatTime, SPEEDS } from '../lib/playerEngine.js'
import './readalong.css'

export default function ReadAlongBar({
  item, blobOrUri, epubChapters, initialPosition = 0,
  onPosition, onEpubChapter, onClose,
}) {
  const engineRef = useRef(null)
  const [s, setS] = useState(null)
  const [scrub, setScrub] = useState(null)
  const cbRef = useRef({ onPosition, onEpubChapter })
  cbRef.current = { onPosition, onEpubChapter }
  const lastEpubRef = useRef(-2)

  useEffect(() => {
    const engine = createPlayerEngine({
      item, blobOrUri, epubChapters,
      initialPosition: typeof initialPosition === 'object' && initialPosition !== null
        ? (initialPosition.positionSec ?? initialPosition.position ?? 0) : initialPosition,
      onPosition: (pos, dur) => cbRef.current.onPosition?.(pos, dur),
    })
    engineRef.current = engine
    const unsub = engine.subscribe((snap) => {
      setS(snap)
      // Report initial chapter too (engine onChapterChange skips
      // the first), so opening read-along jumps the Reader to
      // where the audiobook left off.
      if (snap.epubChapterIndex >= 0 && snap.epubChapterIndex !== lastEpubRef.current) {
        lastEpubRef.current = snap.epubChapterIndex
        cbRef.current.onEpubChapter?.(snap.epubChapterIndex)
      }
    })
    return () => { unsub(); engine.destroy({ pause: true }); engineRef.current = null }
    // One engine per mounted bar; App remounts via key per pair.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const engine = () => engineRef.current
  const close = () => { engine()?.flushPosition(); onClose?.() }
  if (!s) return <div className="ss-rab"><span className="ss-rab-title">Loading audiobook…</span></div>
  const duration = s.duration || 0
  const shown = scrub !== null ? scrub : s.position
  const chapterLabel = s.chapter?.title
    || (s.chapters.length ? `Chapter ${s.chapterIndex + 1}` : s.title)

  return (
    <div className="ss-rab" role="region" aria-label="Read-along audiobook controls">
      <div className="ss-rab-row">
        <div className="ss-rab-meta">
          <span className="ss-rab-title">{chapterLabel}</span>
          <span className="ss-rab-sub">{formatTime(shown)} / {formatTime(duration)}</span>
        </div>
        <button type="button" className="ss-rab-btn" onClick={() => engine().skip(-30)} aria-label="Back 30 seconds">−30</button>
        <button type="button" className="ss-rab-play" onClick={() => engine().toggle()}
          aria-label={s.playing ? 'Pause' : 'Play'}>{s.playing ? '❚❚' : '▶'}</button>
        <button type="button" className="ss-rab-btn" onClick={() => engine().skip(30)} aria-label="Forward 30 seconds">+30</button>
        <button type="button" className="ss-rab-btn" aria-label="Playback speed"
          onClick={() => {
            const i = SPEEDS.indexOf(s.rate)
            engine().setRate(SPEEDS[(i + 1) % SPEEDS.length])
          }}>{s.rate}×</button>
        <button type="button" className="ss-rab-btn" onClick={close} aria-label="Stop read-along">✕</button>
      </div>
      <input className="ss-rab-scrub" type="range" min="0"
        max={Math.max(1, Math.floor(duration))} step="1"
        value={Math.floor(shown)} disabled={!duration} aria-label="Seek"
        onChange={(e) => setScrub(Number(e.target.value))}
        onPointerUp={() => { if (scrub !== null) { engine().seek(scrub); setScrub(null) } }}
        onKeyUp={() => { if (scrub !== null) { engine().seek(scrub); setScrub(null) } }}
        onBlur={() => { if (scrub !== null) { engine().seek(scrub); setScrub(null) } }} />
      {s.error && (
        <div className="ss-rab-error" role="alert">
          <span>{s.error}</span>
          <button type="button" onClick={() => engine().retry()}>Retry</button>
        </div>
      )}
    </div>
  )
}
