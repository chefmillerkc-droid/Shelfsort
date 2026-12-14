// Panel detection tests — synthetic RGBA pages, no canvas needed.
// Run: node --test tests/panels.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectPanels, panelTransform } from '../src/lib/panels.js'

const W = 400
const H = 600

function page(fill = [255, 255, 255]) {
  const data = new Uint8ClampedArray(W * H * 4)
  for (let i = 0; i < W * H; i++) {
    data[i * 4] = fill[0]
    data[i * 4 + 1] = fill[1]
    data[i * 4 + 2] = fill[2]
    data[i * 4 + 3] = 255
  }
  return { data, width: W, height: H }
}

function rect(img, x, y, w, h, rgb) {
  for (let yy = y; yy < y + h; yy++) {
    for (let xx = x; xx < x + w; xx++) {
      const i = (yy * W + xx) * 4
      img.data[i] = rgb[0]
      img.data[i + 1] = rgb[1]
      img.data[i + 2] = rgb[2]
    }
  }
}

// A panel: coloured art with a black border, like a classic page.
function panel(img, x, y, w, h, rgb) {
  rect(img, x, y, w, h, [0, 0, 0])
  rect(img, x + 3, y + 3, w - 6, h - 6, rgb)
  // A white speech balloon inside — must not read as a gutter.
  rect(img, x + 20, y + 12, Math.min(90, w - 40), 26, [255, 255, 255])
}

test('classic 4-tier grid (X-Men style) -> 4 panels top to bottom', () => {
  const img = page()
  const colors = [[180, 60, 60], [60, 120, 200], [90, 180, 90], [200, 160, 60]]
  for (let t = 0; t < 4; t++) panel(img, 16, 14 + t * 146, 368, 134, colors[t])
  const panels = detectPanels(img)
  assert.equal(panels.length, 4)
  for (let t = 0; t < 4; t++) {
    assert.ok(Math.abs(panels[t].y - (14 + t * 146) / H) < 0.02, `tier ${t} y`)
    assert.ok(panels[t].w > 0.85)
    assert.ok(panels[t].h > 0.18 && panels[t].h < 0.27)
  }
})

test('2x2 grid -> 4 panels in reading order', () => {
  const img = page()
  panel(img, 16, 14, 178, 280, [180, 60, 60])
  panel(img, 206, 14, 178, 280, [60, 120, 200])
  panel(img, 16, 306, 178, 280, [90, 180, 90])
  panel(img, 206, 306, 178, 280, [200, 160, 60])
  const panels = detectPanels(img)
  assert.equal(panels.length, 4)
  assert.ok(panels[0].x < 0.5 && panels[0].y < 0.5, 'top-left first')
  assert.ok(panels[1].x > 0.5 && panels[1].y < 0.5, 'top-right second')
  assert.ok(panels[2].x < 0.5 && panels[2].y > 0.5, 'bottom-left third')
  assert.ok(panels[3].x > 0.5 && panels[3].y > 0.5, 'bottom-right fourth')
})

test('tall side panel + stacked panels (XY-cut) -> 3 in reading order', () => {
  const img = page()
  panel(img, 16, 14, 178, 572, [180, 60, 60])
  panel(img, 206, 14, 178, 280, [60, 120, 200])
  panel(img, 206, 306, 178, 280, [90, 180, 90])
  const panels = detectPanels(img)
  assert.equal(panels.length, 3)
  assert.ok(panels[0].h > 0.9, 'tall panel first')
  assert.ok(panels[1].x > 0.5 && panels[1].y < 0.5)
  assert.ok(panels[2].x > 0.5 && panels[2].y > 0.5)
})

test('black gutters (Spawn style) -> panels still split', () => {
  const img = page([0, 0, 0])
  panel(img, 16, 14, 368, 280, [120, 40, 140])
  panel(img, 16, 306, 368, 280, [40, 90, 160])
  const panels = detectPanels(img)
  assert.equal(panels.length, 2)
  assert.ok(panels[0].y < panels[1].y)
})

test('splash page (no gutters) -> single full-page rect', () => {
  const img = page()
  panel(img, 0, 0, W, H, [150, 70, 90])
  const panels = detectPanels(img)
  assert.deepEqual(panels, [{ x: 0, y: 0, w: 1, h: 1 }])
})

