// Catalog tests: normalization, shelf tree, search, cover matching,
// read-along pairing — fixture + the real demo catalog (1394 items).
// Run: node --test tests/catalog.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  normalizeItem,
  normalizeItems,
  cleanTitle,
  cleanCoverTitle,
  detectFormat,
  naturalCompare,
  buildShelfTree,
  searchItems,
  attachCovers,
  findReadAlongPairs,
  attachReadAlong,
  buildCatalog,
} from '../src/lib/catalogDrive.js'

const raw = (id, path, size = 100, mimeType = '') => ({
  id, name: path.split('/').pop(), size, mimeType, path,
})

test('cleanTitle strips extension and leading number only', () => {
  assert.equal(cleanTitle('01 - White Trash Warlock - David R. Slayton.epub'),
    'White Trash Warlock - David R. Slayton')
  assert.equal(cleanTitle('04.5 - Through This House - Seanan McGuire.m4b'),
    'Through This House - Seanan McGuire')
  assert.equal(cleanTitle('1-01 Introduction.mp3'), 'Introduction')
  assert.equal(cleanTitle('01 - Ninth_House_-_Leigh_Bardugo.epub'),
    'Ninth House - Leigh Bardugo')
  // Leading year is part of the name, not a series number.
  assert.equal(cleanTitle('1997 WW7300 Changeling The Dreaming (2nd Edition).pdf'),
    '1997 WW7300 Changeling The Dreaming (2nd Edition)')
})

test('cleanCoverTitle unwraps extracted-cover filenames', () => {
  assert.equal(cleanCoverTitle('Ninth_House_-_Leigh_Bardugo.epub_1.png'),
    'Ninth House - Leigh Bardugo')
  assert.equal(cleanCoverTitle('Alias 004 (2002) (FBScan).cbr_2.png'),
    'Alias 004 (2002) (FBScan)')
  assert.equal(cleanCoverTitle('2_Harrow_the_Ninth_-_The_Locked_Tomb_-_Tamsyn_Muir.epub_1.png'),
    'Harrow the Ninth - The Locked Tomb - Tamsyn Muir')
})

test('detectFormat: extension first, MIME fallback, covers shelf', () => {
  assert.equal(detectFormat('book.epub'), 'epub')
  assert.equal(detectFormat('01 - Dungeon Crawler Carl', 'application/epub+zip'), 'epub')
  assert.equal(detectFormat('comic.CBR'), 'cbr')
  assert.equal(detectFormat('comic.cbz'), 'cbz')
  assert.equal(detectFormat('audio.m4b'), 'm4b')
  assert.equal(detectFormat('track.mp3'), 'mp3')
  assert.equal(detectFormat('rules.pdf'), 'pdf')
  assert.equal(detectFormat('cover.png', 'image/png', 'Book Covers'), 'cover')
  assert.equal(detectFormat('archive.zip'), 'other')
})

test('normalizeItem builds the item model from the Drive path', () => {
  const item = normalizeItem(raw('x1',
    'Books/Anne Rice/Ramses the Damned/01 - The Mummy - Anne Rice.epub',
    123, 'application/epub+zip'))
  assert.deepEqual(item, {
    id: 'x1',
    name: '01 - The Mummy - Anne Rice.epub',
    title: 'The Mummy - Anne Rice',
    author: '', // never guessed from the filename
    size: 123,
    mimeType: 'application/epub+zip',
    path: 'Books/Anne Rice/Ramses the Damned/01 - The Mummy - Anne Rice.epub',
    shelf: 'Books',
    seriesPath: ['Anne Rice', 'Ramses the Damned'],
    format: 'epub',
  })
  const loose = normalizeItem(raw('x2', 'Books/Alice_en.epub'))
  assert.equal(loose.shelf, 'Books')
  assert.deepEqual(loose.seriesPath, [])
})

test('natural sort: 2 before 10', () => {
  const names = ['Book 10', 'Book 2', 'Book 1']
  assert.deepEqual(names.sort(naturalCompare), ['Book 1', 'Book 2', 'Book 10'])
})

