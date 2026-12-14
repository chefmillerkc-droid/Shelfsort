// panels.js — heuristic comic panel detection for guided view.
//
// Pure function on raw RGBA pixels ({ data, width, height }, the
// ImageData shape) so it unit-tests in node without canvas; the
// reader draws the extracted page to a small canvas and passes the
// pixels in.
//
// Approach: recursive XY-cut. A row/column counts as "gutter" when
// >=98% of its pixels are uniformly near-white OR uniformly
// near-black (classic pages have white gutters + black borders;
// Spawn/Hellblazer-style pages often have black gutters). Find
// interior gutter bands, split the region there, recurse into each
// piece. Horizontal cuts first (tiers top-to-bottom), then vertical
// within a tier (left-to-right) — that yields reading order for
// grid layouts, and XY-cut still handles a tall side panel next to
// stacked panels (horizontal cut fails, vertical succeeds, then the
// stacked side cuts horizontally).
//
// Known limits (by design — fallback is one full-page rect, i.e.
// guided view just behaves like normal page view for that page):
// splash pages, borderless/bleed art, overlapping panels, and
// panels separated only by artwork (no gutter) won't split. A row
// of near-solid black art spanning the full width could in theory
// false-split; the 98%-uniform requirement makes that rare.
//
// Returns normalized rects [{ x, y, w, h }] in 0..1 page coords,
// in reading order. Always returns at least one rect.

const WHITE_LUM = 232 // near-white paper
const BLACK_LUM = 44 // near-black gutter/border (anti-aliased scan borders are dark grey, not pure black)
// A gutter line may mix white paper and black border along its
// length (staggered panel edges), so white+black count together.
// Thresholds are below 1 because balloons/captions/art frequently
// cross a panel border for a stretch (Casey's X-Men page: top tier
// of 3 vertical panels was missed at 0.98 single-class).
const ROW_GUTTER_FRACTION = 0.94
const COL_GUTTER_FRACTION = 0.78
const GUTTER_FRACTION = 0.98 // white-margin trim stays strict
const MAX_PANELS = 24
const MIN_PANEL_W = 0.1 // fraction of page width
const MIN_PANEL_H = 0.045 // fraction of page height
const MIN_COVERAGE = 0.35 // panels must cover this much of the page

function classify(data, i) {
  const r = data[i]
  const g = data[i + 1]
  const b = data[i + 2]
  const lum = 0.299 * r + 0.587 * g + 0.114 * b
  if (lum >= WHITE_LUM && Math.max(r, g, b) - Math.min(r, g, b) <= 24) return 1 // white
  if (lum <= BLACK_LUM) return 2 // black
  return 0 // art
}

