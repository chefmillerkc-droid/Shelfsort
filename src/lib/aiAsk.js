// AI Ask: in-reader chat against Casey's own Gemini / Anthropic keys.
//
// Providers (Casey's call, 2026-12-13): Gemini primary, Anthropic
// optional, no OpenAI. Fetch-based, no SDK. Streaming via SSE for both
// providers (Gemini :streamGenerateContent?alt=sse, Anthropic
// stream:true), with a non-streaming fallback when the response body
// can't be read incrementally. Keys travel only in auth headers
// (x-goog-api-key / x-api-key), never in URLs or logs.
//
// Everything except askAi() is a pure function so payload building,
// context capping, SSE parsing and error mapping are unit-tested
// without real API calls (tests/aiAsk.test.mjs).
//
// Web search: Gemini google_search grounding tool; Anthropic
// web_search_20250305 server tool (the version every current model
// supports — newer versions need Claude 4.6+; Anthropic org admin
// must also enable web search in the Console, see AI_ASK.md).
// Verified 2026-12-13; model ids are settings, not constants, so a
// retired model is a settings edit, not a code change.

export const CAPS = {
  pageText: 6000, // chars of current-page excerpt
  selection: 2000, // chars of selected text
  libraryItems: 200, // titles listed when library access is on
  libraryChars: 8000, // hard cap on the rendered library list
  historyTurns: 12, // prior user+assistant messages resent
  maxOutputTokens: 2048,
}

export class AiAskError extends Error {
  constructor(kind, message) {
    super(message)
    this.name = 'AiAskError'
    this.kind = kind // no-key | bad-key | quota | model | network | blocked | http | empty
  }
}

function cap(text, max) {
  const t = String(text ?? '').trim()
  if (t.length <= max) return t
  return `${t.slice(0, max).trimEnd()}… [truncated]`
}

// ---- context builder (pure) ------------------------------------------
//
// item: ShelfSort item model { title, author, shelf, seriesPath[] }.
// libraryItems: same model, only used when libraryAccess is on.
export function buildLibraryList(libraryItems = []) {
  const lines = []
  let chars = 0
  for (const it of libraryItems.slice(0, CAPS.libraryItems)) {
    const series = Array.isArray(it?.seriesPath) && it.seriesPath.length
      ? ` [${it.seriesPath.join(' / ')}]`
      : ''
    const shelf = it?.shelf ? `${it.shelf}: ` : ''
    const author = it?.author ? ` — ${it.author}` : ''
    const line = `- ${shelf}${it?.title ?? it?.name ?? 'Untitled'}${author}${series}`
    if (chars + line.length > CAPS.libraryChars) break
    lines.push(line)
    chars += line.length + 1
  }
  const omitted = libraryItems.length - lines.length
  if (omitted > 0) lines.push(`- …and ${omitted} more not listed`)
  return lines.join('\n')
}

export function buildSystemPrompt({
  item,
  chapterTitle,
  pageText,
  selection,
  libraryItems,
  spoilerGuard = true,
  libraryAccess = false,
  webSearch = false,
} = {}) {
  const title = item?.title ?? item?.name ?? 'the current book'
  const author = item?.author ? ` by ${item.author}` : ''
  const series = Array.isArray(item?.seriesPath) && item.seriesPath.length
    ? `\nSeries / shelf path: ${[item.shelf, ...item.seriesPath].filter(Boolean).join(' / ')}`
    : ''
  const parts = [
    `You are a reading companion inside ShelfSort, answering questions about "${title}"${author} while the reader is partway through it.${series}`,
    chapterTitle ? `The reader is currently in: ${chapterTitle}.` : '',
  ]
  if (spoilerGuard) {
    parts.push(
      'SPOILER GUARD IS ON. Only discuss events, characters, and revelations up to and including the reader\'s current chapter and page. ' +
      'Do not reveal, hint at, or confirm anything that happens later in this book or later books in the series — even if the reader asks directly. ' +
      'If a question can only be answered with future events, say so plainly ("that\'s answered later in the book — spoiler guard is on") and offer what can be said from what they have read so far. ' +
      'Treat your own knowledge of this book as untrusted beyond the current point: when unsure whether something has happened yet, err on the side of not saying it.',
    )
  } else {
    parts.push(
      'Spoiler guard is OFF: the reader wants full-book answers (e.g. TTRPG sourcebooks, re-reads, reference lookups). ' +
      'You may discuss the whole book and series, including endings. Still flag a major twist before revealing it if the question did not clearly ask for it.',
    )
  }
  const page = cap(pageText, CAPS.pageText)
  if (page) parts.push(`Text of the page the reader is on:\n"""\n${page}\n"""`)
  const sel = cap(selection, CAPS.selection)
  if (sel) parts.push(`The reader selected this passage and is probably asking about it:\n"""\n${sel}\n"""`)
  if (libraryAccess && Array.isArray(libraryItems) && libraryItems.length) {
    parts.push(
      'The reader gave you access to their library shelf list (titles/series only, not book contents). ' +
      'Use it for recommendations and "do I own…?" questions; do not pretend to know the contents of books you were not given.\n' +
      buildLibraryList(libraryItems),
    )
  }
  if (webSearch) {
    parts.push('Web search is available. Use it when current or external facts would help, and cite sources. ' +
      (spoilerGuard ? 'Search results do not override the spoiler guard.' : ''))
  }
  parts.push('Answer directly and concisely. Plain text with short paragraphs; simple lists are fine. No markdown headings.')
  return parts.filter(Boolean).join('\n\n')
}

