// Player.jsx — Play Books-style audiobook player (ref 9513_audio_player.png).
// Props: <Player item blobOrUri coverUrl initialPosition onPosition
//               onClose epubChapters? onChapterChange? />
//   item: { id, name, title, author, series?, audioFileUri?, chapters? }
//   blobOrUri: Blob (web / cached) or file-URI string (native ExoPlayer
//              via playerEngine -> nativeAudio; cache layer must supply
//              a URI on Android for lock-screen playback).
//   onPosition(positionSec, durationSec): throttled saves + flush on
//              pause/seek/close (handled in playerEngine).
//   onChapterChange(epubChapter, audioChapter, audioChapterIndex):
//              read-along, only when epubChapters is provided.
import React, { useEffect, useRef, useState } from 'react'
import {
  createPlayerEngine, formatTime, percentComplete, timeLeftLabel,
  SPEEDS, SLEEP_OPTIONS,
} from '../lib/playerEngine.js'
import { placeholderInitial } from '../lib/catalogDrive.js'
import './player.css'

const Icon = ({ d, size = 24, fill = 'currentColor' }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={fill} aria-hidden="true"><path d={d} /></svg>
)
const PATHS = {
  back: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z',
  cast: 'M21 3H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zM1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11z',
  list: 'M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z',
  bookmark: 'M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z',
  overflow: 'M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z',
  play: 'M8 5v14l11-7z',
  pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
  replay30: 'M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z',
  forward30: 'M12 5V1l5 5-5 5V7c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6h2c0 4.42-3.58 8-8 8s-8-3.58-8-8 3.58-8 8-8z',
  sleep: 'M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm4.2 14.2L11 13V7h1.5v5.2l4.5 2.7-.8 1.3z',
}

