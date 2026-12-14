// M4B / MP3 audiobook metadata, chapters + embedded cover art,
// parsed client-side. Cover: MP4 'covr' data box (type indicator
// 13 = JPEG, 14 = PNG; magic bytes sniffed as a cross-check) and
// ID3v2 'APIC' frames. Covers are capped — a multi-megabyte "cover"
// is a poster scan, not artwork the player needs in heap.
// M4B is an MP4 container. Chapters are looked for in two places:
//  1. A Nero 'chpl' atom (tolerant parsing: several header layouts
//     are tried, entries must be monotonic and within the duration).
//  2. A QuickTime chapter track is NOT fully decoded here — if no
//     'chpl' chapters are found, the book falls back to a single
//     track with time-based bookmarks, which the player supports.
// No chapter data is invented: chapters=[] means "none embedded".
export const MAX_COVER_BYTES = 8 * 1024 * 1024

// Image mime from magic bytes; '' when not a recognized image.
export function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 4) return ''
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  return ''
}

export function bytesToDataUrl(bytes, mime) {
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
  }
  const b64 = typeof btoa === 'function'
    ? btoa(bin)
    : Buffer.from(bytes).toString('base64') // node tests
  return `data:${mime};base64,${b64}`
}

function readU32(dv, off) { return dv.getUint32(off, false) }
function readU64(dv, off) {
  // Big-endian 64-bit as a Number (safe for audio durations).
  return Number(dv.getBigUint64(off, false))
}

// Walk MP4 boxes. `meta` boxes carry 4 version/flags bytes before
// their children; every other container is walked directly.
function walkBoxes(dv, start, end, out, depth = 0) {
  if (depth > 8) return
  let off = start
  while (off + 8 <= end) {
    let size = readU32(dv, off)
    const type = String.fromCharCode(dv.getUint8(off + 4), dv.getUint8(off + 5), dv.getUint8(off + 6), dv.getUint8(off + 7))
    let header = 8
    if (size === 1) { size = readU64(dv, off + 8); header = 16 }
    else if (size === 0) { size = end - off }
    if (size < header || off + size > end + 1) break
    const dataStart = off + header
    const dataEnd = off + size
    out.push({ type, start: off, dataStart, dataEnd, size })
    if (['moov', 'trak', 'mdia', 'minf', 'udta', 'tref'].includes(type)) {
      walkBoxes(dv, dataStart, dataEnd, out, depth + 1)
    } else if (type === 'meta') {
      walkBoxes(dv, dataStart + 4, dataEnd, out, depth + 1)
    }
    off += size
  }
}

function readString(dv, off, len) {
  let s = ''
  for (let i = 0; i < len; i++) {
    const c = dv.getUint8(off + i)
    if (c === 0) break
    s += String.fromCharCode(c)
  }
  return s
}

// --- Metadata text decoding / sanitizing ---------------------------
// ilst 'data' boxes carry a type indicator: 1 = UTF-8, 2 = UTF-16
// (usually BE with BOM). The old parser ignored it and decoded every
// byte as Latin-1, so any non-ASCII UTF-8 title came out mojibake
// ("—" -> "â€""). Decode by indicator; unknown indicators try UTF-8
// first and fall back to Latin-1.
const MOJIBAKE_RE = /â€|â[\u0080-\u00bf]|Ã[\u0080-\u00bf]|Â[\u0080-\u00bf\u00a0]|\ufffd/

export function repairMojibake(s) {
  const str = String(s || '')
  if (!MOJIBAKE_RE.test(str)) return str
  // Re-encode as Latin-1 bytes and decode as UTF-8; only accept the
  // repair when it is valid UTF-8 and actually removes the markers.
  const bytes = new Uint8Array(str.length)
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c > 0xff) return str
    bytes[i] = c
  }
  try {
    const fixed = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return MOJIBAKE_RE.test(fixed) ? str : fixed
  } catch { return str }
}

