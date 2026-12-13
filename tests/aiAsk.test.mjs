// AI Ask tests: context builder caps + spoiler prompt, provider
// payload builders, SSE parsing, error mapping, key masking/storage.
// No real API calls — askAi is exercised with a fake fetch.
// Run: node --test tests/aiAsk.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AiAskError,
  CAPS,
  askAi,
  buildAnthropicRequest,
  buildGeminiRequest,
  buildLibraryList,
  buildSystemPrompt,
  createSseParser,
  extractResponseText,
  mapHttpError,
  providerHeaders,
  trimHistory,
} from '../src/lib/aiAsk.js'
import {
  clearApiKey,
  loadAiSettings,
  maskKey,
  setAiStorageForTests,
  setApiKey,
  updateAiSettings,
} from '../src/lib/aiKeys.js'

const item = {
  title: 'The Lies of Locke Lamora',
  author: 'Scott Lynch',
  shelf: 'Books',
  seriesPath: ['Gentleman Bastard'],
}

// ---- context builder --------------------------------------------------

test('context: book, chapter, page, selection all present', () => {
  const prompt = buildSystemPrompt({
    item,
    chapterTitle: 'Chapter 3',
    pageText: 'Locke slipped through the crowd.',
    selection: 'slipped through',
  })
  assert.match(prompt, /The Lies of Locke Lamora/)
  assert.match(prompt, /Scott Lynch/)
  assert.match(prompt, /Gentleman Bastard/)
  assert.match(prompt, /Chapter 3/)
  assert.match(prompt, /Locke slipped through the crowd\./)
  assert.match(prompt, /selected this passage/)
})

test('context: spoiler guard on by default, off means full book', () => {
  const on = buildSystemPrompt({ item })
  assert.match(on, /SPOILER GUARD IS ON/)
  assert.match(on, /Do not reveal/)
  const off = buildSystemPrompt({ item, spoilerGuard: false })
  assert.match(off, /Spoiler guard is OFF/)
  assert.match(off, /TTRPG/)
  assert.doesNotMatch(off, /SPOILER GUARD IS ON/)
})

test('context: page text and selection are capped', () => {
  const prompt = buildSystemPrompt({
    item,
    pageText: 'x'.repeat(CAPS.pageText + 5000),
    selection: 'y'.repeat(CAPS.selection + 5000),
  })
  assert.ok(prompt.length < CAPS.pageText + CAPS.selection + 2000)
  assert.match(prompt, /\[truncated\]/)
})

test('context: library list only when toggle on, capped with count', () => {
  const libraryItems = Array.from({ length: 500 }, (_, i) => ({
    title: `Book ${i} with a reasonably long title`,
    author: 'An Author',
    shelf: 'Books',
    seriesPath: ['Some Series'],
  }))
  const off = buildSystemPrompt({ item, libraryItems, libraryAccess: false })
  assert.doesNotMatch(off, /Book 0/)
  const on = buildSystemPrompt({ item, libraryItems, libraryAccess: true })
  assert.match(on, /Book 0/)
  assert.match(on, /more not listed/)
  const list = buildLibraryList(libraryItems)
  assert.ok(list.length <= CAPS.libraryChars + 100)
  assert.ok(list.split('\n').length <= CAPS.libraryItems + 1)
})

test('history: trimmed to cap, junk dropped', () => {
  const history = [
    { role: 'system', text: 'nope' },
    { role: 'user', text: '   ' },
    ...Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `m${i}` })),
  ]
  const trimmed = trimHistory(history)
  assert.equal(trimmed.length, CAPS.historyTurns)
  assert.equal(trimmed.at(-1).text, 'm29')
})

// ---- payload builders -------------------------------------------------

test('gemini payload: roles, system instruction, no tools by default', () => {
  const { url, body } = buildGeminiRequest({
    model: 'gemini-3.8-flash',
    systemPrompt: 'SYS',
    history: [
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'hello' },
    ],
    question: 'who is Locke?',
  })
  assert.match(url, /models\/gemini-3\.8-flash:streamGenerateContent\?alt=sse/)
  assert.equal(body.systemInstruction.parts[0].text, 'SYS')
  assert.deepEqual(body.contents.map((c) => c.role), ['user', 'model', 'user'])
  assert.equal(body.contents.at(-1).parts[0].text, 'who is Locke?')
  assert.equal(body.tools, undefined)
})

test('gemini payload: web search adds google_search grounding tool', () => {
  const { body } = buildGeminiRequest({
    model: 'm', systemPrompt: 'S', question: 'q', webSearch: true,
  })
  assert.deepEqual(body.tools, [{ google_search: {} }])
})

test('anthropic payload: system, stream, web_search tool gated', () => {
  const plain = buildAnthropicRequest({
    model: 'claude-sonnet-4-6', systemPrompt: 'SYS', question: 'q',
  })
  assert.equal(plain.url, 'https://api.anthropic.com/v1/messages')
  assert.equal(plain.body.system, 'SYS')
  assert.equal(plain.body.stream, true)
  assert.equal(plain.body.tools, undefined)
  const web = buildAnthropicRequest({
    model: 'claude-sonnet-4-6', systemPrompt: 'SYS', question: 'q', webSearch: true,
  })
  assert.deepEqual(web.body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }])
})

test('headers: keys in headers only, anthropic browser header set', () => {
  assert.equal(providerHeaders('gemini', 'KEY')['x-goog-api-key'], 'KEY')
  const a = providerHeaders('anthropic', 'KEY')
  assert.equal(a['x-api-key'], 'KEY')
  assert.equal(a['anthropic-dangerous-direct-browser-access'], 'true')
  assert.ok(a['anthropic-version'])
})

// ---- SSE parser -------------------------------------------------------

