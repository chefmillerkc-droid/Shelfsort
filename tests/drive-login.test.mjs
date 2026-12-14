import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  nativeLoginOptions,
  nativeStageError,
  clientIdSuffix,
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
