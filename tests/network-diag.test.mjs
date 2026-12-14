// Network diagnostic tests: pure result formatting + sequential
// probe runner with fake stacks (device network itself is Casey's
// phone; these prove lines, timeouts, and ordering).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  NETWORK_PROBES,
  formatBytes,
  formatProbeResult,
  formatProbeReport,
  runNetworkProbes,
  loadCapacitorHttp,
} from '../src/lib/networkDiag.js'

test('probe set splits stack x host in order', () => {
  assert.deepEqual(
    NETWORK_PROBES.map((p) => `${p.stack} ${p.method} ${p.label}`),
    [
      'CapacitorHttp GET example.com',
      'fetch GET example.com',
      'CapacitorHttp HEAD Cori voice file (HEAD)',
      'fetch HEAD Cori voice file (HEAD)',
      'CapacitorHttp GET googleapis.com certs',
    ])
  // HEAD for the voice file: never pull 67MB in a diagnostic.
  assert.equal(NETWORK_PROBES[2].method, 'HEAD')
  assert.equal(NETWORK_PROBES[3].method, 'HEAD')
})

test('formatBytes', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(559), '559 B')
  assert.equal(formatBytes(2048), '2.0 KB')
  assert.equal(formatBytes(67_260_000), '64.1 MB')
  assert.equal(formatBytes(undefined), '? B')
})

test('formatProbeResult OK line carries status, bytes, ms', () => {
  const line = formatProbeResult(0, NETWORK_PROBES[0],
    { ok: true, status: 200, bytes: 559, ms: 123.4 })
  assert.equal(line,
    '1. CapacitorHttp GET example.com — OK 200 · 559 B · 123 ms')
})

test('formatProbeResult HEAD line carries content-length', () => {
  const line = formatProbeResult(2, NETWORK_PROBES[2],
    { ok: true, status: 200, contentLength: 67_260_000, ms: 456 })
  assert.equal(line,
    '3. CapacitorHttp HEAD Cori voice file (HEAD) — ' +
    'OK 200 · content-length 64.1 MB · 456 ms')
})

test('formatProbeResult FAIL line carries error class and message', () => {
  const line = formatProbeResult(1, NETWORK_PROBES[1], {
    ok: false, errorName: 'TimeoutError',
    errorMessage: 'no response within 10 seconds', ms: 10_002,
  })
  assert.equal(line,
    '2. fetch GET example.com — FAIL TimeoutError: ' +
    'no response within 10 seconds · 10002 ms')
})

test('formatProbeResult FAIL HTTP status line', () => {
  const line = formatProbeResult(4, NETWORK_PROBES[4], {
    ok: false, status: 403, errorName: 'HttpError',
    errorMessage: 'server returned 403', ms: 88,
  })
  assert.match(line, /FAIL HTTP 403 · HttpError: server returned 403/)
})

test('formatProbeReport is copyable verbatim block', () => {
  const report = formatProbeReport(['a', 'b'],
    { startedAt: Date.parse('2026-12-14T11:28:00Z') })
  assert.equal(report,
    'ShelfSort network test 2026-12-14T11:28:00.000Z\na\nb')
})

test('runner: sequential, lines in order, onLine per probe', async () => {
  const order = []
  const capacitorHttp = {
    request: async ({ url, method }) => {
      order.push(`cap ${method} ${url}`)
      return {
        status: 200,
        data: method === 'HEAD' ? '' : 'hello',
        headers: { 'Content-Length': '67260000' },
      }
    },
  }
  const fetchFn = async (url, { method }) => {
    order.push(`fetch ${method} ${url}`)
    return {
      status: 200, url,
      headers: { get: () => '67260000' },
      arrayBuffer: async () => new ArrayBuffer(559),
    }
  }
  const seen = []
  const lines = await runNetworkProbes({
    capacitorHttp, fetchFn, timeoutMs: 1000,
    onLine: (line) => seen.push(line),
  })
  assert.equal(lines.length, 5)
  assert.deepEqual(seen, lines)
  assert.match(lines[0], /^1\. CapacitorHttp GET example\.com — OK 200 · 5 B · \d+ ms$/)
  assert.match(lines[1], /^2\. fetch GET example\.com — OK 200 · 559 B · \d+ ms$/)
  assert.match(lines[2], /OK 200 · content-length 64\.1 MB/)
  assert.match(lines[4], /^5\. CapacitorHttp GET googleapis\.com certs — OK 200/)
  // Sequential: cap example, fetch example, cap HEAD, fetch HEAD, cap certs.
  assert.deepEqual(order.map((s) => s.split(' ').slice(0, 2).join(' ')),
    ['cap GET', 'fetch GET', 'cap HEAD', 'fetch HEAD', 'cap GET'])
})

test('runner: hung probe times out named, later probes still run', async () => {
  const capacitorHttp = { request: () => new Promise(() => {}) }
  const fetchFn = async (url) => ({
    status: 200, url,
    headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(1),
  })
  const lines = await runNetworkProbes({
    capacitorHttp, fetchFn, timeoutMs: 30,
  })
  assert.match(lines[0], /FAIL TimeoutError: no response within 0\.03 seconds/)
  assert.match(lines[1], /OK 200/)
  assert.match(lines[2], /FAIL TimeoutError/)
  assert.match(lines[4], /FAIL TimeoutError/)
})

test('runner: missing CapacitorHttp reports unavailable, fetch still runs', async () => {
  const fetchFn = async (url) => ({
    status: 200, url,
    headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(1),
  })
  const lines = await runNetworkProbes({
    capacitorHttp: null, fetchFn, timeoutMs: 1000,
  })
  assert.match(lines[0], /FAIL UnavailableError: CapacitorHttp unavailable/)
  assert.match(lines[1], /OK 200/)
})

test('runner: fetch rejection surfaces real error class/message', async () => {
  const capacitorHttp = {
    request: async () => ({ status: 200, data: 'x', headers: {} }),
  }
  const fetchFn = async () => {
    throw Object.assign(new Error('Failed to fetch'), { name: 'TypeError' })
  }
  const lines = await runNetworkProbes({
    capacitorHttp, fetchFn, timeoutMs: 1000,
  })
  assert.match(lines[1], /FAIL TypeError: Failed to fetch/)
  assert.match(lines[3], /FAIL TypeError: Failed to fetch/)
})

test('loadCapacitorHttp is synchronous (thenable proxy must not be awaited)', () => {
  // On web/dev it returns null immediately — crucially not a Promise:
  // async-returning the CapacitorHttp proxy hung probe 1 forever.
  const http = loadCapacitorHttp()
  assert.equal(http instanceof Promise, false)
  assert.equal(http, null)
})
