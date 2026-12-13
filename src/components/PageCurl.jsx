// PageCurl — finger-following page curl (ShelfSort Drive-native).
//
// Generic: it knows nothing about EPUBs, chapters or pagination. The
// parent owns the content and the position; PageCurl owns the gesture,
// the curl transform/shadow, and the commit/cancel decision.
//
// Props:
//   page      ReactNode | () => ReactNode   Current page (required).
//   nextPage  ReactNode | () => ReactNode | null
//             Page revealed by a forward turn. `null` means "cannot turn
//             forward" (book edge): a drag rubber-bands and springs back,
//             no commit, no haptic. Rendered only while turning, so a
//             render function is only called then.
//   prevPage  Same, for a backward turn (it curls in over `page`).
//   onCommit(dir)   Called ONCE per completed turn, dir = +1 (next) or
//             -1 (prev), after the commit animation finishes. The parent
//             must then make the target page the new `page` (and supply
//             fresh next/prev). PageCurl resets its transform in the same
//             React batch, so the swap is seamless. Not called on a
//             cancelled drag / snap-back.
//   onCenterTap()   Optional. Tap in the middle 40% (edges turn pages).
//   theme     'black' | 'white' | 'sepia' — only tunes shadow strength;
//             page colours come from the nodes / reader.css.
//   command   { dir, nonce } | null — programmatic animated turn (e.g.
//             keyboard arrows). Change `nonce` to fire again. Ignored
//             while a drag/animation is in flight or if that direction
//             has no target page.
//   disabled  Blocks gestures (e.g. while a drawer is open).
//
// Gesture rules (tuned from the v0.7.x reader, where a 25%-of-width bar
// made relaxed swipes snap back): commit past 15% of width, or on a
// flick (>24px at >0.35px/ms in the drag direction). Anything else
// springs back. Haptic tick fires at the commit decision only — never
// during a drag, never on snap-back (see lib/haptics.js).
//
// Visual: next = current page translates with the finger + rotateY
// lift around the spine, fold shadow gradient sweeping at its trailing
// edge, cast shadow on the page beneath. Prev = previous page curls in
// over the current one from the left. Transform/opacity only.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { pageTurnHaptic } from '../lib/haptics.js'

const COMMIT_FRACTION = 0.15
const FLICK_MIN_PX = 24
const FLICK_MIN_VELOCITY = 0.35 // px per ms
const TAP_MAX_PX = 8
const TAP_MAX_MS = 450
const COMMIT_MS = 260
const CANCEL_MS = 220

function renderNode(node) {
  return typeof node === 'function' ? node() : node
}

const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3)
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)

