// Embedded cover extraction: MP4 covr + ID3 APIC, slice-based
// reads in readAudioMetadata, placeholder initial. Synthetic boxes
// plus real October Daye fixtures when present.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parseAudio, parseMp3Tags, sniffImageMime } from '../src/lib/audio.js'
import { readAudioMetadata } from '../src/lib/playerEngine.js'
import { placeholderInitial } from '../src/lib/catalogDrive.js'

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 1, 2, 3, 4, 0xff, 0xd9])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8])

function box(type, payload) {
  const out = Buffer.alloc(8 + payload.length)
  out.writeUInt32BE(out.length, 0)
  out.write(type, 4, 'latin1')
  payload.copy(out, 8)
  return out
}
function dataBox(typeIndicator, value) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(typeIndicator, 0)
  return box('data', Buffer.concat([head, value]))
}
function ilstItem(key, value, typeIndicator = 1) {
  return box(key, dataBox(typeIndicator, value))
}
function syntheticM4b({ cover = JPEG, typeIndicator = 13 } = {}) {
  const mvhdPayload = Buffer.alloc(100)
  mvhdPayload.writeUInt32BE(1000, 12) // timescale
  mvhdPayload.writeUInt32BE(3600000, 16) // duration -> 3600s
  const items = [
    ilstItem('\xa9nam', Buffer.from('03 Beneath the Sugar Sky', 'latin1')),
    ilstItem('\xa9ART', Buffer.from('Seanan McGuire', 'latin1')),
  ]
  if (cover) items.push(ilstItem('covr', cover, typeIndicator))
  const meta = box('meta', Buffer.concat([Buffer.alloc(4), box('ilst', Buffer.concat(items))]))
  const moov = box('moov', Buffer.concat([box('mvhd', mvhdPayload), box('udta', meta)]))
  const ftyp = box('ftyp', Buffer.from('M4B \x00\x00\x00\x00M4B mp42', 'latin1'))
  const mdat = box('mdat', Buffer.alloc(1024, 0x55))
  return Buffer.concat([ftyp, moov, mdat])
}

test('parseAudio extracts covr JPEG cover as data URL', () => {
  const buf = syntheticM4b()
  const meta = parseAudio(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), 'x.m4b')
  assert.equal(meta.author, 'Seanan McGuire')
  assert.ok(meta.coverDataUrl.startsWith('data:image/jpeg;base64,'))
  const decoded = Buffer.from(meta.coverDataUrl.split(',')[1], 'base64')
  assert.deepEqual(decoded, JPEG)
})

test('parseAudio covr PNG via type indicator 14; no covr -> empty', () => {
  const png = syntheticM4b({ cover: PNG, typeIndicator: 14 })
  const meta = parseAudio(png.buffer.slice(png.byteOffset, png.byteOffset + png.length), 'x.m4a')
  assert.ok(meta.coverDataUrl.startsWith('data:image/png;base64,'))
  const none = syntheticM4b({ cover: null })
  const meta2 = parseAudio(none.buffer.slice(none.byteOffset, none.byteOffset + none.length), 'x.m4b')
  assert.equal(meta2.coverDataUrl, '')
})

test('readAudioMetadata slices covr out of a Blob (no whole-file read)', async () => {
  const buf = syntheticM4b()
  const blob = new Blob([buf], { type: 'audio/mp4' })
  const meta = await readAudioMetadata(blob, '03 - Beneath the Sugar Sky.m4b')
  assert.equal(meta.author, 'Seanan McGuire')
  assert.ok(meta.coverBlob, 'coverBlob present')
  assert.equal(meta.coverBlob.type, 'image/jpeg')
  assert.deepEqual(Buffer.from(await meta.coverBlob.arrayBuffer()), JPEG)
})