export function cleanMetaText(s) {
  return repairMojibake(String(s || ''))
    .replace(/^\ufeff/, '')
    .replace(/\0/g, '')
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// A ripper/poster credit stuffed into ©nam is not a title: social
// handles, URLs, leftover mojibake/replacement chars, or a whole
// description-length blob all mean "fall back to the filename".
export function isPlausibleTitle(s) {
  const t = cleanMetaText(s)
  if (!t || t.length > 200) return false
  if (MOJIBAKE_RE.test(t)) return false
  if (/@[\w-]+\.[\w.-]+/.test(t)) return false // @handle.domain
  if (/\b(?:bsky\.social|twitter\.com|x\.com|instagram\.com|facebook\.com|t\.me|discord\.gg)\b/i.test(t)) return false
  if (/https?:\/\/|www\./i.test(t)) return false
  return true
}

function decodeIlstText(bytes, typeIndicator) {
  if (!bytes.length) return ''
  let text = ''
  try {
    if (typeIndicator === 2) {
      // UTF-16: honor BOM; iTunes writes BE when no BOM is present.
      const label = (bytes[0] === 0xff && bytes[1] === 0xfe) ? 'utf-16le' : 'utf-16be'
      text = new TextDecoder(label).decode(bytes)
    } else if (typeIndicator === 1) {
      text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    } else {
      // Unknown/reserved indicator: sniff UTF-16 NUL pattern, else
      // strict UTF-8, else Latin-1 (legacy taggers).
      const nulOdd = bytes.length > 3 && bytes[1] === 0 && bytes[3] === 0
      const nulEven = bytes.length > 3 && bytes[0] === 0 && bytes[2] === 0
      if (nulOdd || nulEven) {
        text = new TextDecoder(nulOdd ? 'utf-16le' : 'utf-16be').decode(bytes)
      } else {
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
        catch { text = [...bytes].map((b) => String.fromCharCode(b)).join('') }
      }
    }
  } catch { text = '' }
  return cleanMetaText(text)
}

// Filename -> display title, also dropping a trailing [ASIN] tag:
// "God's Junk Drawer [B0FQPMSN8D].m4b" -> "God's Junk Drawer".
export function filenameTitle(name) {
  return String(name || '')
    .replace(/\.(m4b|m4a|mp4|mp3)$/i, '')
    .replace(/\s*\[[A-Z0-9]{10}\]\s*$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseChpl(dv, box, durationSec) {
  const data = box.dataStart
  const end = box.dataEnd
  // Try several plausible header offsets; an entry is
  // uint64 start + uint8 title-length + title bytes.
  for (const headerSkip of [9, 0, 4, 5, 8]) {
    let pos = data + headerSkip
    if (pos + 4 > end) continue
    // Some layouts store a count first; try both "count then
    // entries" and "entries until end" by scanning entries.
    let count = null
    if (headerSkip >= 4) {
      // If the 4 bytes before pos look like a small count, use it.
      const maybeCount = readU32(dv, data)
      if (maybeCount > 0 && maybeCount < 1000) count = maybeCount
    }
    const chapters = []
    let ok = true
    let lastStart = -1
    while (pos + 9 <= end && (count === null || chapters.length < count)) {
      const startRaw = readU64(dv, pos)
      const titleLen = dv.getUint8(pos + 8)
      if (titleLen === 0 || titleLen > 200 || pos + 9 + titleLen > end) { ok = false; break }
      const title = readString(dv, pos + 9, titleLen)
      if (!/^[\x20-\x7e\u00a0-\uffff]+$/.test(title)) { ok = false; break }
      // Nero start units: try 1/10000s first, then 100ns, then seconds.
      let startSec = startRaw / 10000
      if (durationSec && startSec > durationSec * 1.5) startSec = startRaw / 10000000
      if (durationSec && startSec > durationSec * 1.5) startSec = startRaw
      if (startSec < lastStart || (durationSec && startSec > durationSec + 1)) { ok = false; break }
      lastStart = startSec
      chapters.push({ title: title.trim() || `Chapter ${chapters.length + 1}`, start: startSec })
      pos += 9 + titleLen
    }
    if (ok && chapters.length >= 2) return chapters
    if (ok && chapters.length === 1 && count === 1) return chapters
  }
  return []
}

// Locate the image inside an ilst 'covr' item's 'data' box.
// data box: 4 size, 4 'data', 4 type-indicator, 4 locale, then image.
// Returns { start, end, mime } (absolute offsets into dv) or null.
// Exported for playerEngine's slice-based reader, which parses the
// covr item header alone and then slices the image bytes out of the
// Blob without copying the whole file.
export function locateCovrImage(dv, itemStart, itemEnd) {
  let inner = itemStart + 8
  while (inner + 8 <= itemEnd) {
    const isize = readU32(dv, inner)
    const itype = String.fromCharCode(dv.getUint8(inner + 4), dv.getUint8(inner + 5), dv.getUint8(inner + 6), dv.getUint8(inner + 7))
    if (isize < 8 || inner + isize > itemEnd) break
    if (itype === 'data' && isize > 16) {
      const typeIndicator = readU32(dv, inner + 8)
      const start = inner + 16
      const end = inner + isize
      if (end - start > MAX_COVER_BYTES) return null
      const headLen = Math.max(0, Math.min(16, end - start, dv.byteLength - start))
      const head = new Uint8Array(dv.buffer, dv.byteOffset + start, headLen)
      const mime = sniffImageMime(head)
        || (typeIndicator === 13 ? 'image/jpeg' : typeIndicator === 14 ? 'image/png' : '')
      if (!mime) return null
      return { start, end, mime }
    }
    inner += isize
  }
  return null
}

function parseIlst(dv, box) {
  // ilst children are 4-char keys with a data box inside.
  const out = {}
  let cover = null
  let off = box.dataStart
  while (off + 8 <= box.dataEnd) {
    let size = readU32(dv, off)
    if (size < 8 || off + size > box.dataEnd) break
    const key = String.fromCharCode(dv.getUint8(off + 4), dv.getUint8(off + 5), dv.getUint8(off + 6), dv.getUint8(off + 7))
    if (key === 'covr') {
      if (!cover) cover = locateCovrImage(dv, off, off + size)
      off += size
      continue
    }
    // Find a 'data' box inside this item.
    let inner = off + 8
    while (inner + 8 <= off + size) {
      const isize = readU32(dv, inner)
      const itype = String.fromCharCode(dv.getUint8(inner + 4), dv.getUint8(inner + 5), dv.getUint8(inner + 6), dv.getUint8(inner + 7))
      if (itype === 'data' && isize > 16) {
        // data box: 4 size, 4 type, 4 type-indicator, 4 locale, then value.
        // Decode by the type indicator (1=UTF-8, 2=UTF-16) — never
        // byte-per-char. Duplicate keys keep every value in order;
        // selection below takes the first plausible one, so a junk
        // first ©nam cannot shadow a real second one (or vice versa).
        const typeIndicator = readU32(dv, inner + 8)
        const bytes = new Uint8Array(dv.buffer, dv.byteOffset + inner + 16, isize - 16)
        const value = decodeIlstText(bytes, typeIndicator)
        if (value) (out[key] ||= []).push(value)
        break
      }
      if (isize < 8) break
      inner += isize
    }
    off += size
  }
  return { meta: out, cover }
}

export function parseAudio(arrayBuffer, fallbackName = 'Unknown audiobook') {
  const dv = new DataView(arrayBuffer)
  const boxes = []
  try { walkBoxes(dv, 0, dv.byteLength, boxes) } catch { /* partial parse is ok */ }

  let durationSec = null
  let timescale = null
  const mvhd = boxes.find((b) => b.type === 'mvhd')
  if (mvhd) {
    try {
      const version = dv.getUint8(mvhd.dataStart)
      if (version === 1) {
        timescale = readU32(dv, mvhd.dataStart + 20)
        durationSec = Number(dv.getBigUint64(mvhd.dataStart + 24, false)) / (timescale || 1)
      } else {
        timescale = readU32(dv, mvhd.dataStart + 12)
        durationSec = readU32(dv, mvhd.dataStart + 16) / (timescale || 1)
      }
    } catch { /* duration from the audio element later */ }
  }

  let meta = {}
  let cover = null
  const ilst = boxes.find((b) => b.type === 'ilst')
  if (ilst) {
    try { ({ meta, cover } = parseIlst(dv, ilst)) } catch { /* ignore */ }
  }
  let coverDataUrl = ''
  if (cover) {
    try {
      const bytes = new Uint8Array(dv.buffer, dv.byteOffset + cover.start, cover.end - cover.start)
      coverDataUrl = bytesToDataUrl(bytes, cover.mime)
    } catch { coverDataUrl = '' }
  }

  // Title only ever from ©nam/nam — never desc/ldes/©cmt (those are
  // description/comment; a poster credit there is not the book).
  // Implausible ©nam (social handle, mojibake, description-length)
  // falls back to the filename title.
  const pick = (keys, plausible = isPlausibleTitle) => {
    for (const k of keys) for (const v of meta[k] || []) if (plausible(v)) return cleanMetaText(v)
    return ''
  }
  const embeddedTitle = pick(['©nam', 'nam'])
  const title = embeddedTitle || filenameTitle(fallbackName)
  const author = pick(['©ART', 'aART', 'ART'])
  const chapters = []
  for (const box of boxes.filter((b) => b.type === 'chpl')) {
    const found = parseChpl(dv, box, durationSec)
    if (found.length) { chapters.push(...found); break }
  }
  // De-duplicate / sort chapter starts.
  const seen = new Set()
  const cleanChapters = chapters
    .filter((c) => { if (seen.has(c.start)) return false; seen.add(c.start); return true })
    .sort((a, b) => a.start - b.start)

  return {
    title,
    titleFromFilename: !embeddedTitle,
    author,
    album: pick(['©alb', 'alb']),
    creators: author ? [author] : [],
    language: '',
    publisher: '',
    date: (meta['©day'] || [])[0] || '',
    description: (meta['desc'] || meta['ldes'] || meta['©cmt'] || [])[0] || '',
    identifier: '',
    isbn: '',
    series: '',
    seriesIndex: '',
    coverDataUrl,
    durationSec: durationSec && Number.isFinite(durationSec) ? durationSec : null,
    chapters: cleanChapters,
    hasEmbeddedChapters: cleanChapters.length > 0,
  }
}

// ID3v2 tag size (synchsafe) from the 10-byte header, or 0.
export function id3TagSize(bytes) {
  if (!bytes || bytes.length < 10) return 0
  if (!(bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33)) return 0
  return 10 + ((bytes[6] & 0x7f) << 21 | (bytes[7] & 0x7f) << 14
    | (bytes[8] & 0x7f) << 7 | (bytes[9] & 0x7f))
}

// APIC frame body -> { start, end, mime } offsets into `bytes`
// (relative to frame body start), or null. Body: encoding byte,
// latin1 mime + NUL, picture-type byte, description + terminator
// (double NUL for UTF-16 encodings 1/2), then image bytes.
export function locateApicImage(bytes, bodyStart, bodyEnd) {
  if (bodyEnd - bodyStart < 4) return null
  const encoding = bytes[bodyStart]
  let p = bodyStart + 1
  let mime = ''
  while (p < bodyEnd && bytes[p] !== 0) { mime += String.fromCharCode(bytes[p]); p++ }
  if (p >= bodyEnd) return null
  p++ // mime NUL
  if (p >= bodyEnd) return null
  p++ // picture type
  if (encoding === 1 || encoding === 2) {
    // UTF-16 description: scan for aligned double NUL.
    let found = false
    while (p + 1 < bodyEnd) {
      if (bytes[p] === 0 && bytes[p + 1] === 0) { p += 2; found = true; break }
      p += 2
    }
    if (!found) return null
  } else {
    while (p < bodyEnd && bytes[p] !== 0) p++
    if (p >= bodyEnd) return null
    p++
  }
  if (p >= bodyEnd || bodyEnd - p > MAX_COVER_BYTES) return null
  const sniffed = sniffImageMime(bytes.subarray(p, Math.min(bodyEnd, p + 16)))
  const finalMime = sniffed || (mime.startsWith('image/') ? mime : '')
  if (!finalMime) return null
  return { start: p, end: bodyEnd, mime: finalMime }
}

// Minimal ID3v2 reader for MP3s (TIT2/TPE1/TALB text + APIC cover).
export function parseMp3Tags(arrayBuffer, fallbackName = 'Unknown audiobook') {
  const bytes = new Uint8Array(arrayBuffer)
  const out = { title: '', author: '', album: '', coverDataUrl: '', cover: null }
  const tagSize = id3TagSize(bytes)
  if (!tagSize) return out
  const major = bytes[3]
  let pos = 10
  const end = Math.min(bytes.length, tagSize)
  const dec = new TextDecoder('utf-8', { fatal: false })
  while (pos + 10 <= end) {
    const id = dec.decode(bytes.slice(pos, pos + 4))
    if (!/^[A-Z0-9]{4}$/.test(id)) break
    // v2.4 frame sizes are synchsafe; v2.3 and earlier are plain u32.
    const size = major >= 4
      ? ((bytes[pos + 4] & 0x7f) << 21 | (bytes[pos + 5] & 0x7f) << 14
        | (bytes[pos + 6] & 0x7f) << 7 | (bytes[pos + 7] & 0x7f))
      : ((bytes[pos + 4] << 24) | (bytes[pos + 5] << 16) | (bytes[pos + 6] << 8) | bytes[pos + 7])
    if (size <= 0 || pos + 10 + size > bytes.length) break
    if (['TIT2', 'TPE1', 'TALB'].includes(id)) {
      // First body byte is the encoding: 0 Latin-1, 1 UTF-16+BOM,
      // 2 UTF-16BE, 3 UTF-8. Ignoring it mojibakes non-ASCII tags.
      const enc = bytes[pos + 10]
      const body = bytes.slice(pos + 11, pos + 10 + size)
      let text = ''
      try {
        if (enc === 1) text = new TextDecoder(
          (body[0] === 0xff && body[1] === 0xfe) ? 'utf-16le' : 'utf-16be').decode(body)
        else if (enc === 2) text = new TextDecoder('utf-16be').decode(body)
        else if (enc === 3) text = dec.decode(body)
        else text = [...body].map((b) => String.fromCharCode(b)).join('')
      } catch { text = '' }
      text = cleanMetaText(text)
      if (id === 'TIT2' && isPlausibleTitle(text)) out.title = text
      if (id === 'TPE1' && isPlausibleTitle(text)) out.author = text
      if (id === 'TALB' && isPlausibleTitle(text)) out.album = text
    } else if (id === 'APIC' && !out.coverDataUrl) {
      const img = locateApicImage(bytes, pos + 10, pos + 10 + size)
      if (img) {
        // Copy: a subarray view would retain the whole tag buffer.
        out.cover = { bytes: bytes.slice(img.start, img.end), mime: img.mime }
        try { out.coverDataUrl = bytesToDataUrl(out.cover.bytes, img.mime) }
        catch { /* cover is best-effort */ }
      }
    }
    pos += 10 + size
  }
  out.titleFromFilename = !out.title
  if (!out.title) out.title = filenameTitle(fallbackName)
  return out
}

export function formatTime(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '--:--'
  const s = Math.floor(sec % 60)
  const m = Math.floor((sec / 60) % 60)
  const h = Math.floor(sec / 3600)
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}