export default function Player({
  item, blobOrUri, blob, coverUrl, initialPosition = 0,
  onPosition, onClose, epubChapters, onChapterChange,
}) {
  const engineRef = useRef(null)
  const [s, setS] = useState(null)
  const [menu, setMenu] = useState(null) // 'chapters'|'speed'|'sleep'|'overflow'|null
  const [scrub, setScrub] = useState(null) // seconds while dragging
  const [notice, setNotice] = useState('')
  const callbacksRef = useRef({ onPosition, onChapterChange })
  callbacksRef.current = { onPosition, onChapterChange }

  useEffect(() => {
    const engine = createPlayerEngine({
      item, blobOrUri: blobOrUri ?? blob, coverUrl,
      initialPosition: typeof initialPosition === 'object' && initialPosition !== null
        ? (initialPosition.positionSec ?? initialPosition.position ?? 0) : initialPosition,
      epubChapters,
      onPosition: (pos, dur) => callbacksRef.current.onPosition && callbacksRef.current.onPosition(pos, dur),
      onChapterChange: (epubCh, audioCh, idx) => callbacksRef.current.onChapterChange
        && callbacksRef.current.onChapterChange(epubCh, audioCh, idx),
    })
    engineRef.current = engine
    const unsub = engine.subscribe(setS)
    return () => { unsub(); engine.destroy({ pause: true }); engineRef.current = null }
    // One engine per mounted player; item identity changes remount via key in App.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const engine = () => engineRef.current
  const close = () => { if (engine()) engine().flushPosition(); if (onClose) onClose() }
  const placeholder = (what) => { setNotice(`${what} isn't available in ShelfSort yet.`); setMenu(null) }

  if (!s) return <div className="ss-player"><p className="ss-player-loading">Loading…</p></div>

  const duration = s.duration || 0
  const shown = scrub !== null ? scrub : s.position
  const pct = percentComplete(shown, duration)
  const chapterLabel = s.chapter
    ? s.chapter.title
    : (s.chapters.length ? `Chapter ${s.chapterIndex + 1}` : '')
  const sleepMins = s.sleep ? Math.ceil(s.sleep.remainingSec / 60) : null

  return (
    <div className="ss-player">
      <header className="ss-player-top">
        <button className="ss-icon-btn" onClick={close} aria-label="Back"><Icon d={PATHS.back} /></button>
        <div className="ss-player-top-right">
          <button className="ss-icon-btn" onClick={() => placeholder('Casting')} aria-label="Cast (not available)"><Icon d={PATHS.cast} /></button>
          <button className="ss-icon-btn" onClick={() => setMenu(menu === 'chapters' ? null : 'chapters')} aria-label="Chapters"><Icon d={PATHS.list} /></button>
          <button className="ss-icon-btn" onClick={() => placeholder('Bookmarks')} aria-label="Bookmark (not available)"><Icon d={PATHS.bookmark} /></button>
          <button className="ss-icon-btn" onClick={() => setMenu(menu === 'overflow' ? null : 'overflow')} aria-label="More options"><Icon d={PATHS.overflow} /></button>
        </div>
      </header>

      {menu === 'overflow' && (
        <div className="ss-menu ss-menu-top" role="menu">
          <button onClick={() => { setMenu(null); if (s.chapter) engine().seek(s.chapter.start) }}>Restart chapter</button>
          <button onClick={() => { setMenu(null); engine().seek(0) }}>Restart book</button>
          <button onClick={() => placeholder('Bookmarks')}>Add bookmark</button>
        </div>
      )}

      <div className="ss-cover-wrap">
        {s.coverUrl
          ? <img className="ss-cover" src={s.coverUrl} alt="" />
          : (
            <div className="ss-cover ss-cover-fallback" aria-hidden="true">
              <span>{placeholderInitial(s.title)}</span>
            </div>
          )}
        <div className="ss-cover-progress"><div style={{ width: `${pct}%` }} /></div>
      </div>

      <p className="ss-complete">
        {duration ? `${pct}% complete • ${timeLeftLabel(shown, duration)}` : 'Loading audio…'}
      </p>

      <div className="ss-meta">
        {chapterLabel && <p className="ss-chapter-label">{chapterLabel}</p>}
        <p className="ss-title-author">{s.title}{s.author ? ` • ${s.author}` : ''}</p>
        {s.epubChapter && <p className="ss-readalong">Read-along: {s.epubChapter.title}</p>}
      </div>

      {s.error && (
        <div className="ss-error" role="alert">
          <span>{s.error}{s.errorDetail ? <small className="ss-error-detail">{s.errorDetail}</small> : null}</span>
          <button onClick={() => engine().retry()}>Retry</button>
        </div>
      )}
      {notice && <p className="ss-notice" role="status">{notice}</p>}

      <div className="ss-scrubber">
        <span className="ss-time">{formatTime(shown)}</span>
        <input
          type="range" min="0" max={Math.max(1, Math.floor(duration))} step="1"
          value={Math.floor(shown)} disabled={!duration}
          aria-label="Seek"
          onChange={(e) => setScrub(Number(e.target.value))}
          onPointerUp={() => { if (scrub !== null) { engine().seek(scrub); setScrub(null) } }}
          onKeyUp={() => { if (scrub !== null) { engine().seek(scrub); setScrub(null) } }}
          onBlur={() => { if (scrub !== null) { engine().seek(scrub); setScrub(null) } }}
        />
        <span className="ss-time">-{formatTime(Math.max(0, duration - shown))}</span>
      </div>

      <div className="ss-controls">
        <button
          className={`ss-icon-btn ss-sleep${s.sleep ? ' ss-active' : ''}`}
          onClick={() => setMenu(menu === 'sleep' ? null : 'sleep')}
          aria-label="Sleep timer"
        >
          <Icon d={PATHS.sleep} size={28} />
          <span className="ss-sleep-z">z</span>
          {s.sleep && <span className="ss-sleep-count">{sleepMins}m</span>}
        </button>
        <button className="ss-icon-btn ss-skip" onClick={() => engine().skip(-30)} aria-label="Back 30 seconds">
          <Icon d={PATHS.replay30} size={36} /><span>30</span>
        </button>
        <button
          className="ss-play-btn"
          onClick={() => engine().toggle()}
          aria-label={s.playing ? 'Pause' : 'Play'}
        >
          <Icon d={s.playing ? PATHS.pause : PATHS.play} size={36} />
        </button>
        <button className="ss-icon-btn ss-skip" onClick={() => engine().skip(30)} aria-label="Forward 30 seconds">
          <Icon d={PATHS.forward30} size={36} /><span>30</span>
        </button>
        <button
          className="ss-speed-btn"
          onClick={() => setMenu(menu === 'speed' ? null : 'speed')}
          aria-label="Playback speed"
        >
          {s.rate}×
        </button>
      </div>

      {menu === 'speed' && (
        <div className="ss-menu ss-menu-bottom" role="menu" aria-label="Playback speed">
          {SPEEDS.map((r) => (
            <button key={r} className={r === s.rate ? 'ss-selected' : ''} onClick={() => { engine().setRate(r); setMenu(null) }}>
              {r}×{r === s.rate ? ' ✓' : ''}
            </button>
          ))}
        </div>
      )}
      {menu === 'sleep' && (
        <div className="ss-menu ss-menu-bottom" role="menu" aria-label="Sleep timer">
          {SLEEP_OPTIONS.map((o) => (
            <button
              key={o.id}
              className={s.sleep && s.sleep.option === o.id ? 'ss-selected' : ''}
              disabled={o.id === 'chapter' && !s.chapters.length}
              onClick={() => { engine().setSleep(o.id); setMenu(null) }}
            >
              {o.label}{s.sleep && s.sleep.option === o.id ? ' ✓' : ''}
            </button>
          ))}
          {s.sleep && <p className="ss-menu-note">Stops in {formatTime(s.sleep.remainingSec)}</p>}
        </div>
      )}

      {menu === 'chapters' && (
        <div className="ss-drawer" role="dialog" aria-label="Chapters">
          <div className="ss-drawer-head">
            <span>Chapters</span>
            <button className="ss-icon-btn" onClick={() => setMenu(null)} aria-label="Close chapters">✕</button>
          </div>
          {s.chapters.length === 0 && <p className="ss-drawer-empty">No chapters embedded in this file.</p>}
          <ol className="ss-chapter-list">
            {s.chapters.map((ch, i) => (
              <li key={`${ch.start}-${i}`}>
                <button
                  className={i === s.chapterIndex ? 'ss-selected' : ''}
                  onClick={() => { engine().seek(ch.start); setMenu(null) }}
                >
                  <span className="ss-chapter-name">{ch.title}</span>
                  <span className="ss-chapter-time">{formatTime(ch.start)}</span>
                </button>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  )
}
