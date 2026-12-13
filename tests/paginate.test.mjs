// Pure pagination tests — run: node --test tests/paginate.test.mjs
// paginateBlocks is the node-testable core of lib/paginate.js; the DOM
// variant (paginateChapterDom) shares its rules but needs a browser.
// Invariants under test (the v0.7.0 never-clip rule): every word of
// every block lands on exactly one page, in order, and no page's
// estimated height exceeds the page height (except a single word /
// non-text block taller than a page, which gets its own page rather
// than being dropped).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { paginateBlocks, nextPageIndex, escapeHtml } from '../src/lib/paginate.js'

const PAGE_H = 100
const LINE_H = 10
const CHARS_PER_LINE = 40

// Greedy word-wrap height estimator: strip tags, wrap at 40 chars,
// 10 units per line. Monotonic in text length, like real layout.
function estimateHeight(html) {
  const text = String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return LINE_H // e.g. an image block
  let lines = 1
  let col = 0
  for (const word of text.split(' ')) {
    if (word.length > CHARS_PER_LINE) {
      // word-break: break-word — a monster word wraps across lines.
      if (col > 0) lines++
      lines += Math.ceil(word.length / CHARS_PER_LINE) - 1
      col = word.length % CHARS_PER_LINE || CHARS_PER_LINE
    } else if (col > 0 && col + 1 + word.length > CHARS_PER_LINE) { lines++; col = word.length }
    else col += (col ? 1 : 0) + word.length
  }
  return lines * LINE_H
}

const block = (text) => ({ html: `<p>${text}</p>`, text })
const wordsOf = (pages) => pages.flatMap((p) => p.text.split(/\s+/).filter(Boolean))
const para = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join(' ')

test('packs small blocks onto pages without exceeding page height', () => {
  const blocks = [block(para(50, 'a')), block(para(50, 'b')), block(para(50, 'c'))]
  const pages = paginateBlocks(blocks, PAGE_H, estimateHeight)
  assert.ok(pages.length >= 2)
  for (const page of pages) assert.ok(estimateHeight(page.html) <= PAGE_H, `page overflows: ${estimateHeight(page.html)}`)
  assert.deepEqual(wordsOf(pages), blocks.flatMap((b) => b.text.split(' ')))
})

test('a block that fits a fresh page but not the remainder moves whole', () => {
  const big = block(para(80, 'x')) // ~most of a page
  const small = block(para(60, 'y'))
  const pages = paginateBlocks([big, small], PAGE_H, estimateHeight)
  assert.equal(pages.length, 2)
  assert.equal(pages[0].text, big.text)
  assert.equal(pages[1].text, small.text)
})

test('splits a single block taller than a page by words, losing none', () => {
  const long = block(para(400, 'w'))
  assert.ok(estimateHeight(long.html) > PAGE_H * 3)
  const pages = paginateBlocks([long], PAGE_H, estimateHeight)
  assert.ok(pages.length >= 4)
  for (const page of pages) assert.ok(estimateHeight(page.html) <= PAGE_H, `split page overflows: ${estimateHeight(page.html)}`)
  assert.deepEqual(wordsOf(pages), long.text.split(' '))
})

test('oversized block after a partial page: partial page closes first', () => {
  const intro = block(para(20, 'intro'))
  const long = block(para(300, 'body'))
  const outro = block(para(10, 'end'))
  const pages = paginateBlocks([intro, long, outro], PAGE_H, estimateHeight)
  assert.equal(pages[0].text, intro.text)
  assert.deepEqual(wordsOf(pages), [...intro.text.split(' '), ...long.text.split(' '), ...outro.text.split(' ')])
  for (const page of pages) assert.ok(estimateHeight(page.html) <= PAGE_H)
})

test('a single word taller than a page gets its own page, neighbours survive', () => {
  const monster = 'z'.repeat(500)
  const pages = paginateBlocks([block(`before ${monster} after`)], PAGE_H, estimateHeight)
  const all = wordsOf(pages)
  assert.deepEqual(all, ['before', monster, 'after'])
  assert.ok(pages.some((p) => p.text === monster))
})

test('non-text block taller than a page (image) is kept, not dropped', () => {
  const img = { html: '<figure><img src="blob:x"></figure>', text: '' }
  const tallImg = (html) => (html.includes('<img') ? PAGE_H * 2 : estimateHeight(html))
  const pages = paginateBlocks([block(para(10, 'a')), img, block(para(10, 'b'))], PAGE_H, tallImg)
  assert.ok(pages.some((p) => p.html.includes('<img')), 'image block missing from pages')
  assert.deepEqual(wordsOf(pages), [...para(10, 'a').split(' '), ...para(10, 'b').split(' ')])
})

test('empty input and empty-text blocks do not crash or invent pages', () => {
  assert.deepEqual(paginateBlocks([], PAGE_H, estimateHeight), [])
  const pages = paginateBlocks([block('hello world')], PAGE_H, estimateHeight)
  assert.equal(pages.length, 1)
  assert.equal(pages[0].text, 'hello world')
})

test('exact-fit block fills one page exactly', () => {
  // 10 lines * 10 = PAGE_H: craft text wrapping to exactly 10 lines.
  const line = 'x'.repeat(CHARS_PER_LINE)
  const text = Array.from({ length: 10 }, () => line).join(' ')
  assert.equal(estimateHeight(`<p>${text}</p>`), PAGE_H)
  const pages = paginateBlocks([block(text), block('next page please')], PAGE_H, estimateHeight)
  assert.equal(pages.length, 2)
  assert.equal(pages[0].text, text)
})

test('nextPageIndex turns within a chapter, flags boundaries only', () => {
  assert.deepEqual(nextPageIndex(0, 5, 1), { page: 1, chapterChange: false })
  assert.deepEqual(nextPageIndex(4, 5, 1), { page: null, chapterChange: true })
  assert.deepEqual(nextPageIndex(3, 5, -1), { page: 2, chapterChange: false })
  assert.deepEqual(nextPageIndex(0, 5, -1), { page: null, chapterChange: true })
  assert.deepEqual(nextPageIndex(0, 1, 1), { page: null, chapterChange: true })
  assert.deepEqual(nextPageIndex(0, 1, -1), { page: null, chapterChange: true })
})

test('escapeHtml neutralises markup in split text', () => {
  assert.equal(escapeHtml('<b>a & b</b>'), '&lt;b&gt;a &amp; b&lt;/b&gt;')
  const pages = paginateBlocks([block(para(200, '<tag>'))], PAGE_H, estimateHeight)
  for (const page of pages) assert.ok(!page.html.includes('<tag>'), 'unescaped tag in split page')
})
