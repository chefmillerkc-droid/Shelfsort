// Network diagnostic probes (Casey, 2026-12-14): voices fail on
// every stack and sign-in hangs, while the phone browser downloads
// instantly. Hypothesis split: (a) the app cannot reach any network,
// (b) only the voice source is unreachable, (c) only one stack
// (CapacitorHttp native vs WebView fetch) is broken. Five sequential
// probes, 10s each, exact result lines — no guessing from a spinner.

// Static Capacitor import: dynamic import() hung on device
// (2026-12-14) — the diagnostic itself must not hang on plugin load.
import { Capacitor, CapacitorHttp } from '@capacitor/core'

export const NETWORK_PROBE_TIMEOUT_MS = 10_000

export const CORI_VOICE_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/' +
  'vits-piper-en_GB-cori-medium.tar.bz2'

export const NETWORK_PROBES = [
  { id: 'cap-example', stack: 'CapacitorHttp', method: 'GET',
    url: 'https://example.com', label: 'example.com' },
  { id: 'fetch-example', stack: 'fetch', method: 'GET',
    url: 'https://example.com', label: 'example.com' },
  { id: 'cap-cori-head', stack: 'CapacitorHttp', method: 'HEAD',
    url: CORI_VOICE_URL, label: 'Cori voice file (HEAD)' },
  { id: 'fetch-cori-head', stack: 'fetch', method: 'HEAD',
    url: CORI_VOICE_URL, label: 'Cori voice file (HEAD)' },
  { id: 'cap-google-certs', stack: 'CapacitorHttp', method: 'GET',
    url: 'https://www.googleapis.com/oauth2/v3/certs',
    label: 'googleapis.com certs' },
]

export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '? B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

// One verbatim result line. result: { ok, status, bytes, ms,
// errorName, errorMessage, finalUrl, contentLength }
export function formatProbeResult(index, probe, result) {
  const head = `${index + 1}. ${probe.stack} ${probe.method} ${probe.label} —`
  const ms = Number.isFinite(result?.ms) ? `${Math.round(result.ms)} ms` : '? ms'
  if (result?.ok) {
    const parts = [`OK ${result.status || '(no status)'}`]
    if (Number.isFinite(result.bytes)) parts.push(formatBytes(result.bytes))
    else if (Number.isFinite(result.contentLength)) {
      parts.push(`content-length ${formatBytes(result.contentLength)}`)
    }
    parts.push(ms)
    if (result.finalUrl && result.finalUrl !== probe.url) {
      parts.push(`final ${result.finalUrl}`)
    }
    return `${head} ${parts.join(' · ')}`
  }
  const name = result?.errorName || 'Error'
  const message = result?.errorMessage || 'unknown failure'
  const status = result?.status ? `HTTP ${result.status} · ` : ''
  return `${head} FAIL ${status}${name}: ${message} · ${ms}`
}

export function formatProbeReport(lines, { startedAt } = {}) {
  const when = startedAt ? new Date(startedAt).toISOString() : ''
  return [
    `ShelfSort network test${when ? ` ${when}` : ''}`,
    ...lines,
  ].join('\n')
}

function dataByteLength(data) {
  if (data == null) return 0
  if (typeof data === 'string') return new TextEncoder().encode(data).length
  if (data instanceof ArrayBuffer) return data.byteLength
  if (ArrayBuffer.isView(data)) return data.byteLength
  try { return JSON.stringify(data).length } catch { return 0 }
}

function headerValue(headers, name) {
  if (!headers) return null
  if (typeof headers.get === 'function') return headers.get(name)
  const key = Object.keys(headers).find(
    (k) => k.toLowerCase() === name.toLowerCase())
  return key ? headers[key] : null
}

function timeoutError(timeoutMs) {
  const err = new Error(`no response within ${timeoutMs / 1000} seconds`)
  err.name = 'TimeoutError'
  return err
}

// Race a promise against the probe deadline. The underlying
// CapacitorHttp request cannot be aborted; its late settlement is
// discarded (same pattern as the voice download guard).
export function withProbeTimeout(promise, timeoutMs) {
  let timer = null
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError(timeoutMs)), timeoutMs)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

