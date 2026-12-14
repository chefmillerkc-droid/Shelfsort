// Range/slice-based ZIP reader for very large archives (CBZ).
//
// Why this exists (Casey, 2026-12-14): a 2.01GB Trial of Gambit CBZ
// imported to the Local shelf fine, then failed to open with
// NotReadableError ("The requested file could not be read…"). The
// old path did blob.arrayBuffer() on the WHOLE archive and handed it
// to JSZip — Chrome refuses whole-Blob reads around 2GB, and even
// below that the compressed bytes sat in RAM. This reader never
// reads the whole file:
//   1. tail slice (<=64KiB+22) -> End Of Central Directory
//   2. ZIP64 locator + ZIP64 EOCD when present / fields saturated
//      (a >2GB archive, or one with >65535 entries, is ZIP64)
//   3. central directory read in bounded chunks -> entry index
//   4. per page: local-header slice + entry-data slice; stored
//      entries are returned as a Blob slice (zero copy), deflated
//      entries stream through DecompressionStream('deflate-raw').
//
// Source is any Blob-like { size, slice(start,end) -> Blob|Promise<Blob> } so a
// disk-backed fetch Blob works and tests can fake a >2GB file.

const SIG_LOCAL = 0x04034b50
const SIG_CENTRAL = 0x02014b50
const SIG_EOCD = 0x06054b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_ZIP64_LOCATOR = 0x07064b50
const CD_CHUNK = 4 * 1024 * 1024

export function asBlobLike(source) {
  if (!source) throw new Error('No archive data')
  if (typeof source.slice === 'function' && typeof source.size === 'number') return source
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return new Blob([source])
  throw new Error('Unsupported archive source')
}

async function readRange(source, start, end) {
  const s = Math.max(0, start)
  const e = Math.min(source.size, end)
  if (e <= s) return new Uint8Array(0)
  return new Uint8Array(await (await source.slice(s, e)).arrayBuffer())
}

function u64(view, off, what) {
  const v = view.getBigUint64(off, true)
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`ZIP64 ${what} too large: ${v}`)
  return Number(v)
}

function decodeName(bytes, flags) {
  // Flag bit 11 = UTF-8. Most CBZ writers set it or use ASCII;
  // fall back to Latin-1 byte-per-char rather than failing the open.
  try {
    return new TextDecoder('utf-8', { fatal: !(flags & 0x800) }).decode(bytes)
  } catch {
    return [...bytes].map((b) => String.fromCharCode(b)).join('')
  }
}

// ZIP64 extra field (0x0001): 8-byte values, in order, ONLY for the
// central-directory fields that were saturated (0xFFFFFFFF / 0xFFFF).
function applyZip64Extra(entry, extra) {
  let off = 0
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength)
  while (off + 4 <= extra.length) {
    const id = view.getUint16(off, true)
    const len = view.getUint16(off + 2, true)
    const body = off + 4
    if (id === 0x0001) {
      let p = body
      const take = () => { const v = u64(view, p, 'entry field'); p += 8; return v }
      if (entry.uncompressedSize === 0xffffffff) entry.uncompressedSize = take()
      if (entry.compressedSize === 0xffffffff) entry.compressedSize = take()
      if (entry.localHeaderOffset === 0xffffffff) entry.localHeaderOffset = take()
      if (entry.diskStart === 0xffff) { entry.diskStart = view.getUint32(p, true); p += 4 }
    }
    off = body + len
  }
}

async function locateCentralDirectory(source) {
  const size = source.size
  if (size < 22) throw new Error('Not a ZIP archive (file too small)')
  const tailLen = Math.min(size, 22 + 0xffff)
  const tail = await readRange(source, size - tailLen, size)
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)
  let eocdAt = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === SIG_EOCD &&
        i + 22 + view.getUint16(i + 20, true) === tail.length) { eocdAt = i; break }
  }
  if (eocdAt < 0) throw new Error('Not a ZIP archive (no end-of-central-directory record — file may be truncated)')
  let entries = view.getUint16(eocdAt + 10, true)
  let cdSize = view.getUint32(eocdAt + 12, true)
  let cdOffset = view.getUint32(eocdAt + 16, true)

  // ZIP64 locator sits immediately before the EOCD when present.
  const eocdAbs = size - tailLen + eocdAt
  const saturated = entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff
  let locator = null
  if (eocdAbs >= 20) {
    const loc = eocdAt >= 20 ? tail.subarray(eocdAt - 20, eocdAt)
      : await readRange(source, eocdAbs - 20, eocdAbs)
    const lv = new DataView(loc.buffer, loc.byteOffset, loc.byteLength)
    if (lv.getUint32(0, true) === SIG_ZIP64_LOCATOR) {
      locator = { zip64EocdOffset: u64(lv, 8, 'EOCD offset'), totalDisks: lv.getUint32(16, true) }
    }
  }
  if (locator || saturated) {
    if (!locator) throw new Error('ZIP64 archive is missing its ZIP64 locator record (file may be truncated)')
    const rec = await readRange(source, locator.zip64EocdOffset, locator.zip64EocdOffset + 56)
    if (rec.length < 56) throw new Error('ZIP64 end-of-central-directory record is truncated')
    const rv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength)
    if (rv.getUint32(0, true) !== SIG_ZIP64_EOCD) {
      throw new Error('ZIP64 end-of-central-directory record not found where the locator points')
    }
    entries = u64(rv, 32, 'entry count')
    cdSize = u64(rv, 40, 'central directory size')
    cdOffset = u64(rv, 48, 'central directory offset')
  }
  if (cdOffset + cdSize > size) throw new Error('ZIP central directory runs past end of file (archive may be truncated)')
  return { entries, cdSize, cdOffset }
}