const fixture = () => buildCatalog([
  raw('e1', 'Books/Alex Stern/01 - Ninth_House_-_Leigh_Bardugo.epub'),
  raw('e2', 'Books/Alex Stern/02 - Hell Bent - Leigh Bardugo.epub'),
  raw('a1', 'Audiobooks/Alex Stern/01 - Ninth House - Leigh Bardugo.m4b'),
  raw('a2', 'Audiobooks/Alex Stern/MP3 Originals/01 - Chapter 1.mp3'),
  raw('c1', 'Comics/Alias/Alias 004 (2002) (FBScan).cbr'),
  raw('cov1', 'Book Covers/Ninth_House_-_Leigh_Bardugo.epub_1.png'),
  raw('cov2', 'Book Covers/Alias 004 (2002) (FBScan).cbr_2.png'),
  raw('cov3', 'Book Covers/Alias 004 (2002) (FBScan).cbr_1.png'),
  raw('covX', 'Book Covers/Some Other Book.epub_1.png'),
  raw('w1', 'WOD/Changeling/1997 WW7300 Changeling The Dreaming.pdf'),
])

test('buildShelfTree mirrors Drive folders with counts', () => {
  const tree = buildShelfTree(fixture())
  assert.deepEqual(tree.map((s) => s.name),
    ['Books', 'Comics', 'Audiobooks', 'WOD', 'Book Covers'])
  const books = tree.find((s) => s.name === 'Books')
  assert.equal(books.count, 2)
  assert.equal(books.children[0].name, 'Alex Stern')
  assert.equal(books.children[0].path, 'Books/Alex Stern')
  assert.deepEqual(books.children[0].items.map((i) => i.id), ['e1', 'e2'])
  const audio = tree.find((s) => s.name === 'Audiobooks')
  assert.equal(audio.count, 2)
  assert.equal(audio.children[0].children[0].name, 'MP3 Originals')
})

test('searchItems: token-AND, covers excluded, empty query empty', () => {
  const items = fixture()
  assert.deepEqual(searchItems(items, 'ninth house').map((i) => i.id).sort(), ['a1', 'e1'])
  assert.deepEqual(searchItems(items, 'alias 004').map((i) => i.id), ['c1'])
  assert.deepEqual(searchItems(items, ''), [])
  assert.deepEqual(searchItems(items, 'nonexistent title'), [])
  assert.ok(searchItems(items, 'ninth', { includeCovers: true })
    .some((i) => i.id === 'cov1'))
})

test('cover matching: exact title, front (_1) extraction preferred', () => {
  const items = fixture()
  assert.equal(items.find((i) => i.id === 'e1').coverId, 'cov1')
  assert.equal(items.find((i) => i.id === 'a1').coverId, 'cov1')
  assert.equal(items.find((i) => i.id === 'c1').coverId, 'cov3') // _1 beats _2
  assert.equal(items.find((i) => i.id === 'e2').coverId, null)
  assert.equal(items.find((i) => i.id === 'cov1').coverId, null)
})

test('read-along pairing: epub<->m4b only, never mp3 tracks', () => {
  const items = fixture()
  assert.deepEqual(findReadAlongPairs(items),
    [{ epubId: 'e1', audioId: 'a1', title: 'Ninth House - Leigh Bardugo' }])
  assert.equal(items.find((i) => i.id === 'e1').readAlongId, 'a1')
  assert.equal(items.find((i) => i.id === 'a1').readAlongId, 'e1')
  assert.equal(items.find((i) => i.id === 'a2').readAlongId, null)
})

test('read-along fallback: author order / leading The / series suffix', () => {
  const items = normalizeItems([
    raw('e1', 'Books/Joe Abercrombie - The Devils.epub'),
    raw('a1', 'Audiobooks/Joe Abercrombie/The Devils - Joe Abercrombie.m4b'),
    raw('e2', 'Books/Anne Rice/01 - The Wolf Gift - Anne Rice.epub'),
    raw('a2', 'Audiobooks/Anne Rice - Wolf Gift/01 - Wolf Gift - Anne Rice.m4b'),
    raw('a3', 'Audiobooks/Star Wars/03 - Revan.m4b'),
    raw('e3', 'Books/Star Wars/Revan Rising - Someone.epub'),
  ])
  const pairs = findReadAlongPairs(items)
  assert.equal(pairs.length, 2)
  assert.ok(pairs.some((p) => p.epubId === 'e1' && p.audioId === 'a1'))
  assert.ok(pairs.some((p) => p.epubId === 'e2' && p.audioId === 'a2'))
  // "Revan" alone never containment-guesses a partner.
  assert.ok(!pairs.some((p) => p.audioId === 'a3'))
})

