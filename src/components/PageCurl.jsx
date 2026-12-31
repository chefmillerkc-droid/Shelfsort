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
//             fresh next/prev). PageCurl resets its layers in the same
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
// Visual: true fold geometry (lib/curl.js), not a rigid pivot. Forward:
// flat front of the current page is clipped at a fold line that follows
// the finger at half speed (inextensible sheet), the turned-over part
// shows as an OPAQUE blank back-of-page flap (theme page colour +
// shading gradient only — no mirrored text showing through; Casey
// found the reverse image distracting, 2026-12-14) between the dragged
// edge and the fold, and the next page is revealed right of the fold
// with a cast shadow hugging it. Backward mirrors this for the incoming
// previous page.
//
// Performance (2026-12-31, "ours just doesn't run as smoothly" vs
// FlipHTML5): the drag/animation path writes styles DIRECTLY to layer
// refs inside rAF — no React state per pointermove, no re-render, no
// innerHTML re-parse. React renders only at rest and once when a turn
// starts (mounting the under/flap layers); every frame after that is
// clip-path/transform/opacity writes on composited layers. Pointer
// moves are coalesced into one rAF, and coalesced pointer events are
// drained so fast drags don't stair-step.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { pageTurnHaptic } from '../lib/haptics.js'
import { forwardCurl, backwardCurl, foldTiltPx } from '../lib/curl.js'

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
  const topRef = useRef(null) // flat front layer (clipped at fold)
  const flapRef = useRef(null) // opaque back-of-sheet flap
  const flapShadeRef = useRef(null)
  const creaseRef = useRef(null)
  const castRef = useRef(null)
  // React state only tracks WHICH turn is mounted (dir), never dx:
  // dx lives in turnRef and paints via refs. dir 0 = rubber-band.
  const [mountedDir, setMountedDir] = useState(null)
  const turnRef = useRef(null) // { dir, dx, grabFrac }
  const dragRef = useRef(null)
  const animRef = useRef(null)
  const animTimerRef = useRef(null)
  const frameRef = useRef(null) // pending drag paint rAF
  const propsRef = useRef({ nextPage, prevPage, onCommit, onCenterTap, disabled, theme })
  propsRef.current = { nextPage, prevPage, onCommit, onCenterTap, disabled, theme }

  const width = () => (stageRef.current ? stageRef.current.clientWidth : 0) || 320

  // Paint one frame from turnRef via direct style writes. No React.
  const paint = useCallback(() => {
    const turn = turnRef.current
    const top = topRef.current
    if (!top) return
    if (!turn) {
      top.style.clipPath = ''
      top.style.transform = ''
      return
    }
    const { dir, dx, grabFrac = 0.5 } = turn
    if (dir === 0) {
      top.style.clipPath = ''
      top.style.transform = `translateX(${dx}px)`
      return
    }
    top.style.transform = ''
    const w = width()
    const q = Math.min(1, Math.abs(dx) / w)
    const tilt = foldTiltPx(q, grabFrac)
    const shadowAlpha = propsRef.current.theme === 'black' ? 0.75 : 0.45
    let foldX
    let flapLeft
    let flapWidth
    let flapGradient
    let castX
    if (dir > 0) {
      const g = forwardCurl(q, w)
      foldX = g.foldX
      flapLeft = g.flapLeft
      flapWidth = g.flapWidth
      const shade = g.shade * shadowAlpha
      flapGradient = `linear-gradient(90deg, rgba(0,0,0,${(0.25 + shade * 0.55).toFixed(3)}) 0%, rgba(0,0,0,${(shade * 0.18).toFixed(3)}) 55%, rgba(255,255,255,${(shade * 0.22).toFixed(3)}) 88%, rgba(0,0,0,${(shade * 0.7).toFixed(3)}) 100%)`
      castX = g.foldX
    } else {
      const g = backwardCurl(q, w)
      foldX = g.leadX
      flapLeft = g.flapLeft
      flapWidth = g.flapWidth
      const shade = g.shade * shadowAlpha
      flapGradient = `linear-gradient(270deg, rgba(0,0,0,${(0.25 + shade * 0.55).toFixed(3)}) 0%, rgba(0,0,0,${(shade * 0.18).toFixed(3)}) 55%, rgba(255,255,255,${(shade * 0.22).toFixed(3)}) 88%, rgba(0,0,0,${(shade * 0.7).toFixed(3)}) 100%)`
      castX = g.leadX + g.flapWidth
    }
    top.style.clipPath =
      `polygon(0 0, ${foldX + tilt}px 0, ${foldX - tilt}px 100%, 0 100%)`
    const flap = flapRef.current
    if (flap) {
      if (flapWidth > 0.5) {
        flap.style.display = ''
        flap.style.transform = `translateX(${flapLeft}px)`
        flap.style.width = `${flapWidth}px`
        if (flapShadeRef.current) flapShadeRef.current.style.background = flapGradient
      } else {
        flap.style.display = 'none'
      }
    }
    const shade = Math.sin(q * Math.PI) * shadowAlpha
    if (creaseRef.current) {
      creaseRef.current.style.background =
        `linear-gradient(90deg, rgba(0,0,0,0) ${Math.max(0, foldX - 72)}px, rgba(0,0,0,${shade.toFixed(3)}) ${foldX}px, rgba(0,0,0,0) ${foldX + 2}px)`
    }
    if (castRef.current) {
      castRef.current.style.background =
        `linear-gradient(90deg, rgba(0,0,0,0) ${Math.max(0, castX - 8)}px, rgba(0,0,0,${(shade * 0.75).toFixed(3)}) ${castX + 6}px, rgba(0,0,0,0) ${castX + 64}px)`
    }
  }, [])

  // Mount/unmount the turn layers in React; dx paints via refs.
  const beginTurn = useCallback((dir, dx, grabFrac) => {
    turnRef.current = { dir, dx, grabFrac }
    setMountedDir(dir)
  }, [])

  const endTurn = useCallback(() => {
    turnRef.current = null
    setMountedDir(null)
    // Layers unmount with the state change; clear the top layer's
    // clip/transform in the same batch so the new page is clean.
    if (topRef.current) {
      topRef.current.style.clipPath = ''
      topRef.current.style.transform = ''
    }
  }, [])

  // After React mounts a turn's layers, paint the current dx once.
  useEffect(() => { if (mountedDir !== null) paint() }, [mountedDir, paint])

  const cancelAnim = useCallback(() => {
    if (animRef.current) cancelAnimationFrame(animRef.current)
    animRef.current = null
    if (animTimerRef.current) clearTimeout(animTimerRef.current)
    animTimerRef.current = null
    if (frameRef.current) cancelAnimationFrame(frameRef.current)
    frameRef.current = null
  }, [])

  useEffect(() => cancelAnim, [cancelAnim])

  // Animate dx from its current value to `toDx`; onDone at the end.
  const animateTo = useCallback((dir, toDx, ms, ease, onDone) => {
    cancelAnim()
    const fromDx = turnRef.current ? turnRef.current.dx : 0
    const grabFrac = turnRef.current ? turnRef.current.grabFrac : 0.5
    const start = performance.now()
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      cancelAnim()
      turnRef.current = { dir, dx: toDx, grabFrac }
      paint()
      if (onDone) onDone()
    }
    const step = (now) => {
      if (finished) return
      const t = Math.min(1, (now - start) / ms)
      turnRef.current = { dir, dx: fromDx + (toDx - fromDx) * ease(t), grabFrac }
      paint()
      if (t < 1) animRef.current = requestAnimationFrame(step)
      else finish()
    }
    animRef.current = requestAnimationFrame(step)
    // Watchdog: if rAF stalls (backgrounded tab, WebView hiccup) the
    // turn still settles — never a page stuck half-folded.
    animTimerRef.current = setTimeout(finish, ms + 200)
  }, [cancelAnim, paint])

  // Commit decision made: haptic now (turn is guaranteed — pointer is
  // ignored during the animation), animate fully over, then hand the
  // new position to the parent and reset in the same batch.
  const commit = useCallback((dir) => {
    const w = width()
    pageTurnHaptic()
    animateTo(dir, dir > 0 ? -w : w, COMMIT_MS, easeInOutCubic, () => {
      const cb = propsRef.current.onCommit
      endTurn()
      if (cb) cb(dir)
    })
  }, [animateTo, endTurn])

  const cancel = useCallback((dir) => {
    animateTo(dir, 0, CANCEL_MS, easeOutCubic, () => endTurn())
  }, [animateTo, endTurn])

  const canTurn = (dir) => (dir > 0 ? propsRef.current.nextPage != null : propsRef.current.prevPage != null)

  // Programmatic turn (keyboard etc.): same animation + haptic as a swipe.
  const lastCommandNonce = useRef(null)
  useEffect(() => {
    if (!command || command.nonce === lastCommandNonce.current) return
    lastCommandNonce.current = command.nonce
    if (propsRef.current.disabled || dragRef.current || animRef.current) return
    const dir = command.dir > 0 ? 1 : -1
    if (!canTurn(dir)) return
    beginTurn(dir, 0, 0.5)
    commit(dir)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [command])

  function onPointerDown(e) {
    if (propsRef.current.disabled || animRef.current) return
    if (e.button != null && e.button !== 0) return
    if (e.target && e.target.closest && e.target.closest('a,button,input,select,textarea,label')) return
    cancelAnim()
    if (turnRef.current) endTurn()
    dragRef.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      t: performance.now(),
      dir: 0, // locked once the curl starts
      moved: false,
      grabFrac: (() => { const r = stageRef.current.getBoundingClientRect(); return r.height ? (e.clientY - r.top) / r.height : 0.5 })(),
      samples: [{ x: e.clientX, t: performance.now() }],
    }
    try { stageRef.current.setPointerCapture(e.pointerId) } catch { /* mouse w/o capture still works via move/up on stage */ }
  }

  function onPointerMove(e) {
    const d = dragRef.current
    if (!d || e.pointerId !== d.id) return
    // Drain coalesced events: at 120Hz touch sampling the browser
    // batches sub-frame points; the last one is the freshest finger
    // position, and the samples feed flick velocity accurately.
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : []
    const last = events.length ? events[events.length - 1] : e
    const now = performance.now()
    for (const ev of events.length ? events : [e]) {
      d.samples.push({ x: ev.clientX, t: now })
    }
    while (d.samples.length > 2 && now - d.samples[0].t > 120) d.samples.shift()
    const dx = last.clientX - d.x
    const dy = last.clientY - d.y
    if (!d.moved) {
      // Start the curl only on a clearly horizontal drag.
      if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(dy) * 0.7) return
      d.moved = true
      d.dir = dx < 0 ? 1 : -1
      if (!canTurn(d.dir)) d.dir = 0 // book edge: rubber-band only
      beginTurn(d.dir, 0, d.grabFrac)
    }
    // Clamp to the locked direction: reversing past the start point
    // flattens the page, it never flips to the other side mid-drag.
    const clamped = d.dir === 0 ? dx * 0.25
      : d.dir > 0 ? Math.min(0, dx) : Math.max(0, dx)
    turnRef.current = { dir: d.dir, dx: clamped, grabFrac: d.grabFrac }
    // One paint per frame, however many moves arrive.
    if (!frameRef.current) {
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null
        paint()
      })
    }
  }

  function endDrag(e, aborted) {
    const d = dragRef.current
    if (!d || (e.pointerId != null && e.pointerId !== d.id)) return
    dragRef.current = null
    if (frameRef.current) { cancelAnimationFrame(frameRef.current); frameRef.current = null }
    const w = width()
    const dx = e.clientX - d.x
    const dt = performance.now() - d.t

    if (!aborted && !d.moved && Math.abs(dx) <= TAP_MAX_PX && dt <= TAP_MAX_MS) {
      // Tap: left 30% prev, right 30% next, middle = center tap.
      const rect = stageRef.current.getBoundingClientRect()
      const frac = (e.clientX - rect.left) / Math.max(1, rect.width)
      if (frac < 0.3 && canTurn(-1)) { beginTurn(-1, 0, d.grabFrac); commit(-1) }
      else if (frac > 0.7 && canTurn(1)) { beginTurn(1, 0, d.grabFrac); commit(1) }
      else if (frac >= 0.3 && frac <= 0.7 && propsRef.current.onCenterTap) propsRef.current.onCenterTap()
      return
    }
    if (!d.moved || !turnRef.current) { endTurn(); return }
    if (d.dir === 0) { cancel(0); return }

    // Flick velocity from the recent samples, signed in drag direction.
    const first = d.samples[0]
    const lastSample = d.samples[d.samples.length - 1]
    const v = lastSample.t > first.t ? (lastSample.x - first.x) / (lastSample.t - first.t) : 0
    const flick = Math.abs(dx) > FLICK_MIN_PX && Math.abs(v) > FLICK_MIN_VELOCITY &&
      (d.dir > 0 ? v < 0 : v > 0)
    if (!aborted && (Math.abs(dx) > w * COMMIT_FRACTION || flick)) commit(d.dir)
    else cancel(d.dir)
  }

  // ---- render (rest + turn mount only; frames paint via refs) ----
  const turning = mountedDir !== null && mountedDir !== 0
  const under = turning ? (mountedDir > 0 ? nextPage : page) : null
  const flat = turning && mountedDir < 0 ? prevPage : page

  return (
    <div
      ref={stageRef}
      className="ss-curl-stage"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endDrag(e, false)}
      onPointerCancel={(e) => endDrag(e, true)}
      onLostPointerCapture={(e) => { if (dragRef.current) endDrag(e, true) }}
      onClickCapture={(e) => {
        // EPUB-internal links have nowhere to go in-app; never navigate.
        if (e.target && e.target.closest && e.target.closest('a')) e.preventDefault()
      }}
    >
      {under != null && (
        <div className="ss-curl-under" aria-hidden="true">
          {renderNode(under)}
          <div className="ss-curl-cast" ref={castRef} />
        </div>
      )}
      <div className="ss-curl-top" ref={topRef}>
        {renderNode(flat)}
        {turning && <div className="ss-curl-shade" ref={creaseRef} />}
      </div>
      {turning && (
        <div className="ss-curl-flap" ref={flapRef} aria-hidden="true"
          style={{ display: 'none' }}>
          {/* Opaque blank paper back: theme colour from CSS, shading
              gradient only. No page copy — nothing shows through. */}
          <div className="ss-curl-shade" ref={flapShadeRef} />
        </div>
      )}
    </div>
  )
}
