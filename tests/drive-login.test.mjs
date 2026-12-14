import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nativeLoginOptions } from '../src/lib/drive.js'

test('native login options are Family Link safe', () => {
  const opts = nativeLoginOptions({ positionsScopes: ['a', 'b'] })
  assert.deepEqual(opts.scopes, ['a', 'b'])
  assert.equal(opts.style, 'bottom')
  assert.equal(opts.filterByAuthorizedAccounts, false)
  assert.equal(opts.autoSelectEnabled, false)
})