test('borderless noise art -> fallback full-page rect', () => {
  const img = page()
  // Deterministic pseudo-random art, no gutter bands anywhere.
  let seed = 42
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  for (let i = 0; i < W * H; i++) {
    img.data[i * 4] = 60 + rnd() * 140
    img.data[i * 4 + 1] = 60 + rnd() * 140
    img.data[i * 4 + 2] = 60 + rnd() * 140
  }
  assert.deepEqual(detectPanels(img), [{ x: 0, y: 0, w: 1, h: 1 }])
})

test('degenerate input -> full-page rect, never throws', () => {
  assert.deepEqual(detectPanels(null), [{ x: 0, y: 0, w: 1, h: 1 }])
  assert.deepEqual(detectPanels({ data: new Uint8Array(4), width: 1, height: 1 }),
    [{ x: 0, y: 0, w: 1, h: 1 }])
})

test('tier of 3 vertical panels + 2 tiers -> 5 panels (X-Men p5)', () => {
  const img = page()
  // Top tier: 3 vertical panels sharing black borders.
  panel(img, 16, 14, 110, 180, [180, 60, 60])
  panel(img, 126, 14, 90, 180, [60, 120, 200])
  panel(img, 216, 14, 168, 180, [90, 180, 90])
  // Art/balloon tails crossing the vertical borders — the real
  // page does this and it must not defeat the vertical cut.
  rect(img, 112, 60, 30, 34, [200, 120, 40])
  rect(img, 202, 120, 30, 30, [40, 160, 160])
  panel(img, 16, 206, 368, 180, [200, 160, 60])
  panel(img, 16, 398, 368, 180, [120, 40, 140])
  const panels = detectPanels(img)
  assert.equal(panels.length, 5)
  assert.ok(panels[0].x < panels[1].x && panels[1].x < panels[2].x, 'top tier left to right')
  assert.ok(panels[2].y < panels[3].y && panels[3].y < panels[4].y, 'then tiers down')
  assert.ok(panels[3].w > 0.85 && panels[4].w > 0.85)
})

test('panelTransform frames+zooms a full-width tier and pans it', () => {
  const stage = { width: 400, height: 800 }
  const image = { width: 800, height: 1200 }
  // Top tier of a 4-tier page: previously scale 1 (highlight only).
  const t = panelTransform({ x: 0.04, y: 0.02, w: 0.92, h: 0.22 }, stage, image)
  assert.ok(t.scale > 1.5, `tier zooms, got ${t.scale}`)
  // Panel height fills a good share of the viewport, not a strip.
  assert.ok(0.22 * t.dh * t.scale > stage.height * 0.35)
  // Wide panel crops horizontally -> Ken Burns pan left to right.
  assert.ok(t.pan, 'wide tier pans')
  assert.ok(t.pan.fromX > t.pan.toX, 'pan moves view rightward')
  assert.equal(t.x, t.pan.fromX, 'starts at left edge of panel')
  // Reading pace: 5-8s travel at ~0.18 screen-widths/sec,
  // plus a hold at each end.
  assert.ok(t.pan.durationMs >= 5000 && t.pan.durationMs <= 8000)
  assert.ok(Math.abs(t.pan.durationMs - Math.min(8000, Math.max(5000, (t.pan.travelScreens / 0.18) * 1000))) <= 1)
  assert.equal(t.pan.holdStartMs, 600)
  assert.equal(t.pan.holdEndMs, 600)
  assert.ok(t.pan.cropFraction > 0.2 && t.pan.cropFraction < 0.8)
  // Scaled page covers the stage width: no grey void at edges.
  assert.ok(t.dw * t.scale >= stage.width)
  assert.ok(Math.abs(t.pan.fromX) <= (t.dw * t.scale - stage.width) / 2 + 0.001)
  assert.ok(Math.abs(t.pan.toX) <= (t.dw * t.scale - stage.width) / 2 + 0.001)
})

test('panelTransform fits a half-width panel without pan', () => {
  const stage = { width: 400, height: 800 }
  const image = { width: 800, height: 1200 }
  const half = panelTransform({ x: 0.04, y: 0.02, w: 0.44, h: 0.46 }, stage, image)
  assert.ok(half.scale > 1.5 && half.scale <= 3.5)
  assert.equal(half.pan, null)
  assert.ok(0.44 * half.dw * half.scale <= stage.width * 1.08)
  // Full-page rect ~ identity, no pan.
  const full = panelTransform({ x: 0, y: 0, w: 1, h: 1 }, stage, image)
  assert.ok(Math.abs(full.x) < 1 && Math.abs(full.y) < 1)
  assert.ok(full.scale <= 1)
  assert.equal(full.pan, null)
})
