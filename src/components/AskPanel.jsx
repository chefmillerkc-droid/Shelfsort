// AI Ask bottom sheet for the reader: chat about the current book
// with Casey's own Gemini (primary) or Anthropic key. See AI_ASK.md.
//
// Coordinator wiring contract (Reader.jsx owns opening this):
//
//   <AskPanel
//     item={item}                    // { title, author, shelf, seriesPath[] }
//     chapterTitle={chapterTitle}    // string, current chapter
//     pageText={currentPageText}     // string, text of the visible page
//     selection={selectedText}       // string, '' if nothing selected
//     libraryItems={catalogItems}    // item model array; only sent if
//                                    // the library toggle is on
//     onClose={() => setAskOpen(false)}
//   />
//
// The panel is self-contained: provider/model/key/toggles persist via
// lib/aiKeys, chat history lives in the panel and resets when it
// unmounts (keep it mounted, hidden, if history should survive).
// Nothing is sent anywhere until Casey taps Send.
import { useEffect, useRef, useState } from 'react'
import { AiAskError, askAi, buildSystemPrompt } from '../lib/aiAsk.js'
import {
  clearApiKey,
  getApiKey,
  loadAiSettings,
  maskKey,
  updateAiSettings,
} from '../lib/aiKeys.js'
import './ask.css'

const PROVIDER_LABELS = { gemini: 'Gemini', anthropic: 'Anthropic (Claude)' }

function Toggle({ label, hint, checked, onChange }) {
  return (
    <button
      type="button"
      className={`ss-ask-toggle${checked ? ' on' : ''}`}
      aria-pressed={checked}
      onClick={() => onChange(!checked)}
    >
      <span className="ss-ask-toggle-label">{label}</span>
      {hint ? <span className="ss-ask-toggle-hint">{hint}</span> : null}
    </button>
  )
}