test('attachCovers/attachReadAlong do not mutate inputs', () => {
  const items = normalizeItems([raw('e1', 'Books/01 - Solo.epub')])
  const out = attachReadAlong(attachCovers(items))
  assert.equal(items[0].coverId, undefined)
  assert.equal(out[0].coverId, null)
})

// --- Real demo catalog ----------------------------------------------
import { existsSync } from 'node:fs'
const realPath = process.env.SHELFSORT_REAL_CATALOG
const demo = realPath && existsSync(realPath)
  ? JSON.parse(readFileSync(realPath, 'utf8'))
  : JSON.parse(readFileSync(new URL('../public/demo-catalog.json', import.meta.url), 'utf8'))
const hasReal = demo.items.length > 100

test('demo catalog: 1394 items, shelf counts mirror Drive', (t) => { if (!hasReal) return t.skip('real catalog not in repo (privacy); set SHELFSORT_REAL_CATALOG')
  const items = buildCatalog(demo)
  assert.equal(items.length, 1394)
  const byShelf = {}
  for (const i of items) byShelf[i.shelf] = (byShelf[i.shelf] || 0) + 1
  assert.deepEqual(byShelf, {
    Books: 428,
    Comics: 232,
    Audiobooks: 275,
    'TTRPG Source Books': 20,
    WOD: 58,
    'Book Covers': 381,
  })
  const tree = buildShelfTree(items)
  assert.equal(tree.reduce((n, s) => n + s.count, 0), 1394)
  assert.deepEqual(tree.map((s) => s.name),
    ['Books', 'Comics', 'Audiobooks', 'TTRPG Source Books', 'WOD', 'Book Covers'])
})

test('demo catalog: formats incl. extension-less EPUBs', (t) => { if (!hasReal) return t.skip('real catalog not in repo (privacy); set SHELFSORT_REAL_CATALOG')
  const items = buildCatalog(demo)
  const byFormat = {}
  for (const i of items) byFormat[i.format] = (byFormat[i.format] || 0) + 1
  assert.equal(byFormat.epub, 427) // 419 .epub + 8 extension-less
  assert.equal(byFormat.m4b, 34)
  assert.equal(byFormat.cover, 381)
  const dcc = items.find((i) => i.name === '01 - Dungeon Crawler Carl')
  assert.equal(dcc.format, 'epub')
  assert.equal(dcc.title, 'Dungeon Crawler Carl')
})

test('demo catalog: real covers and read-along pairs found', (t) => { if (!hasReal) return t.skip('real catalog not in repo (privacy); set SHELFSORT_REAL_CATALOG')
  const items = buildCatalog(demo)
  // 127 items get a cover from Book Covers; most of the 381 cover files
  // belong to books inside ZIP archives, not individual Drive files,
  // so a low match count is the honest result, not a bug.
  assert.equal(items.filter((i) => i.coverId).length, 127)
  const pairs = findReadAlongPairs(items)
  assert.equal(pairs.length, 9)
  const titles = pairs.map((p) => p.title)
  for (const expected of [
    'Ninth House - Leigh Bardugo',
    'Hell Bent - Leigh Bardugo',
    'Dead Beat - Leigh Bardugo',
    'The Lies of Locke Lamora - Scott Lynch',
    'Backwoods Banshee - David R. Slayton',
  ]) assert.ok(titles.includes(expected), `missing pair: ${expected}`)
  const ninth = searchItems(items, 'ninth house')
  assert.ok(ninth.some((i) => i.format === 'epub'))
  assert.ok(ninth.some((i) => i.format === 'm4b'))
  assert.ok(ninth.every((i) => i.format !== 'cover'))
})