test('sse: events split across chunks, CRLF, junk skipped', () => {
  const parser = createSseParser()
  assert.deepEqual(parser.push('data: {"a":1}\n'), [])
  assert.deepEqual(parser.push('\ndata: not-json\n\ndata: {"b"'), [{ a: 1 }])
  assert.deepEqual(parser.push(':2}\r\n\r\n'), [{ b: 2 }])
  assert.deepEqual(parser.push('data: [DONE]\n\n'), [])
})

test('sse: flush emits trailing event without blank line', () => {
  const parser = createSseParser()
  parser.push('data: {"c":3}')
  assert.deepEqual(parser.flush(), [{ c: 3 }])
})

// ---- response extraction + errors -------------------------------------

test('extract: gemini text + grounding sources deduped', () => {
  const out = extractResponseText('gemini', {
    candidates: [{
      content: { parts: [{ text: 'Answer ' }, { text: 'here.' }] },
      groundingMetadata: {
        groundingChunks: [
          { web: { uri: 'https://example.com/a', title: 'A' } },
          { web: { uri: 'https://example.com/a', title: 'A again' } },
        ],
      },
    }],
  })
  assert.equal(out.text, 'Answer here.')
  assert.deepEqual(out.sources, [{ title: 'A', url: 'https://example.com/a' }])
})

test('extract: anthropic text blocks + web search sources', () => {
  const out = extractResponseText('anthropic', {
    content: [
      { type: 'web_search_tool_result', content: [
        { type: 'web_search_result', url: 'https://example.com/b', title: 'B' },
      ] },
      { type: 'text', text: 'Claude answer.' },
    ],
  })
  assert.equal(out.text, 'Claude answer.')
  assert.deepEqual(out.sources, [{ title: 'B', url: 'https://example.com/b' }])
})

test('errors: bad key, quota, model, server mapped plainly', () => {
  assert.equal(mapHttpError('gemini', 400, '{"error":{"message":"API key not valid"}}').kind, 'bad-key')
  assert.equal(mapHttpError('anthropic', 401, '').kind, 'bad-key')
  assert.equal(mapHttpError('gemini', 429, '').kind, 'quota')
  assert.equal(mapHttpError('anthropic', 404, '{"error":{"message":"model not found"}}').kind, 'model')
  assert.equal(mapHttpError('gemini', 503, '').kind, 'http')
})

// ---- askAi with fake fetch (no network) -------------------------------

function fakeSseResponse(chunks) {
  const encoder = new TextEncoder()
  let i = 0
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length
          ? { done: false, value: encoder.encode(chunks[i++]) }
          : { done: true }),
      }),
    },
    text: async () => chunks.join(''),
  }
}

test('askAi: streams gemini deltas, key in header not URL', async () => {
  let seen
  const deltas = []
  const out = await askAi({
    provider: 'gemini',
    apiKey: 'TESTKEY',
    model: 'gemini-3.8-flash',
    systemPrompt: 'SYS',
    question: 'who?',
    onDelta: (t) => deltas.push(t),
    fetchFn: async (url, init) => {
      seen = { url, init }
      return fakeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Locke "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"Lamora."}]}}]}\n\n',
      ])
    },
  })
  assert.equal(out.text, 'Locke Lamora.')
  assert.deepEqual(deltas, ['Locke ', 'Locke Lamora.'])
  assert.doesNotMatch(seen.url, /TESTKEY/)
  assert.equal(seen.init.headers['x-goog-api-key'], 'TESTKEY')
})

test('askAi: anthropic stream, network and no-key errors', async () => {
  const out = await askAi({
    provider: 'anthropic',
    apiKey: 'TESTKEY',
    model: 'claude-sonnet-4-6',
    systemPrompt: 'SYS',
    question: 'who?',
    fetchFn: async () => fakeSseResponse([
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"A thief."}}\n\n',
    ]),
  })
  assert.equal(out.text, 'A thief.')

  await assert.rejects(
    askAi({
      provider: 'gemini', apiKey: 'K', model: 'm', systemPrompt: 'S', question: 'q',
      fetchFn: async () => { throw new TypeError('fetch failed') },
    }),
    (err) => err instanceof AiAskError && err.kind === 'network',
  )
  await assert.rejects(
    askAi({ provider: 'gemini', apiKey: '', model: 'm', systemPrompt: 'S', question: 'q' }),
    (err) => err.kind === 'no-key',
  )
})

// ---- keys -------------------------------------------------------------

test('maskKey: recognisable, never the key', () => {
  assert.equal(maskKey(''), '')
  assert.equal(maskKey('short'), '••••')
  assert.equal(maskKey('AIzaSyD1234567890wXyZ'), 'AIza…wXyZ')
})

test('key storage: round-trip, clear, defaults, junk tolerated', () => {
  const store = new Map()
  setAiStorageForTests({
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  })
  try {
    const defaults = loadAiSettings()
    assert.equal(defaults.provider, 'gemini')
    assert.equal(defaults.spoilerGuard, true)
    assert.ok(defaults.models.gemini)
    setApiKey('gemini', '  my-key  ')
    assert.equal(loadAiSettings().keys.gemini, 'my-key')
    updateAiSettings({ provider: 'anthropic', webSearch: true })
    assert.equal(loadAiSettings().provider, 'anthropic')
    assert.equal(loadAiSettings().keys.gemini, 'my-key') // patch keeps other fields
    clearApiKey('gemini')
    assert.equal(loadAiSettings().keys.gemini, '')
    store.set('shelfsort-ai-ask-v1', '{not json')
    assert.equal(loadAiSettings().provider, 'gemini') // falls back, no throw
  } finally {
    setAiStorageForTests(null)
  }
})