export default function AskPanel({
  item,
  chapterTitle = '',
  pageText = '',
  selection = '',
  libraryItems = [],
  onClose,
}) {
  const [settings, setSettings] = useState(loadAiSettings)
  const [messages, setMessages] = useState([]) // {role, text, sources?}
  const [draft, setDraft] = useState(selection ? 'Explain this passage: ' : '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [showSettings, setShowSettings] = useState(
    () => !getApiKey(loadAiSettings(), loadAiSettings().provider),
  )
  const [keyDraft, setKeyDraft] = useState('')
  const abortRef = useRef(null)
  const listRef = useRef(null)

  const provider = settings.provider
  const apiKey = getApiKey(settings, provider)
  const model = settings.models[provider]

  useEffect(() => () => abortRef.current?.abort(), [])
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages, busy])

  const patch = (p) => setSettings(updateAiSettings(p))

  async function send() {
    const question = draft.trim()
    if (!question || busy) return
    setError('')
    setDraft('')
    setBusy(true)
    const history = messages.map(({ role, text }) => ({ role, text }))
    setMessages((m) => [...m, { role: 'user', text: question }, { role: 'assistant', text: '' }])
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const { text, sources } = await askAi({
        provider,
        apiKey,
        model,
        systemPrompt: buildSystemPrompt({
          item,
          chapterTitle,
          pageText,
          selection,
          libraryItems,
          spoilerGuard: settings.spoilerGuard,
          libraryAccess: settings.libraryAccess,
          webSearch: settings.webSearch,
        }),
        history,
        question,
        webSearch: settings.webSearch,
        signal: controller.signal,
        onDelta: (soFar) =>
          setMessages((m) => [...m.slice(0, -1), { role: 'assistant', text: soFar }]),
      })
      setMessages((m) => [...m.slice(0, -1), { role: 'assistant', text, sources }])
    } catch (err) {
      // Drop the empty assistant bubble; keep the question so it can be resent.
      setMessages((m) => m.slice(0, -1))
      if (err?.name !== 'AbortError') {
        setError(err instanceof AiAskError ? err.message : 'Something went wrong asking. Try again.')
        if (err?.kind === 'no-key' || err?.kind === 'bad-key') setShowSettings(true)
      }
    } finally {
      setBusy(false)
      abortRef.current = null
    }
  }

  const title = item?.title ?? item?.name ?? 'This book'

  return (
    <div className="ss-ask-backdrop" onClick={onClose}>
      <section
        className="ss-ask"
        role="dialog"
        aria-label={`Ask AI about ${title}`}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="ss-ask-head">
          <div className="ss-ask-chip" title="Context sent with your question">
            {title}
            {chapterTitle ? <span> · {chapterTitle}</span> : null}
            {selection ? <span> · selection</span> : null}
          </div>
          <button type="button" className="ss-ask-icon-btn" aria-label="Ask settings"
            onClick={() => setShowSettings((s) => !s)}>⚙</button>
          <button type="button" className="ss-ask-icon-btn" aria-label="Close Ask"
            onClick={onClose}>✕</button>
        </header>

        <div className="ss-ask-toggles">
          <Toggle
            label="Spoiler guard"
            hint={settings.spoilerGuard ? 'up to this page' : 'full book'}
            checked={settings.spoilerGuard}
            onChange={(v) => patch({ spoilerGuard: v })}
          />
          <Toggle
            label="Library"
            hint="shelf titles"
            checked={settings.libraryAccess}
            onChange={(v) => patch({ libraryAccess: v })}
          />
          <Toggle
            label="Web search"
            hint={provider === 'gemini' ? 'Google grounding' : 'Claude search'}
            checked={settings.webSearch}
            onChange={(v) => patch({ webSearch: v })}
          />
        </div>

        {showSettings ? (
          <div className="ss-ask-settings">
            <div className="ss-ask-provider-row" role="radiogroup" aria-label="AI provider">
              {Object.entries(PROVIDER_LABELS).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={provider === id}
                  className={`ss-ask-provider${provider === id ? ' sel' : ''}`}
                  onClick={() => { patch({ provider: id }); setKeyDraft('') }}
                >
                  {label}
                </button>
              ))}
            </div>
            <label className="ss-ask-field">
              <span>{PROVIDER_LABELS[provider]} API key</span>
              {apiKey ? (
                <span className="ss-ask-key-row">
                  <code>{maskKey(apiKey)}</code>
                  <button type="button" onClick={() => setSettings(clearApiKey(provider))}>
                    Remove key
                  </button>
                </span>
              ) : null}
              <span className="ss-ask-key-row">
                <input
                  type="password"
                  autoComplete="off"
                  placeholder={apiKey ? 'Paste a new key to replace it' : 'Paste your API key'}
                  value={keyDraft}
                  onChange={(e) => setKeyDraft(e.target.value)}
                />
                <button
                  type="button"
                  disabled={!keyDraft.trim()}
                  onClick={() => {
                    patch({ keys: { [provider]: keyDraft.trim() } })
                    setKeyDraft('')
                  }}
                >
                  Save
                </button>
              </span>
            </label>
            <label className="ss-ask-field">
              <span>Model</span>
              <input
                type="text"
                autoComplete="off"
                value={model}
                onChange={(e) => patch({ models: { [provider]: e.target.value } })}
              />
            </label>
            <p className="ss-ask-note">
              Your key stays on this device and is only sent to {PROVIDER_LABELS[provider]}.
              Page text is sent only when you ask a question. See AI_ASK.md for getting a key.
              {provider === 'anthropic' && settings.webSearch
                ? ' Claude web search also has to be enabled in the Anthropic Console.'
                : ''}
            </p>
          </div>
        ) : null}

        <div className="ss-ask-messages" ref={listRef}>
          {messages.length === 0 ? (
            <p className="ss-ask-empty">
              Ask about this {selection ? 'passage' : 'chapter'} — who someone is, what just
              happened, what a word means.
              {settings.spoilerGuard ? ' Spoiler guard is on: answers stop at this page.' : ''}
            </p>
          ) : null}
          {messages.map((m, i) => (
            <div key={i} className={`ss-ask-msg ${m.role}`}>
              <p>{m.text || (busy && i === messages.length - 1 ? 'Thinking…' : '')}</p>
              {m.sources?.length ? (
                <ul className="ss-ask-sources">
                  {m.sources.map((s) => (
                    <li key={s.url}>
                      <a href={s.url} target="_blank" rel="noreferrer">{s.title}</a>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ))}
          {error ? <p className="ss-ask-error" role="alert">{error}</p> : null}
        </div>

        <form
          className="ss-ask-composer"
          onSubmit={(e) => { e.preventDefault(); send() }}
        >
          <textarea
            rows={2}
            placeholder={apiKey ? 'Ask about this book…' : 'Add an API key in ⚙ settings first'}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
            }}
          />
          {busy ? (
            <button type="button" className="ss-ask-send stop"
              onClick={() => abortRef.current?.abort()}>
              Stop
            </button>
          ) : (
            <button type="submit" className="ss-ask-send" disabled={!draft.trim()}>
              Ask
            </button>
          )}
        </form>
      </section>
    </div>
  )
}
