import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveAudioSource, audioMimeFor, describePlaybackError } from '../src/lib/playerEngine.js'

const fakeBlob = (type = '', name) => ({ size: 10, type, name, slice: () => ({}) })

test('m4a mime resolves to audio/mp4', () => {
  assert.equal(audioMimeFor("God's Junk Drawer [B0FQPMSN8D].m4a", ''), 'audio/mp4')
  assert.equal(audioMimeFor('7.m4a', 'audio/x-m4a'), 'audio/mp4')
  assert.equal(audioMimeFor('book.m4b', ''), 'audio/mp4')
  assert.equal(audioMimeFor('book.mp3', ''), 'audio/mpeg')
})

test('local m4a File blob resolves as blob source with mp4 mime', () => {
  const file = new Blob(['x'], { type: '' })
  const r = resolveAudioSource({ name: '7.m4a', format: 'm4a' }, file)
  assert.ok(r.blob)
  assert.equal(r.uri, null)
  assert.equal(r.mime, 'audio/mp4')
  assert.equal(r.blob.type, 'audio/mp4')
})

test('blob passed via {blob} wrapper and via opts shapes', () => {
  const b = fakeBlob('audio/mp4')
  assert.equal(resolveAudioSource({ name: 'a.m4a' }, { blob: b }).blob, b)
})

test('file URI source resolves for native playlist', () => {
  const r = resolveAudioSource({ name: 'a.m4a', audioFileUri: 'file:///data/a.m4a' }, null)
  assert.equal(r.uri, 'file:///data/a.m4a')
  assert.equal(r.blob, null)
})

test('no source resolves empty (engine then errors clearly)', () => {
  const r = resolveAudioSource({ name: 'a.m4a' }, undefined)
  assert.equal(r.blob, null); assert.equal(r.uri, null)
})

test('describePlaybackError surfaces code and message', () => {
  assert.match(describePlaybackError({ code: 4, message: 'SRC_NOT_SUPPORTED' }), /code 4/)
  assert.match(describePlaybackError(new Error('No audio file to play.')), /No audio file/)
  assert.equal(describePlaybackError(null), '')
})
