import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  nativeLoginOptions,
  nativeStageError,
  clientIdSuffix,
  driveAuthScopes,
  authorizationStageError,
  isDriveAuthUnavailable,
  AUTHORIZATION_TIMEOUT_MS,
  authorizationTimeoutError,
  authorizeWithTimeout,
  isAuthorizationTimeout,
  signInNativeAuthorizationClient,
  DRIVE_FILE_ONLY_SCOPES,
  getDriveAuthPlugin,
  getSigningInfo,
  USERINFO_TIMEOUT_MS,
  downloadRange,
  setAccessToken,
  rangeIgnoredLimit,
} from '../src/lib/drive.js'

const config = {
  clientId: '1234567890-abcdef.apps.googleusercontent.com',
  positionsScopes: ['drive.readonly', 'drive.file'],
}

test('step 2 native login options carry Drive scopes, Family Link safe', () => {
  const opts = nativeLoginOptions(config)
  assert.deepEqual(opts.scopes, ['drive.readonly', 'drive.file'])
  assert.equal(opts.style, 'bottom')
  assert.equal(opts.filterByAuthorizedAccounts, false)
  assert.equal(opts.autoSelectEnabled, false)
})

test('step 1 native login options omit scopes entirely', () => {
  const opts = nativeLoginOptions(config, { driveScopes: false })
  assert.equal('scopes' in opts, false)
  assert.equal(opts.style, 'bottom')
  assert.equal(opts.filterByAuthorizedAccounts, false)
  assert.equal(opts.autoSelectEnabled, false)
})

test('stage errors name the failing step and client suffix only', () => {
  const err = new Error('Google Sign-In failed: [16] Account reauth failed')
  const step1 = nativeStageError(1, err, config)
  assert.match(step1.message, /Step 1 \(account sign-in, no Drive scopes\) failed/)
  assert.match(step1.message, /\[16\] Account reauth failed/)
  assert.match(step1.message, /webClientId …abcdef/)
  assert.doesNotMatch(step1.message, /1234567890-/)

  const step2 = nativeStageError(2, err, config)
  assert.match(step2.message, /Step 2 \(Drive authorization\) failed/)
  assert.match(step2.message, /Account sign-in worked/)
})

test('clientIdSuffix handles missing id', () => {
  assert.equal(clientIdSuffix({ clientId: '' }), '(none set)')
  assert.equal(clientIdSuffix({}), '(none set)')
  assert.equal(clientIdSuffix(config), '…abcdef')
})

test('AuthorizationClient scopes are both Drive scopes, copied', () => {
  const scopes = driveAuthScopes(config)
  assert.deepEqual(scopes, ['drive.readonly', 'drive.file'])
  scopes.push('mutated')
  assert.deepEqual(config.positionsScopes, ['drive.readonly', 'drive.file'])
})

test('AuthorizationClient error labels stage, real cause, suffix only', () => {
  const err = authorizationStageError(
    new Error('ApiException [statusCode=10]: DEVELOPER_ERROR'), config)
  assert.match(err.message, /AuthorizationClient Drive authorization failed/)
  assert.match(err.message, /statusCode=10/)
  assert.match(err.message, /webClientId …abcdef/)
  assert.doesNotMatch(err.message, /1234567890-/)
})

test('plugin-absent classification (no SocialLogin fallback remains)', () => {
  assert.equal(isDriveAuthUnavailable(new Error('"ShelfSortDriveAuth" plugin is not implemented on android')), true)
  assert.equal(isDriveAuthUnavailable(new Error('ShelfSortDriveAuth plugin unavailable (not native)')), true)
  assert.equal(isDriveAuthUnavailable(new Error('ApiException [statusCode=10]: DEVELOPER_ERROR')), false)
  assert.equal(isDriveAuthUnavailable(new Error('Drive authorization was cancelled or denied (resultCode=0)')), false)
})

test('authorize timeout: 60s named-stage error, no Credential Manager fallback', () => {
  assert.equal(AUTHORIZATION_TIMEOUT_MS, 60_000)
  const err = authorizationTimeoutError(config)
  assert.match(
    err.message,
    /AuthorizationClient sign-in timed out after 60 seconds — no account picker\/consent appeared/,
  )
  // No baked-in guesses: network test 2026-12-14 proved native network
  // fine, so the timeout must not claim it may be blocked.
  assert.doesNotMatch(err.message, /network access|Play services may be blocked/)
  assert.match(err.message, /stage name is the clue/)
  assert.match(err.message, /webClientId …abcdef/)
  assert.equal(isAuthorizationTimeout(err), true)
  // signInNative falls back only on plugin-absent; a timeout must not.
  assert.equal(isDriveAuthUnavailable(err), false)
})