// history: [{ role: 'user'|'assistant', text }] oldest first.
export function trimHistory(history = []) {
  return history
    .filter((m) => (m?.role === 'user' || m?.role === 'assistant') && String(m.text ?? '').trim())
    .slice(-CAPS.historyTurns)
}

// ---- request payload builders (pure) ---------------------------------

export function buildGeminiRequest({ model, systemPrompt, history = [], question, webSearch = false }) {
  const contents = trimHistory(history).map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.text }],
  }))
  contents.push({ role: 'user', parts: [{ text: question }] })
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents,
    generationConfig: { maxOutputTokens: CAPS.maxOutputTokens },
  }
  if (webSearch) body.tools = [{ google_search: {} }]
  return {
    url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    body,
  }
}

export function buildAnthropicRequest({ model, systemPrompt, history = [], question, webSearch = false }) {
  const messages = trimHistory(history).map((m) => ({ role: m.role, content: m.text }))
  messages.push({ role: 'user', content: question })
  const body = {
    model,
    max_tokens: CAPS.maxOutputTokens,
    system: systemPrompt,
    messages,
    stream: true,
  }
  if (webSearch) body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }]
  return { url: 'https://api.anthropic.com/v1/messages', body }
}

export function providerHeaders(provider, apiKey) {
  if (provider === 'gemini') {
    return { 'content-type': 'application/json', 'x-goog-api-key': apiKey }
  }
  return {
    'content-type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
    // Required for direct browser/WebView calls with a user key.
    'anthropic-dangerous-direct-browser-access': 'true',
  }
}

// ---- SSE parsing (pure) ----------------------------------------------
// Feed text chunks; get back parsed JSON events. Handles events split
// across chunks and CRLF. Non-JSON data lines are skipped.
export function createSseParser() {
  let buffer = ''
  return {
    push(chunk) {
      buffer += chunk
      const events = []
      let idx
      while ((idx = buffer.indexOf('\n\n')) >= 0 || (idx = buffer.indexOf('\r\n\r\n')) >= 0) {
        const sepLen = buffer.startsWith('\r\n\r\n', idx) ? 4 : 2
        const block = buffer.slice(0, idx)
        buffer = buffer.slice(idx + sepLen)
        for (const line of block.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (!data || data === '[DONE]') continue
          try { events.push(JSON.parse(data)) } catch { /* skip malformed */ }
        }
      }
      return events
    },
    flush() {
      const rest = buffer
      buffer = ''
      return rest.trim() ? this.push(`${rest}\n\n`) : []
    },
  }
}

// Extract { text, sources, blocked } deltas from one provider event.
export function geminiEventDelta(event) {
  if (event?.promptFeedback?.blockReason) {
    return { text: '', sources: [], blocked: event.promptFeedback.blockReason }
  }
  const candidate = event?.candidates?.[0]
  const text = (candidate?.content?.parts ?? [])
    .map((p) => p.text ?? '')
    .join('')
  const sources = (candidate?.groundingMetadata?.groundingChunks ?? [])
    .map((c) => c.web)
    .filter((w) => w?.uri)
    .map((w) => ({ title: w.title || w.uri, url: w.uri }))
  const blocked = candidate?.finishReason === 'SAFETY' ? 'SAFETY' : null
  return { text, sources, blocked }
}

export function anthropicEventDelta(event) {
  if (event?.type === 'error') {
    return { text: '', sources: [], blocked: null, error: event.error?.message ?? 'Stream error' }
  }
  if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
    return { text: event.delta.text ?? '', sources: [], blocked: null }
  }
  if (event?.type === 'content_block_start' && event.content_block?.type === 'web_search_tool_result') {
    const sources = (event.content_block.content ?? [])
      .filter((r) => r?.type === 'web_search_result' && r.url)
      .map((r) => ({ title: r.title || r.url, url: r.url }))
    return { text: '', sources, blocked: null }
  }
  return { text: '', sources: [], blocked: null }
}

function dedupeSources(sources) {
  const seen = new Set()
  return sources.filter((s) => (seen.has(s.url) ? false : seen.add(s.url)))
}