function syntheticMp3({ major = 3, encoding = 0 } = {}) {
  const frame = (id, body) => {
    const head = Buffer.alloc(10)
    head.write(id, 0, 'latin1')
    if (major >= 4) { // synchsafe size
      head[4] = (body.length >> 21) & 0x7f
      head[5] = (body.length >> 14) & 0x7f
      head[6] = (body.length >> 7) & 0x7f
      head[7] = body.length & 0x7f
    } else head.writeUInt32BE(body.length, 4)
    return Buffer.concat([head, body])
  }
  const text = (s) => Buffer.concat([Buffer.from([0]), Buffer.from(s, 'latin1')])
  const desc = encoding === 1
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('cover', 'utf16le'), Buffer.from([0, 0])])
    : Buffer.concat([Buffer.from('cover', 'latin1'), Buffer.from([0])])
  const apicBody = Buffer.concat([
    Buffer.from([encoding]), Buffer.from('image/jpeg', 'latin1'), Buffer.from([0, 3]), desc, JPEG,
  ])
  const frames = Buffer.concat([
    frame('TIT2', text('Beneath the Sugar Sky')),
    frame('APIC', apicBody),
  ])
  const header = Buffer.alloc(10)
  header.write('ID3', 0, 'latin1')
  header[3] = major
  header[6] = (frames.length >> 21) & 0x7f
  header[7] = (frames.length >> 14) & 0x7f
  header[8] = (frames.length >> 7) & 0x7f
  header[9] = frames.length & 0x7f
  return Buffer.concat([header, frames, Buffer.alloc(512, 0xff)])
}

test('parseMp3Tags extracts APIC cover (ID3v2.3 and v2.4 synchsafe)', () => {
  for (const major of [3, 4]) {
    const buf = syntheticMp3({ major })
    const tags = parseMp3Tags(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), 'x.mp3')
    assert.equal(tags.title, 'Beneath the Sugar Sky', `v2.${major} title`)
    assert.ok(tags.coverDataUrl.startsWith('data:image/jpeg;base64,'), `v2.${major} cover`)
    assert.deepEqual(Buffer.from(tags.cover.bytes), JPEG)
  }
})

test('APIC with UTF-16 description; readAudioMetadata mp3 coverBlob', async () => {
  const buf = syntheticMp3({ encoding: 1 })
  const tags = parseMp3Tags(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), 'x.mp3')
  assert.deepEqual(Buffer.from(tags.cover.bytes), JPEG)
  const meta = await readAudioMetadata(new Blob([buf]), 'x.mp3')
  assert.ok(meta.coverBlob)
  assert.deepEqual(Buffer.from(await meta.coverBlob.arrayBuffer()), JPEG)
})

test('sniffImageMime + placeholderInitial strips track numbers', () => {
  assert.equal(sniffImageMime(JPEG), 'image/jpeg')
  assert.equal(sniffImageMime(PNG), 'image/png')
  assert.equal(sniffImageMime(Buffer.from([1, 2, 3, 4])), '')
  assert.equal(placeholderInitial('03 Beneath the Sugar Sky'), 'B')
  assert.equal(placeholderInitial('01 - The Final Empire'), 'T')
  assert.equal(placeholderInitial('04.5 - Through This House'), 'T')
  assert.equal(placeholderInitial("God's Junk Drawer"), 'G')
  assert.equal(placeholderInitial(''), '?')
})

const OD_M4B = '/home/hatch/workspace/audiobook-conversion/october-daye/out/01 - Rosemary and Rue - Seanan McGuire.m4b'
const OD_MP3 = '/home/hatch/workspace/audiobook-conversion/october-daye/src/Seanan McGuire - October Daye 01 - Rosemary and Rue.mp3'

test('real October Daye M4B: embedded covr extracted by slice', async (t) => {
  if (!fs.existsSync(OD_M4B)) return t.skip('fixture not present')
  const data = fs.readFileSync(OD_M4B)
  const meta = await readAudioMetadata(new Blob([data]), '01 - Rosemary and Rue.m4b')
  assert.ok(meta.coverBlob, 'coverBlob from real covr')
  assert.equal(meta.coverBlob.type, 'image/jpeg')
  assert.ok(meta.coverBlob.size > 1000, `cover ${meta.coverBlob.size} bytes`)
})

test('real October Daye MP3: embedded APIC extracted', async (t) => {
  if (!fs.existsSync(OD_MP3)) return t.skip('fixture not present')
  const fd = fs.openSync(OD_MP3, 'r')
  const head = Buffer.alloc(2 * 1024 * 1024)
  const n = fs.readSync(fd, head, 0, head.length, 0)
  fs.closeSync(fd)
  const tags = parseMp3Tags(head.buffer.slice(head.byteOffset, head.byteOffset + n), 'x.mp3')
  assert.ok(tags.coverDataUrl.startsWith('data:image/'), 'APIC cover data URL')
  assert.ok(tags.cover.bytes.length > 1000)
})