export function detectPanels(image, opts = {}) {
  const { data, width, height } = image || {}
  if (!data || !width || !height || data.length < width * height * 4) {
    return [{ x: 0, y: 0, w: 1, h: 1 }]
  }

  // Downsample to a <=720px grid; thin panel borders survive and
  // the scan stays cheap on a phone.
  const step = Math.max(1, Math.ceil(Math.max(width, height) / 720))
  const gw = Math.floor(width / step)
  const gh = Math.floor(height / step)
  if (gw < 8 || gh < 8) return [{ x: 0, y: 0, w: 1, h: 1 }]

  const grid = new Uint8Array(gw * gh)
  for (let gy = 0; gy < gh; gy++) {
    const rowOff = gy * step * width * 4
    for (let gx = 0; gx < gw; gx++) {
      grid[gy * gw + gx] = classify(data, rowOff + gx * step * 4)
    }
  }

  const maxPanels = opts.maxPanels ?? MAX_PANELS
  const minBand = Math.max(1, Math.round(gh * 0.004))

  // Fraction of a row segment that is uniformly one gutter class.
  function rowGutter(y, x0, x1) {
    let white = 0
    let black = 0
    for (let x = x0; x < x1; x++) {
      const c = grid[y * gw + x]
      if (c === 1) white++
      else if (c === 2) black++
    }
    const n = x1 - x0
    return (white + black) / n >= ROW_GUTTER_FRACTION
  }
  function colGutter(x, y0, y1) {
    let white = 0
    let black = 0
    for (let y = y0; y < y1; y++) {
      const c = grid[y * gw + x]
      if (c === 1) white++
      else if (c === 2) black++
    }
    const n = y1 - y0
    return (white + black) / n >= COL_GUTTER_FRACTION
  }

  // Shrink a region past white margins (page border / scan edge).
  // White only: trimming black would eat dark art at panel edges.
  function trimWhite(r) {
    let { x0, y0, x1, y1 } = r
    const rowWhite = (y) => {
      let white = 0
      for (let x = x0; x < x1; x++) if (grid[y * gw + x] === 1) white++
      return white / (x1 - x0) >= GUTTER_FRACTION
    }
    const colWhite = (x) => {
      let white = 0
      for (let y = y0; y < y1; y++) if (grid[y * gw + x] === 1) white++
      return white / (y1 - y0) >= GUTTER_FRACTION
    }
    while (y1 - y0 > 4 && rowWhite(y0)) y0++
    while (y1 - y0 > 4 && rowWhite(y1 - 1)) y1--
    while (x1 - x0 > 4 && colWhite(x0)) x0++
    while (x1 - x0 > 4 && colWhite(x1 - 1)) x1--
    return { x0, y0, x1, y1 }
  }

  // Interior gutter bands along one axis of a region, as
  // [start, end) runs. Bands touching the region edge don't count
  // (they're margins/borders, already handled by trim/split).
  function bands(r, horizontal) {
    const lo = horizontal ? r.y0 : r.x0
    const hi = horizontal ? r.y1 : r.x1
    const out = []
    let start = -1
    for (let i = lo; i < hi; i++) {
      const g = horizontal ? rowGutter(i, r.x0, r.x1) : colGutter(i, r.y0, r.y1)
      if (g && start < 0) start = i
      if (!g && start >= 0) {
        if (start > lo && i - start >= minBand) out.push([start, i])
        start = -1
      }
    }
    // A band running to the far edge is margin, not a separator.
    return out
  }

  function split(r, horizontal, cuts) {
    const pieces = []
    let cursor = horizontal ? r.y0 : r.x0
    for (const [s, e] of cuts) {
      pieces.push(horizontal ? { ...r, y0: cursor, y1: s } : { ...r, x0: cursor, x1: s })
      cursor = e
    }
    pieces.push(horizontal ? { ...r, y0: cursor } : { ...r, x0: cursor })
    return pieces.filter((p) => p.x1 - p.x0 >= 3 && p.y1 - p.y0 >= 3)
  }

  function cut(r, depth) {
    r = trimWhite(r)
    if (depth > 6) return [r]
    for (const horizontal of [true, false]) {
      const cuts = bands(r, horizontal)
      if (!cuts.length) continue
      const pieces = split(r, horizontal, cuts)
      if (pieces.length < 2) continue
      // Reject splits that shave off slivers — that's a speech
      // balloon or caption box edge, not a panel boundary.
      const minW = gw * MIN_PANEL_W
      const minH = gh * MIN_PANEL_H
      if (pieces.some((p) => p.x1 - p.x0 < minW * 0.6 || p.y1 - p.y0 < minH * 0.6)) continue
      return pieces.flatMap((p) => cut(p, depth + 1))
    }
    return [r]
  }

  const regions = cut({ x0: 0, y0: 0, x1: gw, y1: gh }, 0)
    .filter((r) => (r.x1 - r.x0) / gw >= MIN_PANEL_W && (r.y1 - r.y0) / gh >= MIN_PANEL_H)

  const rects = regions.map((r) => ({
    x: r.x0 / gw,
    y: r.y0 / gh,
    w: (r.x1 - r.x0) / gw,
    h: (r.y1 - r.y0) / gh,
  }))

  const coverage = rects.reduce((sum, r) => sum + r.w * r.h, 0)
  if (rects.length < 2 || rects.length > maxPanels || coverage < MIN_COVERAGE) {
    return [{ x: 0, y: 0, w: 1, h: 1 }]
  }
  return rects
}

