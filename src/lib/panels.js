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
const BLACK_LUM = 28 // near-black gutter/border
const GUTTER_FRACTION = 0.98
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

  // Downsample to a ~360px-wide grid; gutter geometry survives and
  // the scan stays cheap on a phone.
  const step = Math.max(1, Math.ceil(Math.max(width, height) / 420))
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
    return Math.max(white, black) / n >= GUTTER_FRACTION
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
    return Math.max(white, black) / n >= GUTTER_FRACTION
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
// centre) that fits a panel rect into the stage with a small
// margin. The page image is displayed contain-fit and centred, so
// its on-stage size is derived from the stage + image aspect.
export function panelTransform(rect, stage, image, margin = 0.04) {
  const fit = Math.min(stage.width / image.width, stage.height / image.height)
  const dw = image.width * fit // displayed page size at scale 1
  const dh = image.height * fit
  const pw = rect.w * dw
  const ph = rect.h * dh
  const scale = Math.min(
    (stage.width * (1 - margin * 2)) / pw,
    (stage.height * (1 - margin * 2)) / ph,
    4,
  )
  // Panel centre offset from stage centre, in unscaled stage px.
  const cx = (rect.x + rect.w / 2 - 0.5) * dw
  const cy = (rect.y + rect.h / 2 - 0.5) * dh
  return { scale: Math.max(scale, 0.5), x: -cx * scale, y: -cy * scale, dw, dh }
}
