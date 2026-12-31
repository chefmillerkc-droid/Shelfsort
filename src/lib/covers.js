// Lazy progressive cover pipeline (Casey, 2026-12-14): Drive items
// showed placeholder covers everywhere except Book Covers matches.
// Visible cards queue extraction; bytes come from Drive RANGE
// requests, never a full download:
//   EPUB  zip central directory (tail range) -> container/OPF ->
//         cover manifest entry range
//   CBZ   zip central directory -> first image page range
//   M4B   head range (moov usually front); tail scan for moov when
//         it sits at the end -> covr image
//   MP3   ID3 tag range -> APIC image
//   CBR   skipped lazy (RAR has no cheap range index; cover comes
//         on open) — placeholder until then
//   PDF   pdf.js range transport -> first page render (chunks only)
// Book Covers folder matches keep priority in App.jsx; this is the
// fallback. Thumbnails cache under extractedCoverId(item).

import { openZipRange } from './zipRange.js'
import { parseAudio, parseMp3Tags, id3TagSize, sniffImageMime } from './audio.js'
import { naturalCompare } from './catalogDrive.js'

export const EXTRACTABLE_FORMATS = new Set(['epub', 'cbz', 'm4b', 'm4a', 'mp3', 'pdf'])
export const extractedCoverId = (item) => `cover-extract:${item?.id}`
const MAX_IMAGE_BYTES = 16 * 1024 * 1024
const HEAD_BYTES = 4 * 1024 * 1024
const TAIL_BYTES = 8 * 1024 * 1024
const MAX_ID3_BYTES = 12 * 1024 * 1024

// Concurrency-limited, deduped cover queue. Failures are remembered
// for the session: a broken cover resolves null once, never a retry
// storm on every scroll. load(key, payload) -> value|null.
export function createCoverQueue({ concurrency = 3, load }) {
  const pending = new Map()
  const failed = new Set()
  const waiting = []
  let active = 0
  const pump = () => {
    while (active < concurrency && waiting.length) {
      const job = waiting.shift()
      active++
      Promise.resolve()
        .then(() => load(job.key, job.payload))
        .then((v) => { if (!v) failed.add(job.key); job.resolve(v || null) })
        .catch(() => { failed.add(job.key); job.resolve(null) })
        .finally(() => { active--; pending.delete(job.key); pump() })
    }
  }
  return {
    request(key, payload) {
      if (!key || failed.has(key)) return Promise.resolve(null)
      if (pending.has(key)) return pending.get(key)
      const p = new Promise((resolve) => { waiting.push({ key, payload, resolve }); pump() })
      pending.set(key, p)
      return p
    },
    get activeCount() { return active },
    get queuedCount() { return waiting.length },
    failed,
  }
}

// Blob-like source backed by range fetches: zipRange reads tail/CD/
// entry slices, each becoming one Drive Range request.
export function remoteRangeSource(item, rangeFetch) {
  return {
    size: Number(item?.size) || 0,
    slice: (start, end) => rangeFetch(item, start, end),
  }
}

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|avif)$/i
const mimeOf = (name) =>
  /\.png$/i.test(name) ? 'image/png'
  : /\.webp$/i.test(name) ? 'image/webp'
  : /\.gif$/i.test(name) ? 'image/gif'
  : /\.avif$/i.test(name) ? 'image/avif' : 'image/jpeg'

export function pickCbzCoverEntry(entries) {
  const images = (entries || []).filter((e) =>
    !e.isDir && IMAGE_EXT.test(e.name) &&
    !e.name.includes('__MACOSX') && !/(^|\/)\./.test(e.name) &&
    e.uncompressedSize > 0 && e.uncompressedSize <= MAX_IMAGE_BYTES)
  images.sort((a, b) => naturalCompare(a.name, b.name))
  return images[0] || null
}

