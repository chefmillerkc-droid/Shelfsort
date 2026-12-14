// curl — pure fold geometry for the EPUB page curl (PageCurl.jsx).
//
// Model (forward turn, spine at left, width w, progress q 0..1):
// the sheet is inextensible. The fold line sits halfway between the
// page's original right edge and where that edge has been dragged to:
//   edgeX = w * (1 - 2q)        (right edge: w -> -w as q goes 0 -> 1)
//   foldX = w * (1 - q)         (fold: w -> 0)
// Flat front of the turning page is visible from the spine to foldX.
// Between edgeX and foldX you see the BACK of the sheet — the part
// that was right of the fold, mirrored. Right of foldX the next page
// shows through. At q=0 everything is flat/current; at q=1 the flat
// part and flap are both offstage left and only the next page remains.
//
// Backward turn mirrors this for the incoming previous page: flat
// front grows from the left spine to leadX = w*q, with a shaded
// back-of-sheet sliver curling ahead of the lead edge.
//
// All values in px for a stage of width w. q is clamped to [0,1] so
// overshoot can never produce a stuck/clipped resting state.

const snap0 = (v) => (Math.abs(v) < 1e-9 ? 0 : v)

export function clamp01(v) {
  return Math.min(1, Math.max(0, v))
}

export function forwardCurl(q, w) {
  const p = clamp01(q)
  const foldX = w * (1 - p)
  const edgeX = w * (1 - 2 * p)
  return {
    p,
    foldX,
    edgeX,
    // Flat front: clip away everything right of the fold.
    flatClipRightPx: w - foldX,
    // Back-of-sheet flap between dragged edge and fold.
    flapLeft: edgeX,
    flapWidth: Math.max(0, foldX - edgeX),
    // Inner mirrored copy: width w, translateX(w) scaleX(-1) inside a
    // container at flapLeft maps original x -> flapLeft + (w - x).
    flapInnerTranslateX: w,
    // Shading strength, peaks mid-turn.
    shade: snap0(Math.sin(p * Math.PI)),
  }
}

export function backwardCurl(q, w) {
  const p = clamp01(q)
  const leadX = w * p
  // Back-of-sheet sliver ahead of the lead edge, widest mid-turn.
  const flapWidth = snap0(Math.sin(p * Math.PI)) * w * 0.16
  return {
    p,
    leadX,
    // Flat front of incoming page: clip away right of lead edge.
    flatClipRightPx: w - leadX,
    flapLeft: leadX,
    flapWidth,
    // Mirrored sliver shows the incoming page's right-edge content:
    // inner width w, translateX(flapWidth - w) scaleX(-1) maps the
    // original right edge (x=w) to the sliver's left edge.
    flapInnerTranslateX: flapWidth - w,
    shade: snap0(Math.sin(p * Math.PI)),
  }
}

// Diagonal fold: grabbing high/low tilts the fold line a little,
// most at mid-turn, flat at rest. grabFrac 0=top, 1=bottom.
// Returns px offset applied +top / -bottom (or vice versa).
export function foldTiltPx(q, grabFrac, maxPx = 36) {
  const p = clamp01(q)
  const g = Math.min(1, Math.max(0, grabFrac ?? 0.5)) - 0.5
  return snap0(g * 2 * maxPx * Math.sin(p * Math.PI))
}
