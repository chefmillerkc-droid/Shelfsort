// AI Ask settings + API-key storage (BYO key, on-device only).
//
// Storage honesty: no @capacitor/preferences or secure-storage plugin
// is installed in this project (checked package.json 2026-12-13), and
// this module must not add deps. Keys therefore live in the WebView's
// localStorage: app-private on Android (other apps cannot read it),
// but NOT encrypted at rest and readable by anything running in the
// WebView. That is the same trust level as the rest of ShelfSort's
// local state. AI_ASK.md recommends the coordinator add a real secure
// storage plugin (Android Keystore-backed) and swap the backend here;
// the API below is deliberately small so that swap is one file.
//
// Keys are never logged, never put in URLs, and never leave the
// device except in the auth header of a request to their own provider
// (see lib/aiAsk.js). Nothing here is committed to the repo.

export const AI_PROVIDERS = ['gemini', 'anthropic']

export const DEFAULT_MODELS = {
  // Current flash model, verified 2026-12-13 (see AI_ASK.md).
  gemini: 'gemini-3.8-flash',
  anthropic: 'claude-sonnet-4-6',
}

const STORAGE_KEY = 'shelfsort-ai-ask-v1'

const DEFAULT_SETTINGS = {
  provider: 'gemini',
  models: { ...DEFAULT_MODELS },
  keys: { gemini: '', anthropic: '' },
  spoilerGuard: true,
  libraryAccess: false,
  webSearch: false,
}

// Injectable for tests; defaults to localStorage when present.
let backend = null
export function setAiStorageForTests(storage) {
  backend = storage
}
function storage() {
  if (backend) return backend
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

function sanitize(raw) {
  const s = { ...DEFAULT_SETTINGS, models: { ...DEFAULT_MODELS }, keys: { gemini: '', anthropic: '' } }
  if (!raw || typeof raw !== 'object') return s
  if (AI_PROVIDERS.includes(raw.provider)) s.provider = raw.provider
  for (const p of AI_PROVIDERS) {
    if (typeof raw.models?.[p] === 'string' && raw.models[p].trim()) s.models[p] = raw.models[p].trim()
    if (typeof raw.keys?.[p] === 'string') s.keys[p] = raw.keys[p].trim()
  }
  for (const flag of ['spoilerGuard', 'libraryAccess', 'webSearch']) {
    if (typeof raw[flag] === 'boolean') s[flag] = raw[flag]
  }
  return s
}

export function loadAiSettings() {
  try {
    const raw = storage()?.getItem(STORAGE_KEY)
    return sanitize(raw ? JSON.parse(raw) : null)
  } catch {
    return sanitize(null)
  }
}

export function saveAiSettings(settings) {
  const clean = sanitize(settings)
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(clean))
  } catch { /* storage full/blocked: settings just won't persist */ }
  return clean
}

export function updateAiSettings(patch) {
  const current = loadAiSettings()
  return saveAiSettings({
    ...current,
    ...patch,
    models: { ...current.models, ...(patch.models ?? {}) },
    keys: { ...current.keys, ...(patch.keys ?? {}) },
  })
}

export function setApiKey(provider, key) {
  return updateAiSettings({ keys: { [provider]: String(key ?? '').trim() } })
}

export function clearApiKey(provider) {
  return setApiKey(provider, '')
}

export function getApiKey(settings, provider) {
  return settings?.keys?.[provider]?.trim() ?? ''
}

export function hasApiKey(settings, provider) {
  return getApiKey(settings, provider).length > 0
}

// "AIza…wXyZ" — enough to recognise which key is saved, never the key.
export function maskKey(key) {
  const k = String(key ?? '').trim()
  if (!k) return ''
  if (k.length <= 8) return '••••'
  return `${k.slice(0, 4)}…${k.slice(-4)}`
}
