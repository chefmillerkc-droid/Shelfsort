// Audiobook title metadata: ilst decoding by type indicator,
// title-atom precedence, junk-©nam rejection (God's Junk Drawer
// imported as a poster credit with mojibake, 2026-12-14).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseAudio, parseMp3Tags, isPlausibleTitle, filenameTitle } from '../src/lib/audio.js'
import { makeLocalItem } from '../src/lib/localLibrary.js'

function box(type, payload) {
  const out = Buffer.alloc(8 + payload.length)
  out.writeUInt32BE(out.length, 0)
  out.write(type, 4, 'latin1')
  payload.copy(out, 8)
  return out
}
function ilstItem(key, value, typeIndicator = 1) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(typeIndicator, 0)
  return box(key, box('data', Buffer.concat([head, value])))
}
function m4b(items) {
  const mvhd = Buffer.alloc(100)
  mvhd.writeUInt32BE(1000, 12)
  mvhd.writeUInt32BE(3600000, 16)
  const meta = box('meta', Buffer.concat([Buffer.alloc(4), box('ilst', Buffer.concat(items))]))
  const moov = box('moov', Buffer.concat([box('mvhd', mvhd), box('udta', meta)]))
  return Buffer.concat([box('ftyp', Buffer.from('M4B \0\0\0\0M4B ', 'latin1')), moov])
}
const parse = (items, name = "God's Junk Drawer [B0FQPMSN8D].m4b") => {
  const buf = m4b(items)
  return parseAudio(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), name)
}
const utf8 = (s) => Buffer.from(s, 'utf8')
const utf16be = (s) => {
  const le = Buffer.from(s, 'utf16le')
  const be = Buffer.alloc(le.length)
  for (let i = 0; i < le.length; i += 2) { be[i] = le[i + 1]; be[i + 1] = le[i] }
  return Buffer.concat([Buffer.from([0xfe, 0xff]), be]) // BOM + BE
}

test('UTF-8 ©nam with punctuation decodes, no mojibake', () => {
  const m = parse([ilstItem('\xa9nam', utf8('God’s Junk Drawer — Part 1'))])
  assert.equal(m.title, 'God’s Junk Drawer — Part 1')
  assert.equal(m.titleFromFilename, false)
})

test('UTF-16 ©nam (type indicator 2) decodes', () => {
  const m = parse([
    ilstItem('\xa9nam', utf16be('The Left Hand of Darkness'), 2),
    ilstItem('\xa9ART', utf16be('Ursula K. Le Guin'), 2),
  ], 'x.m4b')
  assert.equal(m.title, 'The Left Hand of Darkness')
  assert.equal(m.author, 'Ursula K. Le Guin')
})

test('desc/ldes/©cmt before ©nam never become the title', () => {
  const m = parse([
    ilstItem('desc', utf8('Gabe McAllister @THEGabeGabriel7.bsky.social — September 25')),
    ilstItem('ldes', utf8('Long description here')),
    ilstItem('\xa9cmt', utf8('ripped by someone')),
    ilstItem('\xa9nam', utf8("God's Junk Drawer")),
    ilstItem('\xa9alb', utf8("God's Junk Drawer")),
  ])
  assert.equal(m.title, "God's Junk Drawer")
  assert.match(m.description, /Gabe McAllister/)
})

test('junk ©nam (poster credit + handle) falls back to filename, ASIN stripped', () => {
  const m = parse([
    ilstItem('\xa9nam', utf8('Gabe McAllister @THEGabeGabriel7.bsky.social — September 25')),
    ilstItem('\xa9ART', utf8('@someone.bsky.social')),
  ])
  assert.equal(m.title, "God's Junk Drawer")
  assert.equal(m.titleFromFilename, true)
  assert.equal(m.author, '')
})

test('duplicate ©nam: first plausible wins, junk first is skipped', () => {
  const m = parse([
    ilstItem('\xa9nam', utf8('@poster.bsky.social')),
    ilstItem('\xa9nam', utf8('Real Title')),
  ], 'x.m4b')
  assert.equal(m.title, 'Real Title')
})

test('isPlausibleTitle / filenameTitle', () => {
  assert.equal(isPlausibleTitle("God's Junk Drawer"), true)
  assert.equal(isPlausibleTitle('Meet @ the Fair'), true)
  assert.equal(isPlausibleTitle('@x.bsky.social'), false)
  assert.equal(isPlausibleTitle('bad â€� title'), false)
  assert.equal(isPlausibleTitle('x'.repeat(201)), false)
  assert.equal(filenameTitle("God's Junk Drawer [B0FQPMSN8D].m4b"), "God's Junk Drawer")
})

test('makeLocalItem rejects junk embedded title/author', () => {
  const item = makeLocalItem(
    { name: "God's Junk Drawer [B0FQPMSN8D].m4b", size: 123 },
    { title: 'Gabe McAllister @THEGabeGabriel7.bsky.social â��Â September 25Â Â', author: '@x.bsky.social' })
  assert.equal(item.title, "God's Junk Drawer")
  assert.equal(item.author, '')
  const good = makeLocalItem({ name: 'x.m4b', size: 1 }, { title: 'Real Title', author: 'A. Author' })
  assert.equal(good.title, 'Real Title')
  assert.equal(good.author, 'A. Author')
})

test('MP3 TIT2 UTF-16 (encoding 1) decodes; junk title falls back', () => {
  const frame = (id, body) => {
    const head = Buffer.alloc(10)
    head.write(id, 0, 'latin1')
    head.writeUInt32BE(body.length, 4)
    return Buffer.concat([head, body])
  }
  const mk = (titleBody) => {
    const frames = frame('TIT2', titleBody)
    const header = Buffer.alloc(10)
    header.write('ID3', 0, 'latin1'); header[3] = 3
    header[6] = (frames.length >> 21) & 0x7f; header[7] = (frames.length >> 14) & 0x7f
    header[8] = (frames.length >> 7) & 0x7f; header[9] = frames.length & 0x7f
    const buf = Buffer.concat([header, frames, Buffer.alloc(64, 0xff)])
    return parseMp3Tags(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), 'Real Book [B012345678].mp3')
  }
  const utf16 = Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from('Café Society', 'utf16le')])
  assert.equal(mk(utf16).title, 'Café Society')
  const junk = Buffer.concat([Buffer.from([3]), utf8('@poster.bsky.social')])
  const m = mk(junk)
  assert.equal(m.title, 'Real Book')
  assert.equal(m.titleFromFilename, true)
})