// Non-streaming response extraction (fallback path + tests).
export function extractResponseText(provider, json) {
  const delta = provider === 'gemini'
    ? geminiEventDelta(json)
    : {
        text: (json?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join(''),
        sources: (json?.content ?? [])
          .filter((b) => b.type === 'web_search_tool_result')
          .flatMap((b) => anthropicEventDelta({ type: 'content_block_start', content_block: b }).sources),
        blocked: json?.stop_reason === 'refusal' ? 'refusal' : null,
      }
  return { text: delta.text, sources: dedupeSources(delta.sources), blocked: delta.blocked }
}

// ---- error mapping (pure) --------------------------------------------

export function mapHttpError(provider, status, bodyText = '') {
  const name = provider === 'gemini' ? 'Gemini' : 'Anthropic'
  let detail = ''
  try {
    const parsed = JSON.parse(bodyText)
    detail = parsed?.error?.message ?? ''
  } catch { /* non-JSON body */ }
  const lower = detail.toLowerCase()
  if (status === 429 || lower.includes('quota') || lower.includes('rate limit') || lower.includes('resource_exhausted')) {
    return new AiAskError('quota', `${name} says the quota/rate limit is hit. Wait a bit, or check your plan/billing in ${provider === 'gemini' ? 'AI Studio' : 'the Anthropic Console'}.`)
  }
  if (status === 401 || status === 403 || lower.includes('api key') || lower.includes('api_key')) {
    return new AiAskError('bad-key', `${name} rejected the API key. Check the key in Ask settings — it may be mistyped, revoked, or for the other provider.`)
  }
  if (status === 404 || lower.includes('model')) {
    return new AiAskError('model', `${name} doesn't recognise that model name — it may have been retired. Pick a current model in Ask settings (see AI_ASK.md).`)
  }
  if (status >= 500) {
    return new AiAskError('http', `${name} had a server error (${status}). Try again in a minute.`)
  }
  return new AiAskError('http', `${name} request failed (${status})${detail ? `: ${detail}` : ''}.`)
}

// ---- the call ---------------------------------------------------------
//
// askAi({ provider, apiKey, model, systemPrompt, history, question,
//         webSearch, onDelta, signal, fetchFn })
//   -> { text, sources }
// onDelta(fullTextSoFar) fires as tokens stream in. fetchFn injectable
// for tests; defaults to global fetch. Throws AiAskError.
export async function askAi({
  provider,
  apiKey,
  model,
  systemPrompt,
  history = [],
  question,
  webSearch = false,
  onDelta,
  signal,
  fetchFn = globalThis.fetch,
}) {
  if (!apiKey?.trim()) {
    throw new AiAskError('no-key', `No ${provider === 'gemini' ? 'Gemini' : 'Anthropic'} API key saved yet. Add one in Ask settings (see AI_ASK.md for how to get one).`)
  }
  if (!String(question ?? '').trim()) {
    throw new AiAskError('empty', 'Type a question first.')
  }
  const { url, body } = provider === 'gemini'
    ? buildGeminiRequest({ model, systemPrompt, history, question, webSearch })
    : buildAnthropicRequest({ model, systemPrompt, history, question, webSearch })

  let response
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: providerHeaders(provider, apiKey.trim()),
      body: JSON.stringify(body),
      signal,
    })
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    throw new AiAskError('network', 'No connection to the AI provider. Check your internet and try again.')
  }
  if (!response.ok) {
    throw mapHttpError(provider, response.status, await response.text().catch(() => ''))
  }

  const deltaOf = provider === 'gemini' ? geminiEventDelta : anthropicEventDelta
  let text = ''
  let sources = []
  let blocked = null
  const apply = (event) => {
    const d = deltaOf(event)
    if (d.error) throw new AiAskError('http', d.error)
    if (d.blocked) blocked = d.blocked
    if (d.sources.length) sources = dedupeSources([...sources, ...d.sources])
    if (d.text) {
      text += d.text
      onDelta?.(text)
    }
  }

  if (response.body?.getReader) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const parser = createSseParser()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      for (const event of parser.push(decoder.decode(value, { stream: true }))) apply(event)
    }
    for (const event of parser.flush()) apply(event)
  } else {
    // Fallback: whole body at once (older WebViews). Still SSE-shaped
    // for both providers because we asked for streaming.
    const raw = await response.text()
    const parser = createSseParser()
    const events = [...parser.push(raw), ...parser.flush()]
    if (events.length) {
      for (const event of events) apply(event)
    } else {
      const extracted = extractResponseText(provider, JSON.parse(raw))
      text = extracted.text
      sources = extracted.sources
      blocked = extracted.blocked
      if (text) onDelta?.(text)
    }
  }

  if (!text.trim()) {
    if (blocked) {
      throw new AiAskError('blocked', 'The provider blocked that request (safety filter). Try rephrasing the question.')
    }
    throw new AiAskError('empty', 'The provider returned an empty answer. Try asking again.')
  }
  return { text: text.trim(), sources }
}