test('authorizeWithTimeout: hangs reject, fast settle passes through', async () => {
  const hanging = { authorize: () => new Promise(() => {}) }
  await assert.rejects(
    () => authorizeWithTimeout(hanging, ['drive.readonly'], config, { timeoutMs: 20 }),
    (err) => isAuthorizationTimeout(err) && /no account picker/.test(err.message),
  )
  const ok = { authorize: async ({ scopes }) => ({ accessToken: 'tok', scopes }) }
  assert.deepEqual(
    await authorizeWithTimeout(ok, ['drive.readonly'], config, { timeoutMs: 1000 }),
    { accessToken: 'tok', scopes: ['drive.readonly'] },
  )
  const denied = { authorize: async () => { throw new Error('ApiException [statusCode=10]') } }
  await assert.rejects(
    () => authorizeWithTimeout(denied, [], config, { timeoutMs: 1000 }),
    /statusCode=10/,
  )
  // Late native resolution after the deadline is discarded.
  let release
  const late = { authorize: () => new Promise((r) => { release = r }) }
  const raced = authorizeWithTimeout(late, [], config, { timeoutMs: 20 })
  await assert.rejects(raced, (err) => isAuthorizationTimeout(err))
  release({ accessToken: 'late-token' })
  await new Promise((r) => setTimeout(r, 30))
})


test('whole-flow deadline: plugin-create hang times out naming its stage', async () => {
  const stages = []
  await assert.rejects(
    () => signInNativeAuthorizationClient(config, {
      pluginFactory: () => new Promise(() => {}),
      onStage: (label) => stages.push(label),
      timeoutMs: 20,
    }),
    (err) => isAuthorizationTimeout(err)
      && err.stage === 'plugin-create'
      && /sign-in plugin was never created/.test(err.message),
  )
  assert.deepEqual(stages, ['Creating Google sign-in plugin…'])
})

test('whole-flow deadline: authorize hang times out naming its stage', async () => {
  const stages = []
  await assert.rejects(
    () => signInNativeAuthorizationClient(config, {
      pluginFactory: async () => ({ authorize: () => new Promise(() => {}) }),
      onStage: (label) => stages.push(label),
      timeoutMs: 20,
    }),
    (err) => isAuthorizationTimeout(err)
      && err.stage === 'authorize'
      && /no account picker\/consent appeared/.test(err.message),
  )
  assert.deepEqual(stages, [
    'Creating Google sign-in plugin…',
    'Waiting for Google account picker / consent…',
  ])
})

test('userinfo hang aborts at its budget and never blocks the token', async () => {
  assert.equal(USERINFO_TIMEOUT_MS, 10_000)
  const stages = []
  const started = Date.now()
  const result = await signInNativeAuthorizationClient(config, {
    pluginFactory: async () => ({
      authorize: async () => ({ accessToken: 'tok-1', grantedScopes: ['drive.readonly'] }),
    }),
    onStage: (label) => stages.push(label),
    timeoutMs: 1000,
    userinfoTimeoutMs: 20,
    // Fetch that only settles when its AbortSignal fires.
    fetchImpl: (url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('aborted'); err.name = 'AbortError'; reject(err)
      })
    }),
  })
  assert.equal(result.accessToken, 'tok-1')
  assert.equal(result.profile, null)
  assert.ok(Date.now() - started < 500, 'profile abort must return promptly')
  assert.equal(stages.at(-1), 'Fetching Google profile…')
})

test('userinfo success returns profile; plugin-absent still falls through', async () => {
  const result = await signInNativeAuthorizationClient(config, {
    pluginFactory: async () => ({
      authorize: async () => ({ accessToken: 'tok-2', grantedScopes: [] }),
    }),
    timeoutMs: 1000,
    fetchImpl: async () => ({ ok: true, json: async () => ({ email: 'a@b.c' }) }),
  })
  assert.equal(result.profile.email, 'a@b.c')
  await assert.rejects(
    () => signInNativeAuthorizationClient(config, {
      pluginFactory: async () => ({
        authorize: async () => {
          throw new Error('"ShelfSortDriveAuth" plugin is not implemented on android')
        },
      }),
      timeoutMs: 1000,
    }),
    (err) => isDriveAuthUnavailable(err),
  )
})

test('thenable plugin proxy: sync factory result is never awaited', async () => {
  // registerPlugin proxies answer 'then' with a method wrapper, so
  // they are thenables: awaiting one (or returning it from an async
  // function) hangs forever — the device stage=plugin-load hang.
  // The flow must take the sync factory result as-is.
  const proxyLike = {
    then() { throw new Error('proxy.then must never be called by promise adoption') },
    authorize: async () => ({ accessToken: 'tok-proxy', grantedScopes: [] }),
  }
  const result = await signInNativeAuthorizationClient(config, {
    pluginFactory: () => proxyLike, // sync, like getDriveAuthPlugin
    timeoutMs: 1000,
    fetchImpl: async () => ({ ok: false }),
  })
  assert.equal(result.accessToken, 'tok-proxy')
})

