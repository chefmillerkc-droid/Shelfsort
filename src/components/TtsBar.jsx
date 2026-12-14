// Listen-mode bar for the EPUB reader: offline neural TTS controls.
//
// Coordinator wiring contract (Reader.jsx owns the page + highlighting):
//
//   <TtsBar
//     bookId={item.id}
//     sentences={chapterSentences}        // splitSentences(chapterText)
//     currentSentence={highlightIndex}    // where Play starts from
//     onSentence={(i) => { setHighlightIndex(i); turnPageIfNeeded(i) }}
//     pageBreaks={[0, 14, 29]}            // optional: sentence index that
//                                         // starts each page
//     onPageAdvance={(i) => nextPage()}   // optional: fired when speech
//                                         // crosses a pageBreaks entry;
//                                         // Reader does the curl+haptic
//     voiceId={voiceId} onVoiceChange={setVoiceId}   // optional controlled
//     speed={speed} pitch={pitch}
//     onSettingsChange={({speed, pitch}) => …}       // optional controlled
//     onClose={() => setListenMode(false)}
//   />
//
// Uncontrolled voice/speed/pitch fall back to lib/tts persistence:
// per-book voice memory (localStorage by book id) + global speed/pitch.
// Sentence highlighting is the Reader's job via onSentence; this bar
// never touches page DOM. Auto page-turn is likewise the Reader's curl
// (with its haptic) triggered from onSentence/onPageAdvance.
//
// On web there is no neural engine and NO Google/speechSynthesis
// fallback (Casey's call): the bar shows the unavailable message and
// the voice list with sizes, so the choice is still visible.
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  TTS_UNAVAILABLE_MESSAGE,
  clampPitch,
  cancelVoiceDownload,
  clampSpeed,
  deleteVoice,
  downloadVoice,
  formatDownloadProgress,
  getBookTtsPrefs,
  getTtsEngine,
  getVoice,
  isNativeTtsAvailable,
  listInstalledVoices,
  listVoices,
  previewVoice,
  setBookVoice,
  setTtsSettings,
} from '../lib/tts.js'
import './tts.css'

