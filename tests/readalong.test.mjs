import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { epubIndexForAudioChapter, mapChapters } from '../src/lib/readalong.js'

const epub = [{title:'Prologue'},{title:'Chapter One'},{title:'Chapter Two'},{title:'Epilogue'}]
test('title match maps audio chapter to epub chapter', () => {
  const audio = [{title:'001'},{title:'Chapter One'},{title:'Chapter Two'}]
  assert.equal(epubIndexForAudioChapter(epub, audio, 1), 1)
  assert.equal(epubIndexForAudioChapter(epub, audio, 2), 2)
})
test('name mismatch degrades to clamped index order', () => {
  const audio = [{title:'001'},{title:'002'},{title:'003'},{title:'004'},{title:'005'}]
  assert.equal(epubIndexForAudioChapter(epub, audio, 0), 0)
  assert.equal(epubIndexForAudioChapter(epub, audio, 99), 3)
  assert.equal(epubIndexForAudioChapter(epub, [], 2), 2)
  assert.equal(epubIndexForAudioChapter([], audio, 0), -1)
  assert.equal(epubIndexForAudioChapter(epub, audio, -1), -1)
})
test('mapChapters clamps epub beyond audio list', () => {
  assert.deepEqual(mapChapters(epub, [{title:'x'}]), [0,0,0,0])
})
test('combined view wiring: Reader stays, bar docks, no swap to Player', () => {
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
  assert.match(app, /ReadAlongBar/)
  assert.match(app, /toggleReadAlong\(open\.pair\)/)
  assert.doesNotMatch(app, /onOpen: \(\) => openItem\(open\.pair\)/)
  assert.match(app, /chapterIndex: readAlong\?\.chapterIndex/)
  assert.match(app, /savePosition\(readAlong\.item\.id/)
  const bar = readFileSync(new URL('../src/components/ReadAlongBar.jsx', import.meta.url), 'utf8')
  assert.match(bar, /createPlayerEngine/)
  assert.match(bar, /destroy\(\{ pause: true \}\)/)
  assert.match(bar, /onEpubChapter/)
})