// Transform (for the reader's translate+scale, origin at stage
// centre) that FRAMES a panel ComiXology-style: zoom in so the
// panel fills a good share of the viewport height, cropping the
// sides of wide panels rather than sitting at 1x with a highlight
// (Casey's 2026-12-14 report: "Guided doesn't frame and zoom, it
// just highlights" — full-width tiers fitted at scale 1).
//
// Returns { scale, x, y, dw, dh, pan } where x/y is the starting
// transform. When the scaled panel is wider than the stage, pan
// describes a slow left->right Ken Burns move { fromX, toX,
// durationMs, cropFraction } for the reader to animate; tap-to-
// advance interrupts it. pan is null when the panel fits.
export function panelTransform(rect, stage, image, margin = 0.04) {
  const fit = Math.min(stage.width / image.width, stage.height / image.height)
  const dw = image.width * fit // displayed page size at scale 1
  const dh = image.height * fit
  const pw = rect.w * dw
  const ph = rect.h * dh
  const fitScale = Math.min(
    (stage.width * (1 - margin * 2)) / pw,
    (stage.height * (1 - margin * 2)) / ph,
  )
  const isFullPage = rect.w > 0.95 && rect.h > 0.95
  // Frame: panel height targets ~62% of viewport height, but cap
  // the zoom so a short wide tier doesn't crop to a sliver; the
  // pan reveals the rest. Small panels use fitScale (full frame).
  const frameScale = (stage.height * 0.62) / ph
  let scale = isFullPage
    ? Math.min(fitScale, 1)
    : Math.min(3.5, Math.max(fitScale, Math.min(frameScale, 2.4), 1.35))
  scale = Math.max(scale, 0.5)

  const cx = (rect.x + rect.w / 2 - 0.5) * dw
  const cy = (rect.y + rect.h / 2 - 0.5) * dh
  // Clamp pan offsets so the scaled page never leaves a void at
  // the stage edges when it is big enough to cover them.
  const clampAxis = (v, scaled, stageLen) => {
    if (scaled <= stageLen) return v
    const max = (scaled - stageLen) / 2
    return Math.min(max, Math.max(-max, v))
  }
  // Centre the panel in the viewport (ComiXology-style); the dim
  // overlay darkens whatever page/stage surrounds it. Pan
  // endpoints below stay clamped to page coverage so a panning
  // wide panel never reveals a void at the sides.
  const y = -cy * scale
  const xCenter = -cx * scale

  let pan = null
  let x = xCenter
  if (!isFullPage && pw * scale > stage.width * 1.08) {
    const edge = 8
    const fromX = clampAxis(
      edge - stage.width / 2 - (rect.x - 0.5) * dw * scale, dw * scale, stage.width)
    const toX = clampAxis(
      stage.width / 2 - edge - (rect.x + rect.w - 0.5) * dw * scale, dw * scale, stage.width)
    if (Math.abs(fromX - toX) > 24) {
      const cropFraction = 1 - stage.width / (pw * scale)
      // Reading pace (Casey 2026-12-14: pan was faster than he
      // could read): ~0.18 screen-widths/sec of travel, clamped
      // to 5-8s, with a brief hold at each end so the first and
      // last balloons get read at rest.
      const travelScreens = Math.abs(fromX - toX) / stage.width
      pan = {
        fromX,
        toX,
        cropFraction,
        travelScreens,
        holdStartMs: 600,
        holdEndMs: 600,
        durationMs: Math.round(Math.min(8000, Math.max(5000, (travelScreens / 0.18) * 1000))),
      }
      x = fromX
    }
  }
  return { scale, x, y, dw, dh, pan }
}
