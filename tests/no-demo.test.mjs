import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('no demo catalog: clean signed-out state, no demo books/banner', () => {
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
  assert.ok(!/demo/i.test(app), 'App.jsx must not reference demo mode')
  assert.ok(app.includes("useState('signedout')"))
  assert.ok(app.includes('Sign in with Google to see your Drive library'))
  assert.ok(app.includes('Local imports work without signing in'))
  const catalog = readFileSync(new URL('../src/lib/catalogDrive.js', import.meta.url), 'utf8')
  assert.ok(!catalog.includes('loadDemoCatalog'))
  // public/demo-catalog.json may still exist in the repo (snapshot push cannot
  // delete remote files); what matters is nothing loads or bundles it.
  assert.ok(!/demo-catalog/.test(app + catalog), 'demo catalog must not be loaded')
})