export default function TtsBar({
  bookId,
  sentences = [],
  currentSentence = 0,
  onSentence,
  onPageAdvance,
  pageBreaks,
  voiceId: voiceIdProp,
  onVoiceChange,
  speed: speedProp,
  pitch: pitchProp,
  onSettingsChange,
  onClose,
}) {
  const prefsRef = useRef(null)
  if (!prefsRef.current) prefsRef.current = getBookTtsPrefs(bookId)
  const [voiceId, setVoiceId] = useState(voiceIdProp || prefsRef.current.voiceId)
  const [speed, setSpeed] = useState(speedProp ?? prefsRef.current.speed)
  const [pitch, setPitch] = useState(pitchProp ?? prefsRef.current.pitch)
  const [available, setAvailable] = useState(null) // null = checking
  const [installed, setInstalled] = useState(() => new Set())
  const [downloading, setDownloading] = useState({}) // voiceId -> progress event
  const [sheetOpen, setSheetOpen] = useState(false)
  const [playState, setPlayState] = useState('idle') // idle|speaking|paused
  const [error, setError] = useState(null)
  const [previewing, setPreviewing] = useState(null)
  const lastSentenceRef = useRef(currentSentence || 0)
  const startSentenceRef = useRef(currentSentence || 0)

  const voice = getVoice(voiceId)
  const voiceInstalled = installed.has(voiceId)

  const refreshInstalled = useCallback(async () => {
    const list = await listInstalledVoices().catch(() => [])
    setInstalled(new Set(list.map((v) => v.id)))
  }, [])

  useEffect(() => {
    let live = true
    isNativeTtsAvailable().then(async (ok) => {
      if (!live) return
      setAvailable(ok)
      if (ok) await refreshInstalled()
    })
    return () => { live = false }
  }, [refreshInstalled])

  // Stop speech when the bar unmounts (leaving Listen mode / chapter).
  useEffect(() => () => { getTtsEngine().stop().catch(() => {}) }, [])

  const applySettings = (next) => {
    const merged = setTtsSettings(next)
    setSpeed(merged.speed)
    setPitch(merged.pitch)
    getTtsEngine().setSpeed(merged.speed)
    getTtsEngine().setPitch(merged.pitch)
    onSettingsChange?.(merged)
  }

  const selectVoice = async (id) => {
    const wasPlaying = playState !== 'idle'
    setVoiceId(id)
    setBookVoice(bookId, id)
    onVoiceChange?.(id)
    setSheetOpen(false)
    if (wasPlaying && installed.has(id)) {
      await getTtsEngine().stop()
      startSpeaking(lastSentenceRef.current, id)
    } else if (wasPlaying) {
      await getTtsEngine().stop()
      setPlayState('idle')
    }
  }

  const cancelledRef = useRef(new Set())
  const handleDownload = async (id) => {
    setError(null)
    cancelledRef.current.delete(id)
    setDownloading((d) => ({ ...d, [id]: { phase: 'connecting' } }))
    try {
      await downloadVoice(id, (e) => {
        if (!cancelledRef.current.has(id)) {
          setDownloading((d) => ({ ...d, [id]: e }))
        }
      })
      await refreshInstalled()
    } catch (err) {
      // A user cancel is not an error banner.
      if (!cancelledRef.current.has(id)) {
        setError(err?.message || 'Voice download failed.')
      }
    } finally {
      cancelledRef.current.delete(id)
      setDownloading((d) => { const n = { ...d }; delete n[id]; return n })
    }
  }

  const handleCancelDownload = (id) => {
    // Reset the row immediately — never wait on the native call, which
    // may be wedged in a socket read (Casey: dead Cancel, 2026-12-14).
    cancelledRef.current.add(id)
    setDownloading((d) => { const n = { ...d }; delete n[id]; return n })
    cancelVoiceDownload(id).catch(() => {})
  }

  const handlePreview = async (id) => {
    setError(null)
    setPreviewing(id)
    try {
      await previewVoice(id, { speed, pitch })
    } catch (err) {
      setError(err?.message || 'Preview failed.')
    } finally {
      setPreviewing(null)
    }
  }

  const handleDelete = async (id) => {
    try {
      await deleteVoice(id)
      await refreshInstalled()
    } catch (err) {
      setError(err?.message || 'Could not delete that voice.')
    }
  }

  const startSpeaking = useCallback((fromIndex, withVoiceId) => {
    const engine = getTtsEngine()
    startSentenceRef.current = fromIndex
    lastSentenceRef.current = fromIndex
    setError(null)
    engine.speakSentences(sentences, {
      voiceId: withVoiceId || voiceId,
      speed,
      pitch,
      startIndex: fromIndex,
      onSentence: (i) => {
        lastSentenceRef.current = i
        onSentence?.(i)
        if (pageBreaks?.includes(i) && i > startSentenceRef.current) {
          onPageAdvance?.(i)
        }
      },
      onState: setPlayState,
      onDone: () => setPlayState('idle'),
      onError: (err) => {
        setPlayState('idle')
        setError(err?.message || 'Reading aloud failed.')
      },
    }).catch(() => {}) // onError already surfaced it
  }, [sentences, voiceId, speed, pitch, onSentence, onPageAdvance, pageBreaks])

  const handlePlayPause = async () => {
    const engine = getTtsEngine()
    if (playState === 'speaking') { await engine.pause(); setPlayState('paused'); return }
    if (playState === 'paused') { await engine.resume(); setPlayState('speaking'); return }
    if (!voiceInstalled) { setSheetOpen(true); return }
    startSpeaking(currentSentence || 0)
  }

  const handleStop = async () => {
    await getTtsEngine().stop()
    setPlayState('idle')
  }

  return (
    <div className="ss-tts">
      {available === false && (
        <div className="ss-tts-unavailable" role="note">{TTS_UNAVAILABLE_MESSAGE}</div>
      )}
      {error && <div className="ss-tts-error" role="alert">{error}</div>}

      <div className="ss-tts-row">
        <button
          type="button"
          className="ss-tts-play"
          onClick={handlePlayPause}
          disabled={available === false || !sentences.length}
          aria-label={playState === 'speaking' ? 'Pause reading' : 'Read aloud'}
        >
          {playState === 'speaking' ? '❚❚' : '▶'}
        </button>
        <button
          type="button"
          className="ss-tts-btn"
          onClick={handleStop}
          disabled={playState === 'idle'}
          aria-label="Stop reading"
        >
          ■
        </button>
        <button type="button" className="ss-tts-voice" onClick={() => setSheetOpen(true)}>
          <span className="ss-tts-voice-name">{voice ? voice.name : 'Choose a voice'}</span>
          <span className="ss-tts-voice-sub">
            {voice ? `${voice.lang} · ${voice.gender}` : ''}
            {available && voice && !voiceInstalled ? ' · not downloaded' : ''}
            {bookId ? ' · remembered for this book' : ''}
          </span>
        </button>
        {onClose && (
          <button type="button" className="ss-tts-btn" onClick={onClose} aria-label="Close listen mode">
            ✕
          </button>
        )}
      </div>

      <div className="ss-tts-sliders">
        <label className="ss-tts-slider">
          <span>Speed {clampSpeed(speed).toFixed(2)}×</span>
          <input
            type="range" min="0.75" max="2" step="0.05" value={speed}
            onChange={(e) => applySettings({ speed: Number(e.target.value), pitch })}
            aria-label="Reading speed"
          />
        </label>
        <label className="ss-tts-slider">
          <span>Pitch {clampPitch(pitch).toFixed(2)}</span>
          <input
            type="range" min="0.5" max="1.5" step="0.05" value={pitch}
            onChange={(e) => applySettings({ speed, pitch: Number(e.target.value) })}
            aria-label="Voice pitch"
          />
        </label>
      </div>
      <div className="ss-tts-note">
        Speed and pitch apply from the next sentence. Playback keeps going with the screen off.
      </div>

      {sheetOpen && (
        <div className="ss-tts-sheet-backdrop" onClick={() => setSheetOpen(false)}>
          <div
            className="ss-tts-sheet"
            role="dialog"
            aria-label="Choose a voice"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ss-tts-sheet-head">
              <span>Voices — offline, on this phone</span>
              <button type="button" className="ss-tts-btn" onClick={() => setSheetOpen(false)} aria-label="Close voice picker">✕</button>
            </div>
            {available === false && (
              <div className="ss-tts-unavailable">{TTS_UNAVAILABLE_MESSAGE}</div>
            )}
            {error && <div className="ss-tts-error" role="alert">{error}</div>}
            <ul className="ss-tts-voice-list">
              {listVoices().map((v) => {
                const isInstalled = installed.has(v.id)
                const progress = downloading[v.id]
                return (
                  <li key={v.id} className={v.id === voiceId ? 'ss-tts-voice-row ss-selected' : 'ss-tts-voice-row'}>
                    <button
                      type="button"
                      className="ss-tts-voice-main"
                      onClick={() => selectVoice(v.id)}
                      aria-pressed={v.id === voiceId}
                    >
                      <span className="ss-tts-voice-name">
                        {v.name} {v.id === voiceId ? '· selected' : ''}
                      </span>
                      <span className="ss-tts-voice-sub">
                        {v.lang} · {v.gender} · ~{v.sizeMB} MB
                        {isInstalled ? ' · downloaded' : ''}
                      </span>
                      <span className="ss-tts-voice-blurb">{v.blurb}</span>
                      {progress !== undefined && (
                        <span className="ss-tts-progress">{formatDownloadProgress(progress)}</span>
                      )}
                    </button>
                    <span className="ss-tts-voice-actions">
                      {progress !== undefined ? (
                        <>
                          <button
                            type="button" className="ss-tts-chip ss-danger"
                            onClick={() => handleCancelDownload(v.id)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : isInstalled ? (
                        <>
                          <button
                            type="button" className="ss-tts-chip"
                            disabled={available === false || previewing === v.id}
                            onClick={() => handlePreview(v.id)}
                          >
                            {previewing === v.id ? 'Playing…' : 'Preview'}
                          </button>
                          <button
                            type="button" className="ss-tts-chip ss-danger"
                            onClick={() => handleDelete(v.id)}
                          >
                            Delete
                          </button>
                        </>
                      ) : (
                        <button
                          type="button" className="ss-tts-chip"
                          disabled={available === false}
                          onClick={() => handleDownload(v.id)}
                        >
                          Download ~{v.sizeMB} MB
                        </button>
                      )}
                    </span>
                  </li>
                )
              })}
            </ul>
            <div className="ss-tts-note">
              Voices download once and then work fully offline. They live outside the
              book storage, so clearing downloads never removes them.
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