function attr(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"|\\b${name}\\s*=\\s*'([^']*)'`).exec(tag)
  return m ? (m[1] ?? m[2] ?? '') : ''
}
function joinPaths(baseDir, href) {
  const out = []
  for (const seg of ((baseDir ? `${baseDir}/` : '') + href).split('/')) {
    if (seg === '.' || seg === '') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return out.join('/')
}

// EPUB cover href from OPF text (regex, no DOMParser so it runs in
// tests): properties=cover-image, then <meta name=cover>, then a
// manifest id/href mentioning cover, then any image named cover.*.
export function pickEpubCoverPath(opfText, opfDir = '') {
  const items = [...String(opfText || '').matchAll(/<item\b[^>]*>/gi)].map((m) => ({
    id: attr(m[0], 'id'), href: attr(m[0], 'href'),
    properties: attr(m[0], 'properties'), mediaType: attr(m[0], 'media-type'),
  })).filter((i) => i.href)
  const resolve = (href) => {
    let h = href.split('#')[0]
    try { h = decodeURIComponent(h) } catch { /* keep raw */ }
    return joinPaths(opfDir, h)
  }
  const byProps = items.find((i) => /\bcover-image\b/.test(i.properties))
  if (byProps) return resolve(byProps.href)
  const meta = /<meta\b[^>]*\bname\s*=\s*["']cover["'][^>]*>/i.exec(opfText || '')
  if (meta) {
    const target = items.find((i) => i.id === attr(meta[0], 'content'))
    if (target) return resolve(target.href)
  }
  const named = items.find((i) => /cover/i.test(i.id) || /cover/i.test(i.href))
  if (named && IMAGE_EXT.test(named.href)) return resolve(named.href)
  const image = items.find((i) => i.mediaType.startsWith('image/') && /cover/i.test(i.href))
  return image ? resolve(image.href) : null
}

async function zipCover(item, rangeFetch) {
  const zip = await openZipRange(remoteRangeSource(item, rangeFetch))
  if (item.format === 'cbz') {
    const entry = pickCbzCoverEntry(zip.entries)
    return entry ? zip.extract(entry, mimeOf(entry.name)) : null
  }
  // EPUB
  const container = zip.byName.get('META-INF/container.xml')
  if (!container) return null
  const containerText = await (await zip.extract(container)).text()
  const opfPath = attr(/<rootfile\b[^>]*>/i.exec(containerText)?.[0] || '', 'full-path')
  const opfEntry = opfPath && zip.byName.get(opfPath)
  if (!opfEntry) return null
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : ''
  let coverPath = pickEpubCoverPath(await (await zip.extract(opfEntry)).text(), opfDir)
  if (!coverPath) {
    const fallback = zip.entries.find((e) => !e.isDir && IMAGE_EXT.test(e.name) && /cover/i.test(e.name))
    coverPath = fallback?.name || null
  }
  const entry = coverPath && zip.byName.get(coverPath)
  if (!entry || entry.uncompressedSize > MAX_IMAGE_BYTES) return null
  return zip.extract(entry, mimeOf(entry.name))
}

function coverFromDataUrl(dataUrl) {
  if (!dataUrl) return null
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl)
  if (!m) return null
  const binary = atob(m[2])
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: m[1] })
}

// moov-at-end M4Bs: scan the tail range for 'moov' box starts and
// parse from there; covr offsets are relative, so a truncated mdat
// before it does not matter.
function moovTailCover(bytes) {
  for (let i = 4; i + 4 <= bytes.length; i++) {
    if (bytes[i] === 0x6d && bytes[i + 1] === 0x6f && bytes[i + 2] === 0x6f && bytes[i + 3] === 0x76) {
      try {
        const meta = parseAudio(bytes.buffer.slice(bytes.byteOffset + i - 4, bytes.byteOffset + bytes.length))
        const blob = coverFromDataUrl(meta.coverDataUrl)
        if (blob) return blob
      } catch { /* keep scanning */ }
    }
  }
  return null
}

async function audioCover(item, rangeFetch) {
  const size = Number(item.size) || 0
  if (item.format === 'mp3') {
    const head = new Uint8Array(await (await rangeFetch(item, 0, Math.min(size || 65536, 65536))).arrayBuffer())
    const tagSize = id3TagSize(head)
    if (!tagSize || tagSize > MAX_ID3_BYTES) return null
    const tag = tagSize <= head.length ? head
      : new Uint8Array(await (await rangeFetch(item, 0, tagSize)).arrayBuffer())
    const tags = parseMp3Tags(tag.buffer.slice(tag.byteOffset, tag.byteOffset + tag.length), item.name)
    return tags.cover ? new Blob([tags.cover.bytes], { type: tags.cover.mime }) : null
  }
  const headLen = Math.min(size || HEAD_BYTES, HEAD_BYTES)
  const head = new Uint8Array(await (await rangeFetch(item, 0, headLen)).arrayBuffer())
  const fromHead = coverFromDataUrl(
    parseAudio(head.buffer.slice(head.byteOffset, head.byteOffset + head.length), item.name).coverDataUrl)
  if (fromHead || size <= headLen) return fromHead
  const tailStart = Math.max(headLen, size - TAIL_BYTES)
  const tail = new Uint8Array(await (await rangeFetch(item, tailStart, size)).arrayBuffer())
  return moovTailCover(tail)
}

async function pdfCover(item, rangeFetch) {
  const { pdfCoverBlob } = await import('./pdf.js')
  return pdfCoverBlob(Number(item.size), (start, end) => rangeFetch(item, start, end))
}

// rangeFetch(item, start, end) -> Promise<Blob> of [start, end).
// Returns an image Blob or null (placeholder). Never throws.
export async function extractCoverBlob(item, { rangeFetch } = {}) {
  try {
    if (!item || !rangeFetch || !EXTRACTABLE_FORMATS.has(item.format)) return null
    if (!item.size) return null
    const blob = (item.format === 'epub' || item.format === 'cbz')
      ? await zipCover(item, rangeFetch)
      : item.format === 'pdf'
        ? await pdfCover(item, rangeFetch)
        : await audioCover(item, rangeFetch)
    if (!blob || !blob.size || blob.size > MAX_IMAGE_BYTES) return null
    if (!blob.type.startsWith('image/')) {
      const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer())
      const mime = sniffImageMime(head)
      if (!mime) return null
      return new Blob([blob], { type: mime })
    }
    return blob
  } catch { return null }
}
