# AI Ask — in-reader chat (Casey, 2026-12-13)

Chat sheet inside the reader: ask about the book/chapter/page you're
on, or a passage you selected. Providers: **Gemini (primary)** and
**Anthropic/Claude (optional)** — Casey's call, no OpenAI. You bring
your own API key; there is no ShelfSort server and no key in the repo.

Files: `src/lib/aiAsk.js` (provider clients, context builder),
`src/lib/aiKeys.js` (key/settings storage), `src/components/AskPanel.jsx`
+ `ask.css` (bottom sheet), `tests/aiAsk.test.mjs`.

## Getting a Gemini key (free tier)

1. Go to **Google AI Studio** (aistudio.google.com) signed in with
   your Google account.
2. **Get API key** → **Create API key** (in a new or existing Google
   Cloud project).
3. Copy the key, open a book in ShelfSort, open Ask, tap ⚙, paste it
   under Gemini, **Save**.

The free tier covers a lot of casual asking (rate-limited per minute/
day; exact limits move around — AI Studio shows yours). If you ever
enable billing on that Cloud project, usage beyond the free tier is
billed per token; a flash model answering book questions costs
fractions of a cent per question. Web-search grounding has its own
quota (a monthly pool of free grounded searches, then per-search
billing on paid plans).

## Getting an Anthropic key (optional, paid)

1. Go to the **Anthropic Console** (console.anthropic.com), create an
   account, add a payment method / credits under Billing.
2. **API keys** → **Create key**, copy it.
3. In Ask ⚙ settings switch provider to Anthropic, paste, Save.

This is **separate from a Claude subscription** (claude.ai / Muse):
there is no API into a personal Muse account, so API use is billed
per token from Console credits. A Sonnet-class model costs roughly a
cent or so per book question at these context sizes; Haiku-class is
cheaper. Web search additionally costs per search ($10 per 1,000
searches at time of writing) **and must be enabled by the org admin**
in Console settings, or web-search questions will error.

## Models

Defaults (verified current 2026-12-13), both editable in ⚙ settings —
if a model is retired you get a plain "doesn't recognise that model"
error and just type the new name, no app update needed:

- Gemini: `gemini-3.8-flash` (current flash model; `gemini-2.5-flash`
  was deprecated/redirected Dec 2026 — don't use it)
- Anthropic: `claude-sonnet-4-6` (supports the web-search tool
  version used here; `claude-haiku-4-5` also works and is cheaper)

## Toggles

- **Spoiler guard (default ON):** the model is instructed to only
  discuss up to your current chapter/page and to refuse future
  spoilers, even if you ask directly, and even with web search on.
  It's a strong instruction, not a guarantee — a model can still slip.
  Turn it OFF for full-book answers (TTRPG sourcebooks, re-reads).
- **Library (default OFF):** sends your shelf list — titles, authors,
  series paths only, capped at 200 titles — so it can answer "do I
  own…?" and recommend from your shelves. It does **not** send book
  contents.
- **Web search (default OFF):** Gemini uses Google Search grounding;
  Claude uses Anthropic's web-search server tool. Sources are listed
  under the answer. Costs/quota notes above.

## Privacy

- Nothing is sent anywhere until you tap **Ask**.
- Each question sends: book title/author/series, chapter title, the
  current page's text (capped ~6,000 chars), your selected passage if
  any (capped ~2,000 chars), the chat history in the panel (last 12
  messages), and — only if the toggles are on — the library title list
  / a web-search request. That goes to Google or Anthropic under
  **your** key and their API terms; neither provider trains on API
  traffic by default, but read their current terms if that matters.
- Your key is stored **on-device only**, sent only in the auth header
  to its own provider, never in a URL, never logged, never in the
  repo. The settings UI only ever shows it masked (`AIza…wXyZ`).

### Key storage — honest status + coordinator recommendation

No `@capacitor/preferences` or secure-storage plugin is installed in
this project, and this work was scoped to add no dependencies. Keys
therefore live in the WebView's `localStorage` (`src/lib/aiKeys.js`):
app-private on Android (other apps can't read it), but **not encrypted
at rest** and readable by anything running inside the WebView.

Recommended coordinator follow-up: add an Android-Keystore-backed
secure storage plugin (e.g. `@capacitor/preferences` is *not*
encrypted either — prefer a Keystore/EncryptedSharedPreferences
plugin) and swap the backend inside `aiKeys.js`; the module API is
deliberately small so that's a one-file change. Until then, treat the
key like the rest of ShelfSort's local state, and revoke it in AI
Studio / the Console if the phone is lost.

## Behaviour notes

- Answers **stream** in token-by-token (SSE) for both providers, with
  a Stop button; if a WebView can't stream, it falls back to waiting
  for the full answer.
- Errors are plain-language: bad/revoked key, quota/rate limit,
  retired model name, no connection, safety-filter block.
- Chat history lives in the panel and resets when it unmounts.
- Coordinator integration: `AskPanel` takes
  `{ item, chapterTitle, pageText, selection, libraryItems, onClose }`
  (documented at the top of the component); Reader/App wiring is the
  coordinator's.
