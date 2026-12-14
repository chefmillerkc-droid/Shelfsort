import { test } from 'node:test'
import assert from 'node:assert/strict'
import { forwardCurl, backwardCurl, foldTiltPx, clamp01 } from '../src/lib/curl.js'

const W = 400

test('forward rest state q=0: flat full page, no flap', () => {
  const g = forwardCurl(0, W)
  assert.equal(g.foldX, W)
  assert.equal(g.flatClipRightPx, 0)
  assert.equal(g.flapWidth, 0)
  assert.equal(g.shade, 0)
})

test('forward complete q=1: flat and flap fully offstage', () => {
  const g = forwardCurl(1, W)
  assert.equal(g.foldX, 0)
  assert.equal(g.flatClipRightPx, W)
  assert.equal(g.flapLeft + g.flapWidth, 0) // flap right edge at spine
  assert.equal(g.shade, 0)
})

test('forward mid-turn: fold halfway, flap mirrors turned-over part', () => {
  const g = forwardCurl(0.5, W)
  assert.equal(g.foldX, 200)
  assert.equal(g.edgeX, 0)
  assert.equal(g.flapLeft, 0)
  assert.equal(g.flapWidth, 200)
  assert.equal(g.shade, 1)
})

test('forward geometry is inextensible: flap width = turned-over width', () => {
  for (const q of [0.1, 0.25, 0.4, 0.6, 0.9]) {
    const g = forwardCurl(q, W)
    assert.ok(Math.abs(g.flapWidth - (W - g.foldX)) < 1e-9, `q=${q}`)
    assert.ok(Math.abs(g.flapLeft + g.flapWidth - g.foldX) < 1e-9, `q=${q}`)
  }
})

test('forward q clamps: overshoot cannot clip or stick', () => {
  assert.deepEqual(forwardCurl(1.5, W), forwardCurl(1, W))
  assert.deepEqual(forwardCurl(-0.5, W), forwardCurl(0, W))
})

test('backward rest/complete states are clean full pages', () => {
  const a = backwardCurl(0, W)
  assert.equal(a.leadX, 0)
  assert.equal(a.flatClipRightPx, W) // incoming page fully hidden
  assert.equal(a.flapWidth, 0)
  const b = backwardCurl(1, W)
  assert.equal(b.leadX, W)
  assert.equal(b.flatClipRightPx, 0) // incoming page fully shown
  assert.equal(b.flapWidth, 0)
})

test('backward mid-turn: lead halfway, sliver ahead of it', () => {
  const g = backwardCurl(0.5, W)
  assert.equal(g.leadX, 200)
  assert.ok(g.flapWidth > 0 && g.flapLeft === 200)
  assert.ok(g.flapLeft + g.flapWidth < W)
})

test('fold tilt: zero at rest/complete and for centre grab', () => {
  assert.ok(foldTiltPx(0, 0) === 0)
  assert.ok(foldTiltPx(1, 1) === 0)
  assert.equal(foldTiltPx(0.5, 0.5), 0)
  assert.ok(foldTiltPx(0.5, 1) > 0)
  assert.ok(foldTiltPx(0.5, 0) < 0)
})

test('clamp01', () => {
  assert.equal(clamp01(-1), 0)
  assert.equal(clamp01(2), 1)
  assert.equal(clamp01(0.3), 0.3)
})