async function runCapacitorProbe(probe, capacitorHttp, timeoutMs) {
  if (!capacitorHttp?.request) {
    throw Object.assign(
      new Error('CapacitorHttp unavailable in this build'),
      { name: 'UnavailableError' })
  }
  const res = await withProbeTimeout(capacitorHttp.request({
    url: probe.url,
    method: probe.method,
    responseType: 'text',
    connectTimeout: timeoutMs,
    readTimeout: timeoutMs,
  }), timeoutMs)
  const status = Number(res?.status || 0)
  const contentLength = Number(headerValue(res?.headers, 'content-length'))
  return {
    ok: status >= 200 && status < 400,
    status,
    bytes: probe.method === 'HEAD' ? undefined : dataByteLength(res?.data),
    contentLength: Number.isFinite(contentLength) && contentLength > 0
      ? contentLength : undefined,
    errorName: status >= 400 ? 'HttpError' : undefined,
    errorMessage: status >= 400 ? `server returned ${status}` : undefined,
  }
}

async function runFetchProbe(probe, fetchFn, timeoutMs) {
  if (typeof fetchFn !== 'function') {
    throw Object.assign(new Error('fetch unavailable'),
      { name: 'UnavailableError' })
  }
  const controller = typeof AbortController !== 'undefined'
    ? new AbortController() : null
  const timer = controller
    ? setTimeout(() => controller.abort(timeoutError(timeoutMs)), timeoutMs)
    : null
  try {
    const res = await withProbeTimeout(
      fetchFn(probe.url, { method: probe.method, signal: controller?.signal }),
      timeoutMs)
    const status = Number(res?.status || 0)
    const contentLength = Number(res?.headers?.get?.('content-length'))
    let bytes
    if (probe.method !== 'HEAD' && typeof res?.arrayBuffer === 'function') {
      bytes = (await withProbeTimeout(res.arrayBuffer(), timeoutMs)).byteLength
    }
    return {
      ok: status >= 200 && status < 400,
      status,
      bytes,
      contentLength: Number.isFinite(contentLength) && contentLength > 0
        ? contentLength : undefined,
      finalUrl: res?.url || undefined,
      errorName: status >= 400 ? 'HttpError' : undefined,
      errorMessage: status >= 400 ? `server returned ${status}` : undefined,
    }
  } catch (err) {
    // AbortController abort surfaces as AbortError; report the
    // deadline plainly instead.
    if (err?.name === 'AbortError') throw timeoutError(timeoutMs)
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// Sequential by design: parallel probes would blur which stack/host
// hung. onLine(line, index) fires as each probe settles so the UI
// shows progress instead of a silent spinner.
export async function runNetworkProbes({
  probes = NETWORK_PROBES,
  capacitorHttp = null,
  fetchFn = globalThis.fetch,
  timeoutMs = NETWORK_PROBE_TIMEOUT_MS,
  onLine = null,
  now = () => performance.now(),
} = {}) {
  const lines = []
  for (let i = 0; i < probes.length; i++) {
    const probe = probes[i]
    const start = now()
    let result
    try {
      result = probe.stack === 'CapacitorHttp'
        ? await runCapacitorProbe(probe, capacitorHttp, timeoutMs)
        : await runFetchProbe(probe, fetchFn, timeoutMs)
    } catch (err) {
      result = {
        ok: false,
        errorName: err?.name || 'Error',
        errorMessage: String(err?.message || err),
      }
    }
    result.ms = now() - start
    const line = formatProbeResult(i, probe, result)
    lines.push(line)
    onLine?.(line, i)
  }
  return lines
}

// Load the real CapacitorHttp on native; null on web/dev (probe 1/3/5
// then report UnavailableError verbatim instead of pretending).
// Synchronous: CapacitorHttp is a registerPlugin Proxy (thenable —
// see getDriveAuthPlugin in drive.js). Returning it from an async
// function made `await loadCapacitorHttp()` hang forever, so probe 1
// never started. Callers must not await the result either.
export function loadCapacitorHttp() {
  try {
    return Capacitor?.isNativePlatform?.() ? CapacitorHttp : null
  } catch {
    return null
  }
}