function parseCentralEntry(buf, off) {
  // Returns { entry, next } or null when more bytes are needed.
  if (buf.length - off < 46) return null
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (view.getUint32(off, true) !== SIG_CENTRAL) {
    throw new Error('Corrupt ZIP central directory (bad entry signature)')
  }
  const nameLen = view.getUint16(off + 28, true)
  const extraLen = view.getUint16(off + 30, true)
  const commentLen = view.getUint16(off + 32, true)
  const total = 46 + nameLen + extraLen + commentLen
  if (buf.length - off < total) return null
  const flags = view.getUint16(off + 8, true)
  const entry = {
    name: decodeName(buf.subarray(off + 46, off + 46 + nameLen), flags),
    flags,
    method: view.getUint16(off + 10, true),
    compressedSize: view.getUint32(off + 20, true),
    uncompressedSize: view.getUint32(off + 24, true),
    diskStart: view.getUint16(off + 34, true),
    localHeaderOffset: view.getUint32(off + 42, true),
  }
  applyZip64Extra(entry, buf.subarray(off + 46 + nameLen, off + 46 + nameLen + extraLen))
  entry.isDir = entry.name.endsWith('/')
  return { entry, next: off + total }
}

export async function openZipRange(rawSource) {
  const source = asBlobLike(rawSource)
  const { entries: expected, cdSize, cdOffset } = await locateCentralDirectory(source)
  const entries = []
  let carry = new Uint8Array(0)
  let pos = cdOffset
  const cdEnd = cdOffset + cdSize
  while (pos < cdEnd) {
    const chunk = await readRange(source, pos, Math.min(cdEnd, pos + CD_CHUNK))
    if (!chunk.length) break
    pos += chunk.length
    const buf = carry.length ? concat(carry, chunk) : chunk
    let off = 0
    for (;;) {
      const parsed = parseCentralEntry(buf, off)
      if (!parsed) break
      entries.push(parsed.entry)
      off = parsed.next
    }
    carry = buf.subarray(off)
  }
  if (carry.length) throw new Error('ZIP central directory is truncated')
  if (expected && entries.length !== expected) {
    throw new Error(`ZIP central directory lists ${expected} entries but ${entries.length} could be read`)
  }
  const byName = new Map(entries.map((e) => [e.name, e]))

  async function extract(entry, type = 'application/octet-stream') {
    if (entry.flags & 0x1) throw new Error('Encrypted ZIP entries are not supported (password-protected archive)')
    const head = await readRange(source, entry.localHeaderOffset, entry.localHeaderOffset + 30)
    if (head.length < 30) throw new Error(`Page entry "${entry.name}" is truncated`)
    const hv = new DataView(head.buffer, head.byteOffset, head.byteLength)
    if (hv.getUint32(0, true) !== SIG_LOCAL) {
      throw new Error(`Page entry "${entry.name}" has a corrupt local header`)
    }
    const dataStart = entry.localHeaderOffset + 30 +
      hv.getUint16(26, true) + hv.getUint16(28, true)
    const dataEnd = dataStart + entry.compressedSize
    if (dataEnd > source.size) throw new Error(`Page entry "${entry.name}" runs past end of file (archive may be truncated)`)
    const data = await source.slice(dataStart, dataEnd) // Blob or Promise<Blob> (Drive range source)
    if (entry.method === 0) {
      // Stored: hand back the slice itself — no copy, any size.
      return type && data.type !== type ? new Blob([data], { type }) : data
    }
    if (entry.method === 8) {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('This device cannot inflate ZIP entries (no DecompressionStream)')
      }
      const stream = data.stream().pipeThrough(new DecompressionStream('deflate-raw'))
      const blob = await new Response(stream).blob()
      return type && blob.type !== type ? new Blob([blob], { type }) : blob
    }
    throw new Error(`Unsupported ZIP compression method ${entry.method} for "${entry.name}"`)
  }

  return { source, entries, byName, extract }
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}