export default function PageCurl({
  page,
  nextPage = null,
  prevPage = null,
  onCommit,
  onCenterTap,
  theme = 'black',
  command = null,
  disabled = false,
}) {
  const stageRef = useRef(null)
  // turn: { dir, dx } — dx is signed px the finger/animation has moved
  // (negative = forward/leftward, positive = back/rightward), or
  // { dir: 0, dx } for rubber-band resistance at a book edge.
  const [turn, setTurn] = useState(null)
  const turnRef = useRef(null)
  const dragRef = useRef(null)
  const animRef = useRef(null)
  const propsRef = useRef({ nextPage, prevPage, onCommit, onCenterTap, disabled })
  propsRef.current = { nextPage, prevPage, onCommit, onCenterTap, disabled }

  const setTurnBoth = useCallback((t) => {
    turnRef.current = t
    setTurn(t)
  }, [])

  const cancelAnim = useCallback(() => {
    if (animRef.current) cancelAnimationFrame(animRef.current)
    animRef.current = null
  }, [])

  useEffect(() => cancelAnim, [cancelAnim])

  const width = () => (stageRef.current ? stageRef.current.clientWidth : 0) || 320

  // Animate dx from its current value to `toDx`; onDone at the end.
  const animateTo = useCallback((dir, toDx, ms, ease, onDone) => {
    cancelAnim()
    const fromDx = turnRef.current ? turnRef.current.dx : 0
    const start = performance.now()
    const step = (now) => {
      const t = Math.min(1, (now - start) / ms)
      const dx = fromDx + (toDx - fromDx) * ease(t)
      setTurnBoth({ dir, dx })
      if (t < 1) {
        animRef.current = requestAnimationFrame(step)
      } else {
        animRef.current = null
        if (onDone) onDone()
      }
    }
    animRef.current = requestAnimationFrame(step)
  }, [cancelAnim, setTurnBoth])

  // Commit decision made: haptic now (turn is guaranteed — pointer is
  // ignored during the animation), animate fully over, then hand the
  // new position to the parent and reset in the same batch.
  const commit = useCallback((dir) => {
    const w = width()
    pageTurnHaptic()
    animateTo(dir, dir > 0 ? -w : w, COMMIT_MS, easeInOutCubic, () => {
      const cb = propsRef.current.onCommit
      setTurnBoth(null)
      if (cb) cb(dir)
    })
  }, [animateTo, setTurnBoth])

  const cancel = useCallback((dir) => {
    animateTo(dir, 0, CANCEL_MS, easeOutCubic, () => setTurnBoth(null))
  }, [animateTo, setTurnBoth])

  const canTurn = (dir) => (dir > 0 ? propsRef.current.nextPage != null : propsRef.current.prevPage != null)

  // Programmatic turn (keyboard etc.): same animation + haptic as a swipe.
  const lastCommandNonce = useRef(null)
  useEffect(() => {
    if (!command || command.nonce === lastCommandNonce.current) return
    lastCommandNonce.current = command.nonce
    if (propsRef.current.disabled || dragRef.current || animRef.current) return
    const dir = command.dir > 0 ? 1 : -1
    if (!canTurn(dir)) return
    setTurnBoth({ dir, dx: 0 })
    commit(dir)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [command])

  function onPointerDown(e) {
    if (propsRef.current.disabled || animRef.current) return
    if (e.button != null && e.button !== 0) return
    if (e.target && e.target.closest && e.target.closest('a,button,input,select,textarea,label')) return
    cancelAnim()
    if (turnRef.current) setTurnBoth(null)
    dragRef.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      t: performance.now(),
      dir: 0, // locked once the curl starts
      moved: false,
      samples: [{ x: e.clientX, t: performance.now() }],
    }
    try { stageRef.current.setPointerCapture(e.pointerId) } catch { /* mouse w/o capture still works via move/up on stage */ }
  }

  function onPointerMove(e) {
    const d = dragRef.current
    if (!d || e.pointerId !== d.id) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    const now = performance.now()
    d.samples.push({ x: e.clientX, t: now })
    while (d.samples.length > 2 && now - d.samples[0].t > 120) d.samples.shift()
    if (!d.moved) {
      // Start the curl only on a clearly horizontal drag.
      if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(dy) * 0.7) return
      d.moved = true
      d.dir = dx < 0 ? 1 : -1
      if (!canTurn(d.dir)) d.dir = 0 // book edge: rubber-band only
    }
    if (d.dir === 0) {
      setTurnBoth({ dir: 0, dx: dx * 0.25 })
      return
    }
    // Clamp to the locked direction: reversing past the start point
    // flattens the page, it never flips to the other side mid-drag.
    const clamped = d.dir > 0 ? Math.min(0, dx) : Math.max(0, dx)
    setTurnBoth({ dir: d.dir, dx: clamped })
  }

  function endDrag(e, aborted) {
    const d = dragRef.current
    if (!d || (e.pointerId != null && e.pointerId !== d.id)) return
    dragRef.current = null
    const w = width()
    const dx = e.clientX - d.x
    const dt = performance.now() - d.t

    if (!aborted && !d.moved && Math.abs(dx) <= TAP_MAX_PX && dt <= TAP_MAX_MS) {
      // Tap: left 30% prev, right 30% next, middle = center tap.
      const rect = stageRef.current.getBoundingClientRect()
      const frac = (e.clientX - rect.left) / Math.max(1, rect.width)
      if (frac < 0.3 && canTurn(-1)) { setTurnBoth({ dir: -1, dx: 0 }); commit(-1) }
      else if (frac > 0.7 && canTurn(1)) { setTurnBoth({ dir: 1, dx: 0 }); commit(1) }
      else if (frac >= 0.3 && frac <= 0.7 && propsRef.current.onCenterTap) propsRef.current.onCenterTap()
      return
    }
    if (!d.moved || !turnRef.current) { setTurnBoth(null); return }
    if (d.dir === 0) { cancel(0); return }

    // Flick velocity from the recent samples, signed in drag direction.
    const first = d.samples[0]
    const last = d.samples[d.samples.length - 1]
    const v = last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0
    const flick = Math.abs(dx) > FLICK_MIN_PX && Math.abs(v) > FLICK_MIN_VELOCITY &&
      (d.dir > 0 ? v < 0 : v > 0)
    if (!aborted && (Math.abs(dx) > w * COMMIT_FRACTION || flick)) commit(d.dir)
    else cancel(d.dir)
  }

  // ---- render ----
  const w = stageRef.current ? stageRef.current.clientWidth : 0
  const dir = turn ? turn.dir : 0
  const dx = turn ? turn.dx : 0
  const p = w ? Math.min(1, Math.abs(dx) / w) : 0
  const turning = dir !== 0 && turn != null
  const shadowAlpha = theme === 'black' ? 0.75 : 0.45

  let under = null
  let top = null
  let topStyle = null
  let foldX = null // x of the fold line, for the cast shadow on `under`

  if (!turning) {
    top = page
    if (dir === 0 && dx !== 0) topStyle = { transform: `translateX(${dx}px)` }
  } else if (dir > 0) {
    // Forward: current page curls away left, next page beneath.
    under = nextPage
    top = page
    foldX = w + dx
    topStyle = {
      transform: `translateX(${dx}px) rotateY(${-p * 34}deg) rotateZ(${-p * 1.6}deg)`,
      transformOrigin: '0% 50%',
    }
  } else {
    // Back: previous page curls in over the current page from the left.
    under = page
    top = prevPage
    foldX = dx
    topStyle = {
      transform: `translateX(${dx - w}px) rotateY(${-(1 - p) * 30}deg) rotateZ(${-(1 - p) * 1.2}deg)`,
      transformOrigin: '100% 50%',
    }
  }

  // Shading on the turning page: darkens toward the fold, peaks
  // mid-turn (sin curve), plus a bright crease line at the fold edge.
  const shade = turning ? Math.sin(p * Math.PI) * shadowAlpha : 0
  const topShade = dir > 0
    ? `linear-gradient(90deg, rgba(0,0,0,0) 45%, rgba(0,0,0,${(shade * 0.55).toFixed(3)}) 92%, rgba(255,255,255,${(shade * 0.18).toFixed(3)}) 99%, rgba(0,0,0,${(shade * 0.8).toFixed(3)}) 100%)`
    : `linear-gradient(270deg, rgba(0,0,0,0) 45%, rgba(0,0,0,${(shade * 0.55).toFixed(3)}) 92%, rgba(255,255,255,${(shade * 0.18).toFixed(3)}) 99%, rgba(0,0,0,${(shade * 0.8).toFixed(3)}) 100%)`
  // Shadow cast onto the page beneath, hugging the fold.
  const cast = turning && foldX != null
    ? `linear-gradient(90deg, rgba(0,0,0,0) ${Math.max(0, foldX - 56)}px, rgba(0,0,0,${(shade * 0.65).toFixed(3)}) ${foldX}px, rgba(0,0,0,0) ${foldX + 10}px)`
    : null

  return (
    <div
      ref={stageRef}
      className="ss-curl-stage"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endDrag(e, false)}
      onPointerCancel={(e) => endDrag(e, true)}
      onClickCapture={(e) => {
        // EPUB-internal links have nowhere to go in-app; never navigate.
        if (e.target && e.target.closest && e.target.closest('a')) e.preventDefault()
      }}
    >
      {under != null && (
        <div className="ss-curl-under" aria-hidden="true">
          {renderNode(under)}
          {cast && <div className="ss-curl-cast" style={{ background: cast }} />}
        </div>
      )}
      <div className="ss-curl-top" style={topStyle || undefined}>
        {renderNode(top)}
        {turning && <div className="ss-curl-shade" style={{ background: topShade }} />}
      </div>
    </div>
  )
}
