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

test('only plugin-absent errors fall back to SocialLogin', () => {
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
  assert.match(err.message, /network access or Google Play services may be blocked/)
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