test('getDriveAuthPlugin is synchronous (web: throws unavailable, no promise)', () => {
  assert.throws(
    () => getDriveAuthPlugin(),
    (err) => isDriveAuthUnavailable(err),
  )
})

test('no SocialLogin fallback in signInNative (DriveAuth error surfaces verbatim)', () => {
  const src = readFileSync(new URL('../src/lib/drive.js', import.meta.url), 'utf8')
  const native = src.slice(src.indexOf('async function signInNative('))
  assert.doesNotMatch(native, /signInNativeSocialLogin\(config/)
  const patch = readFileSync(new URL('../scripts/patch-main-activity.mjs', import.meta.url), 'utf8')
  assert.match(patch, /registerPlugin\(ShelfSortDriveAuthPlugin\.class\)/)
})

test('DriveAuth resolution uses ActivityResultLauncher, not requestCode routing', () => {
  const kt = readFileSync(new URL(
    '../native/tts-plugin/android/src/main/java/com/shelfsort/tts/ShelfSortDriveAuthPlugin.kt',
    import.meta.url), 'utf8')
  assert.match(kt, /bridge\.registerForActivityResult\(\s*ActivityResultContracts\.StartIntentSenderForResult\(\)/)
  assert.match(kt, /IntentSenderRequest\.Builder\(pendingIntent\.intentSender\)/)
  assert.doesNotMatch(kt, /REQUEST_AUTHORIZE|handleOnActivityResult|activity\.startIntentSenderForResult/)
  // serverClientId anchor (statusCode=8 fix 2026-12-14): no
  // setServerClientId exists on AuthorizationRequest.Builder;
  // requestOfflineAccess(serverClientId) is the anchor call.
  assert.match(kt, /requestOfflineAccess\(serverClientId\)/)
  assert.match(kt, /getString\("serverClientId"\)/)
})


test('drive.file-only diagnostic scopes override reaches authorize', async () => {
  let seen = null
  let seenClient = null
  const result = await signInNativeAuthorizationClient(config, {
    pluginFactory: () => ({
      authorize: async ({ scopes, serverClientId }) => { seen = scopes; seenClient = serverClientId; return { accessToken: 'tok-file', grantedScopes: scopes } },
    }),
    scopesOverride: DRIVE_FILE_ONLY_SCOPES,
    timeoutMs: 1000,
    fetchImpl: async () => ({ ok: false }),
  })
  assert.deepEqual(seen, ['https://www.googleapis.com/auth/drive.file'])
  assert.equal(seenClient, config.clientId)
  assert.equal(result.accessToken, 'tok-file')
})

test('DriveAuth callback parses result Intent regardless of resultCode', async () => {
  const { readFile } = await import('node:fs/promises')
  const kt = await readFile(new URL('../native/tts-plugin/android/src/main/java/com/shelfsort/tts/ShelfSortDriveAuthPlugin.kt', import.meta.url), 'utf8')
  assert.match(kt, /getAuthorizationResultFromIntent\(data\)/)
  assert.match(kt, /extras=/)
  assert.doesNotMatch(kt, /cancelled or denied \(resultCode=/)
  const app = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  assert.match(app, /Sign in \(drive\.file only\)/)
})

test('signingInfo diagnostic: native SHA-1 + Settings UI + JS passthrough', async () => {
  const kt = readFileSync(new URL(
    '../native/tts-plugin/android/src/main/java/com/shelfsort/tts/ShelfSortDriveAuthPlugin.kt',
    import.meta.url), 'utf8')
  assert.match(kt, /fun signingInfo\(call: PluginCall\)/)
  assert.match(kt, /PackageManager\.GET_SIGNING_CERTIFICATES/)
  assert.match(kt, /Build\.VERSION_CODES\.P/)
  assert.match(kt, /PackageManager\.GET_SIGNATURES/)
  assert.match(kt, /MessageDigest\.getInstance\("SHA-1"\)/)
  assert.match(kt, /joinToString\(":"\)/)
  assert.match(kt, /ret\.put\("packageName", packageName\)/)
  assert.match(kt, /ret\.put\("sha1", sha1\)/)
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
  assert.match(app, /Show signing info/)
  assert.match(app, /drive\.getSigningInfo\(\)/)
  assert.match(app, /Copy signing info/)
  const info = await getSigningInfo(() => ({
    signingInfo: async () => ({ packageName: 'com.shelfsort.app', sha1: '40:07:AA' }),
  }))
  assert.deepEqual(info, { packageName: 'com.shelfsort.app', sha1: '40:07:AA' })
})

// --- downloadRange: range-ignored (200) guard -----------------------
// A 200 to a Range request is the whole file from byte 0. Cover
// extraction must never blob() that: huge 200s are cancelled unread
// and throw range-ignored (cover pipeline -> placeholder); small
// 200s slice; everything stream-reads only the needed bytes.

function streamResponse(chunks, { status = 200, headers = {} } = {}) {
  const state = { pulls: 0, cancelled: false }
  let i = 0
  const body = new ReadableStream({
    pull(controller) {
      state.pulls++
      if (i < chunks.length) controller.enqueue(chunks[i++])
      else controller.close()
    },
    cancel() { state.cancelled = true },
  })
  return { res: new Response(body, { status, headers }), state }
}

async function withMockFetch(res, fn) {
  const realFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, opts) => { seen.push({ url, opts }); return res }
  setAccessToken('tok-range-test')
  try { return await fn(seen) } finally {
    globalThis.fetch = realFetch
    setAccessToken(null)
  }
}

test('downloadRange: huge 200 (range ignored) cancels unread, throws range-ignored', async () => {
  const rangeLength = 64 * 1024
  const { res, state } = streamResponse(
    [new Uint8Array(1024), new Uint8Array(1024)],
    { status: 200, headers: { 'content-length': String(300 * 1024 * 1024) } })
  await withMockFetch(res, async (seen) => {
    await assert.rejects(
      () => downloadRange('file1', 100 * 1024 * 1024, 100 * 1024 * 1024 + rangeLength),
      (err) => err.code === 'range-ignored' && /range-ignored/.test(err.message),
    )
    assert.equal(seen[0].opts.headers.Range,
      `bytes=${100 * 1024 * 1024}-${100 * 1024 * 1024 + rangeLength - 1}`)
  })
  assert.equal(state.cancelled, true)
  assert.ok(state.pulls <= 1, `body read before cancel: pulls=${state.pulls}`)
})

test('downloadRange: 200 at exactly the limit slices; one byte over throws', async () => {
  const limit = rangeIgnoredLimit(4)
  const body = new TextEncoder().encode('0123456789')
  const ok = streamResponse([body],
    { status: 200, headers: { 'content-length': String(limit) } })
  await withMockFetch(ok.res, async () => {
    assert.equal(await (await downloadRange('f', 2, 6)).text(), '2345')
  })
  const over = streamResponse([body],
    { status: 200, headers: { 'content-length': String(limit + 1) } })
  await withMockFetch(over.res, async () => {
    await assert.rejects(() => downloadRange('f', 2, 6),
      (err) => err.code === 'range-ignored')
  })
  assert.equal(over.state.cancelled, true)
})

test('downloadRange: small 200 stream-slices and cancels before the tail', async () => {
  const chunks = Array.from({ length: 10 }, (_, c) =>
    Uint8Array.from({ length: 10 }, (_, i) => c * 10 + i))
  const { res, state } = streamResponse(chunks,
    { status: 200, headers: { 'content-length': '100' } })
  await withMockFetch(res, async () => {
    const blob = await downloadRange('f', 25, 35)
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())],
      [25, 26, 27, 28, 29, 30, 31, 32, 33, 34])
  })
  assert.equal(state.cancelled, true)
  assert.ok(state.pulls < chunks.length,
    `streamed the whole body: pulls=${state.pulls}`)
})

test('downloadRange: 206 stream-reads exactly the range, truncates extra', async () => {
  const enc = new TextEncoder()
  const { res, state } = streamResponse(
    [enc.encode('abcd'), enc.encode('efgh'), enc.encode('ijkl')],
    { status: 206, headers: { 'content-length': '12' } })
  await withMockFetch(res, async () => {
    assert.equal(await (await downloadRange('f', 500, 506)).text(), 'abcdef')
  })
  assert.equal(state.cancelled, true)
})

test('downloadRange: unknown-length 200 is capped while streaming', async () => {
  const mib = 1024 * 1024
  const { res, state } = streamResponse(
    [new Uint8Array(mib), new Uint8Array(mib), new Uint8Array(mib),
     new Uint8Array(mib)],
    { status: 200 }) // no content-length to pre-check
  await withMockFetch(res, async () => {
    await assert.rejects(
      () => downloadRange('f', 3 * mib, 3 * mib + 16),
      (err) => err.code === 'range-ignored',
    )
  })
  assert.equal(state.cancelled, true)
})
