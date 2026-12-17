// Persisted Drive catalog + "was signed in" flag.
//
// Bug (Casey, 2026-12-17, Galaxy Tab A11+): closing the app signed
// him out of Drive and wiped everything not pinned. Root cause: the
// access token lived only in JS memory and the indexed catalog only
// in React state, so every cold start was a signed-out empty library
// (only Local/pinned items showed). Downloaded bytes were still on
// disk, just invisible without the catalog.
//
// Fix: catalog items are plain JSON, so persist them; remember that
// sign-in succeeded once, so startup can silently re-authorize
// (AuthorizationClient resolves without UI while the grant stands)
// and re-index in the background. The access token itself is never
// persisted — it is short-lived and re-minted by authorize().

export const CATALOG_KEY = 'shelfsort-drive-catalog-v1'
export const SIGNED_IN_KEY = 'shelfsort-drive-signed-in-v1'

const defaultStorage = () => {
  try { return globalThis.localStorage || null } catch { return null }
}

export function loadCatalog(storage = defaultStorage()) {
  try {
    const parsed = JSON.parse(storage?.getItem(CATALOG_KEY) || '[]')
    if (!Array.isArray(parsed)) return []
    return parsed.filter((i) => i && typeof i === 'object' && i.id && i.title)
  } catch { return [] }
}

export function saveCatalog(items, storage = defaultStorage()) {
  try {
    storage?.setItem(CATALOG_KEY, JSON.stringify(items || []))
    return true
  } catch { return false } // quota: catalog re-indexes on sign-in anyway
}

export function wasSignedIn(storage = defaultStorage()) {
  try { return storage?.getItem(SIGNED_IN_KEY) === '1' } catch { return false }
}

export function setWasSignedIn(value, storage = defaultStorage()) {
  try {
    if (value) storage?.setItem(SIGNED_IN_KEY, '1')
    else storage?.removeItem(SIGNED_IN_KEY)
  } catch { /* best-effort */ }
}
