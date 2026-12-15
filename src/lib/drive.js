// Google Drive layer: sign-in, recursive metadata index of the shelf
// folders, file download with progress, and the positions file.
//
// Auth model (personal sideloaded app, see GOOGLE_SETUP.md):
//   Web    — Google Identity Services token client, VITE_GOOGLE_CLIENT_ID.
//   Native — @capgo/capacitor-social-login (Android Credential Manager).
//            Google blocks OAuth in embedded WebViews
//            (disallowed_useragent), so the GIS flow cannot run inside
//            the Capacitor WebView; native sign-in is the only route.
//            The plugin is initialized with the WEB client ID; an
//            Android OAuth client (package com.shelfsort.app + signing
//            SHA-1) must also exist in Google Cloud. Custom Drive
//            scopes on Android additionally require MainActivity to
//            implement ModifiedMainActivityForSocialLoginPlugin and
//            forward onActivityResult — android/ is generated in CI,
//            so that patch must be a CI step or a committed android/
//            (flagged in GOOGLE_SETUP.md; workflow is coordinator-owned).
//   Scopes — drive.readonly for the library. drive.file is requested
//            only for positions sync, because drive.readonly CANNOT
//            write: the positions file lives in the hidden per-app
//            appDataFolder and drive.file can touch only files this
//            app created. Without that scope, positions are local-only
//            and every positions call still succeeds locally.
//
// Indexing is metadata only (id/name/size/mime/path). Bytes move only
// when downloadFile() is called, normally via cache.ensure() on open.
// No prefetching, no metadata guessing, no conversion.

import {
  driveConfig,
  isDriveConfigured,
  isNativeAuthConfigured,
  DRIVE_FILE_SCOPE,
} from './driveConfig.js'
import { normalizeItems } from './catalogDrive.js'
// Static imports ONLY for Capacitor packages (Casey 2026-12-14 5:48am
// CT): dynamic import('@capacitor/core') never resolved on device
// (sign-in stage=plugin-load timeout), same hang class as voice
// downloads. Static imports load with the main bundle — proven by
// nativeAudio/audioStore/haptics which already import statically.
import { Capacitor, registerPlugin } from '@capacitor/core'
import { SocialLogin } from '@capgo/capacitor-social-login'

export class DriveError extends Error {
  constructor(message, status = 0) {
    super(message)
    this.name = 'DriveError'
    this.status = status
  }
}

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'
const GIS_SRC = 'https://accounts.google.com/gsi/client'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
const POSITIONS_LOCAL_KEY = 'shelfsort.positions.v1'

// --- Platform / token state -----------------------------------------

export function isNativePlatform() {
  try {
    return Boolean(globalThis.Capacitor?.isNativePlatform?.())
  } catch {
    return false
  }
}

let token = null // { accessToken, expiresAt, scope }

export function getAccessToken() {
  if (token && token.expiresAt && Date.now() > token.expiresAt) token = null
  return token?.accessToken || null
}
export function isSignedIn() {
  return Boolean(getAccessToken())
}
export function grantedScopes() {
  return token?.scope ? token.scope.split(' ').filter(Boolean) : []
}
function hasScope(scope) {
  const granted = grantedScopes()
  // Unknown scope list (e.g. token injected by a native plugin): let
  // the API call decide and fall back gracefully on a 403.
  return granted.length === 0 || granted.includes(scope)
}

// A native auth plugin (once installed) or a test can inject its token
// here; everything below only needs a bearer token.
export function setAccessToken(accessToken, { expiresInSec = 3600, scope = '' } = {}) {
  token = accessToken
    ? { accessToken, expiresAt: Date.now() + expiresInSec * 1000, scope }
    : null
}

export function signOut() {
  const accessToken = token?.accessToken
  token = null
  try {
    globalThis.google?.accounts?.oauth2?.revoke?.(accessToken, () => {})
  } catch { /* revocation is best-effort; local token is already gone */ }
  if (isNativePlatform()) {
    // Best-effort; local token above is already cleared either way.
    Promise.resolve()
      .then(() => SocialLogin.logout({ provider: 'google' }))
      .catch(() => {})
  }
}

// --- Sign-in ----------------------------------------------------------

let gisPromise = null
function loadGis() {
  if (globalThis.google?.accounts?.oauth2) return Promise.resolve()
  if (!gisPromise) {
    gisPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script')
      script.src = GIS_SRC
      script.async = true
      script.onload = () => resolve()
      script.onerror = () => reject(new DriveError('Could not load Google Identity Services'))
      document.head.appendChild(script)
    })
  }
  return gisPromise
}

// signIn()                        -> drive.readonly (library only)
// signIn({ positionsSync: true }) -> + drive.file (positions file)
// Native signs in two-step: account first, then both Drive scopes
// (see signInNative). Resolves { accessToken, scope }. Throws
// DriveError with a plain explanation when unconfigured — the UI
// shows demo mode instead.
export async function signIn({ positionsSync = false, config = driveConfig, onStage, scopesOverride = null } = {}) {
  if (isNativePlatform()) {
    if (!isNativeAuthConfigured(config)) {
      throw new DriveError(
        'Native Google OAuth not configured: set VITE_GOOGLE_CLIENT_ID to ' +
        'the Web client ID and register the Android client (package ' +
        'com.shelfsort.app + signing SHA-1) — exact steps in GOOGLE_SETUP.md.',
      )
    }
    return signInNative(config, onStage, scopesOverride)
  }
  if (!isDriveConfigured(config)) {
    throw new DriveError(
      'Google sign-in not configured: set VITE_GOOGLE_CLIENT_ID ' +
      '(see GOOGLE_SETUP.md and .env.example). Demo mode needs no sign-in.',
    )
  }
  await loadGis()
  const scopes = positionsSync ? config.positionsScopes : config.scopes
  return new Promise((resolve, reject) => {
    const client = globalThis.google.accounts.oauth2.initTokenClient({
      client_id: config.clientId,
      scope: scopes.join(' '),
      callback: (response) => {
        if (response.error) {
          reject(new DriveError(`Google sign-in failed: ${response.error}`))
          return
        }
        setAccessToken(response.access_token, {
          expiresInSec: Number(response.expires_in) || 3600,
          scope: response.scope || scopes.join(' '),
        })
        resolve({ accessToken: response.access_token, scope: token.scope })
      },
      error_callback: (err) =>
        reject(new DriveError(`Google sign-in failed: ${err?.type || 'unknown error'}`)),
    })
    // Empty prompt reuses an existing grant silently when possible;
    // first sign-in (or a new scope) shows Google's consent screen.
    client.requestAccessToken({ prompt: '' })
  })
}

// Native: Credential Manager via @capgo/capacitor-social-login, in
// TWO steps (diagnostic split, 2026-12-14): both of Casey's accounts
// (glasshouse321 Family Link AND chef.millerkc non-Family-Link test
// user) failed [16] Account reauth with the standard picker twice and
// no consent screen, console fully verified. Step 1 signs in with NO
// custom scopes (plugin defaults openid/email/profile only) to isolate
// account pairing; Step 2 logs in again WITH both Drive scopes
// (drive.readonly library + drive.file positions) for the access
// token. Whichever step fails names itself in the error, so one
// attempt on device splits "Credential Manager reauth" from
// "Drive-scope authorization (AuthorizationClient / restricted scope
// in Testing / MainActivity patch)".
let nativeInitializedFor = null

// Login options for the native plugin. style:'bottom' +
// filterByAuthorizedAccounts:false are REQUIRED for Family Link
// supervised accounts: plugin docs say supervised accounts fail with
// NoCredential/[16] when authorized-account filtering applies, and
// filterByAuthorizedAccounts only exists on the bottom style.
// autoSelectEnabled stays off so the picker always shows.
// driveScopes=false (Step 1) omits `scopes` entirely — an empty array
// would still trip the plugin's MainActivity custom-scopes check.
export function nativeLoginOptions(config, { driveScopes = true } = {}) {
  const options = {
    style: 'bottom',
    filterByAuthorizedAccounts: false,
    autoSelectEnabled: false,
  }
  if (driveScopes) options.scopes = [...config.positionsScopes]
  return options
}

// Last 6 chars of the unique part of the client ID actually baked
// into this build (before .apps.googleusercontent.com), for stage
// errors — enough to verify the APK env value matches the console
// Web client without printing the whole ID.
export function clientIdSuffix(config) {
  const id = String(config?.clientId || '')
  if (!id) return '(none set)'
  const unique = id.split('.')[0]
  return `…${unique.slice(-6)}`
}

export function nativeStageError(stage, err, config) {
  const label = stage === 1
    ? 'Step 1 (account sign-in, no Drive scopes) failed'
    : 'Step 2 (Drive authorization) failed'
  const hint = stage === 1
    ? 'Account pairing itself is failing before scopes — check Android ' +
      'OAuth client package/SHA-1 and that this account is a test user. ' +
      'Error [28444] means package/SHA-1 mismatch.'
    : 'Account sign-in worked; Drive scopes are the problem — check ' +
      'restricted drive.readonly scope in Testing mode, test users, and ' +
      'the ModifiedMainActivityForSocialLoginPlugin patch (GOOGLE_SETUP.md).'
  return new DriveError(
    `${label}: ${err?.message || err} ` +
    `[webClientId ${clientIdSuffix(config)}] ${hint}`,
  )
}


// --- Native AuthorizationClient path (primary, 2026-12-14) -----------
// Credential Manager Step 1 [16] failed for both of Casey's accounts
// with console verified, so native sign-in now tries the
// ShelfSortDriveAuth plugin first: AuthorizationClient.authorize()
// shows its own account picker + Drive consent and returns an access
// token, no Credential Manager reauth pairing. SocialLogin two-step
// remains only as fallback when the plugin is absent from the build.

export function driveAuthScopes(config) {
  return [...config.positionsScopes]
}

// Diagnostic (build #47 resultCode=0, both accounts, no consent):
// authorize with ONLY drive.file to isolate restricted
// drive.readonly Testing-mode consent as the blocker.
export const DRIVE_FILE_ONLY_SCOPES = ['https://www.googleapis.com/auth/drive.file']

export function authorizationStageError(err, config) {
  return new DriveError(
    `AuthorizationClient Drive authorization failed: ${err?.message || err} ` +
    `[webClientId ${clientIdSuffix(config)}] This bypasses Credential ` +
    'Manager; check test users / restricted drive.readonly in Testing ' +
    'and that the account granted Drive access on the consent screen.',
  )
}

// Build #38 hang: authorize() neither resolved nor rejected and no
// picker appeared ("Signing in to Google…" forever). Race it against
// a named-stage deadline so the UI always recovers with a diagnosable
// error. A timeout must NOT fall back to Credential Manager (already
// proven broken for both accounts, and a late native result may still
// arrive — the Kotlin watchdog frees pendingCall at 90s). Cause is
// unproven: threading, an app-level network block, or Play services
// being blocked would all look like this, so the error names the
// possibilities instead of asserting one.
export const AUTHORIZATION_TIMEOUT_MS = 60_000

export const AUTHORIZATION_STAGES = {
  'plugin-load': 'Loading Google sign-in plugin…',
  'plugin-create': 'Creating Google sign-in plugin…',
  authorize: 'Waiting for Google account picker / consent…',
  profile: 'Fetching Google profile…',
}

export function authorizationTimeoutError(
  config,
  timeoutMs = AUTHORIZATION_TIMEOUT_MS,
  stage = 'authorize',
) {
  const seconds = timeoutMs / 1000
  const where = stage === 'plugin-load' || stage === 'plugin-create'
    ? 'the sign-in plugin was never created'
    : stage === 'profile'
      ? 'the Google profile fetch never returned'
      : 'no account picker/consent appeared'
  const err = new DriveError(
    `AuthorizationClient sign-in timed out after ${seconds} seconds — ` +
    `${where} (stage: ${stage}) ` +
    `[webClientId ${clientIdSuffix(config)}]. ` +
    'Wait a few seconds, then tap Sign in to retry. If it keeps ' +
    'timing out at the same stage, screenshot this message — the ' +
    'stage name is the clue.',
  )
  err.code = 'AUTHORIZATION_TIMEOUT'
  err.stage = stage
  return err
}

export function isAuthorizationTimeout(err) {
  return err?.code === 'AUTHORIZATION_TIMEOUT'
}

// plugin.authorize() with the 60s deadline. Late native settlement
// after the deadline is discarded by the race (its token is ignored;
// a retry re-authorizes, silently if the grant landed meanwhile).
export async function authorizeWithTimeout(plugin, scopes, config, {
  timeoutMs = AUTHORIZATION_TIMEOUT_MS,
} = {}) {
  let timer = null
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(authorizationTimeoutError(config, timeoutMs)), timeoutMs)
  })
  try {
    return await Promise.race([plugin.authorize({ scopes, serverClientId: config?.clientId || '' }), deadline])
  } finally {
    clearTimeout(timer)
  }
}

// Plugin-absent signals only — a real authorization failure (denied
// consent, ApiException status) must surface, not silently fall back
// to the Credential Manager path already proven broken on device.
export function isDriveAuthUnavailable(err) {
  const msg = String(err?.message || err || '')
  return /not implemented|unavailable|no such plugin|plugin.*not.*(found|registered)/i.test(msg)
}

// SYNCHRONOUS on purpose — never make this async and never await its
// result. registerPlugin returns a Proxy whose get trap answers ANY
// property, including 'then', with a plugin-method wrapper: the proxy
// is a thenable. An async function returning it (or `await proxy`)
// makes the promise machinery adopt it and call proxy.then(resolve,
// reject), which dispatches a native method named "then" that does
// not exist; the wrapper's rejection is discarded and the outer
// promise NEVER settles. That was the stage=plugin-load hang on
// device (Casey 2026-12-14 5:58-6:01am CT, static-import build):
// isNativePlatform/registerPlugin themselves are plain sync calls
// (verified in @capacitor/core dist: getPlatformId + Proxy creation,
// no bridge round-trip) and cannot block.
export function getDriveAuthPlugin() {
  try {
    if (!Capacitor?.isNativePlatform?.()) {
      throw new Error('ShelfSortDriveAuth plugin unavailable (not native)')
    }
    return registerPlugin('ShelfSortDriveAuth')
  } catch (err) {
    if (isDriveAuthUnavailable(err)) throw err
    throw new Error(
      `ShelfSortDriveAuth plugin unavailable (plugin-create failed: ${err?.message || err})`,
    )
  }
}

// Signing diagnostic (Settings): installed package + SHA-1 from
// the native plugin, to compare against the console Android
// client when Play services returns statusCode=8
// UNREGISTERED_ON_API_CONSOLE. Plugin obtained synchronously
// (thenable proxy — see getDriveAuthPlugin); only the method
// call's promise is awaited, never the proxy itself.
export async function getSigningInfo(pluginFactory = getDriveAuthPlugin) {
  const plugin = pluginFactory()
  const info = await plugin.signingInfo()
  return {
    packageName: String(info?.packageName || ''),
    sha1: String(info?.sha1 || ''),
  }
}

// Build 11:09 UTC hang (Casey 2026-12-14 5:21-5:23am CT): the 60s
// race covered ONLY plugin.authorize(). The dynamic plugin load
// before it and the userinfo fetch after it had no deadline at all,
// so either hang left "Signing in to Google…" forever with the timer
// never started or already cleared. The deadline now wraps the
// WHOLE flow (plugin load + authorize + profile), onStage names the
// current stage for the busy banner, and the profile fetch aborts
// at 10s (best-effort; a stored token is never held hostage to it).
export const USERINFO_TIMEOUT_MS = 10_000

export async function signInNativeAuthorizationClient(config, {
  pluginFactory = getDriveAuthPlugin,
  onStage,
  timeoutMs = AUTHORIZATION_TIMEOUT_MS,
  userinfoTimeoutMs = USERINFO_TIMEOUT_MS,
  fetchImpl = (...args) => fetch(...args),
  scopesOverride = null,
} = {}) {
  let stage = 'plugin-create'
  const setStage = (next) => {
    stage = next
    try { onStage?.(AUTHORIZATION_STAGES[next]) } catch { /* UI only */ }
  }
  const deadlineAt = Date.now() + timeoutMs
  let timer = null
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(authorizationTimeoutError(config, timeoutMs, stage)),
      timeoutMs,
    )
  })
  const flow = (async () => {
    setStage('plugin-create')
    // pluginFactory is synchronous (see getDriveAuthPlugin): the
    // returned plugin proxy is a thenable, so it must never be
    // awaited or returned from an async function. Injected test
    // factories may return a real Promise — only that is awaited.
    const created = pluginFactory()
    const plugin = created instanceof Promise ? await created : created
    setStage('authorize')
    let result
    try {
      result = await plugin.authorize({ scopes: scopesOverride?.length ? [...scopesOverride] : driveAuthScopes(config), serverClientId: config?.clientId || '' })
    } catch (err) {
      // Plugin-absent passes through unwrapped so signInNative can
      // fall back to SocialLogin; real failures name their stage.
      if (isDriveAuthUnavailable(err)) throw err
      throw authorizationStageError(err, config)
    }
    const accessToken = result?.accessToken
    if (!accessToken) {
      throw authorizationStageError(new Error('returned no access token'), config)
    }
    const granted = Array.isArray(result.grantedScopes) && result.grantedScopes.length
      ? result.grantedScopes.join(' ')
      : (scopesOverride?.length ? scopesOverride : config.positionsScopes).join(' ')
    setAccessToken(accessToken, { expiresInSec: 3600, scope: granted })
    // Identity for UI display; Drive scopes don't include userinfo,
    // so this is best-effort and never blocks a working token. It is
    // still deadline-bound: abort at 10s or whatever is left of the
    // overall deadline, whichever is sooner, then return token-only.
    setStage('profile')
    let profile = null
    const profileBudgetMs = Math.min(
      userinfoTimeoutMs, Math.max(0, deadlineAt - Date.now()))
    if (profileBudgetMs > 0) {
      const controller = new AbortController()
      const abortTimer = setTimeout(() => controller.abort(), profileBudgetMs)
      try {
        const res = await fetchImpl('https://www.googleapis.com/oauth2/v3/userinfo', {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: controller.signal,
        })
        if (res.ok) profile = await res.json()
      } catch { /* token already stored; profile is cosmetic */ } finally {
        clearTimeout(abortTimer)
      }
    }
    return { accessToken, scope: token.scope, profile }
  })()
  try {
    return await Promise.race([flow, deadline])
  } finally {
    clearTimeout(timer)
  }
}

async function signInNativeSocialLogin(config, onStage) {
  try { onStage?.(AUTHORIZATION_STAGES['plugin-create']) } catch { /* UI only */ }
  if (!SocialLogin) {
    throw new DriveError(
      'Native Google OAuth not configured: @capgo/capacitor-social-login ' +
      'is not available in this build. See GOOGLE_SETUP.md.',
    )
  }
  if (nativeInitializedFor !== config.clientId) {
    await SocialLogin.initialize({
      google: {
        webClientId: config.clientId,
        mode: 'online',
        // Step 1 (default OIDC scopes only) must not run
        // AuthorizationClient.authorize() — that stage is exactly
        // what the two-step split isolates. Step 2 requests custom
        // Drive scopes, so authorize still runs there.
        skipAuthOnlyAuthorizationAfterSignIn: true,
      },
    })
    nativeInitializedFor = config.clientId
  }
  // Step 1: account sign-in only, no custom scopes.
  try { onStage?.('Step 1: waiting for Google account picker…') } catch { /* UI only */ }
  try {
    await SocialLogin.login({
      provider: 'google',
      options: nativeLoginOptions(config, { driveScopes: false }),
    })
  } catch (err) {
    throw nativeStageError(1, err, config)
  }
  // Step 2: Drive authorization for the access token.
  try { onStage?.('Step 2: waiting for Drive consent…') } catch { /* UI only */ }
  let result
  try {
    ;({ result } = await SocialLogin.login({
      provider: 'google',
      options: nativeLoginOptions(config),
    }))
  } catch (err) {
    throw nativeStageError(2, err, config)
  }
  const accessToken = result?.accessToken?.token
  if (!accessToken) {
    throw new DriveError(
      'Step 2 (Drive authorization) returned no access token (only an ' +
      `ID token) [webClientId ${clientIdSuffix(config)}]. Drive needs ` +
      'the access token — check the MainActivity scope patch and that ' +
      'drive scopes were granted (GOOGLE_SETUP.md).',
    )
  }
  const expiresAt = Date.parse(result.accessToken.expires || '')
  setAccessToken(accessToken, {
    expiresInSec: Number.isFinite(expiresAt)
      ? Math.max(60, (expiresAt - Date.now()) / 1000)
      : 3600,
    // Plugin permission names may be short forms, not scope URLs;
    // login succeeding with both scopes requested is the grant signal,
    // and positions calls still fall back locally on any 403.
    scope: config.positionsScopes.join(' '),
  })
  return { accessToken, scope: token.scope }
}

// One native sign-in at a time: re-taps (buttons were not disabled
// in build 11:09 UTC) must not restart the deadline clock or stack
// authorize calls. Concurrent callers share the in-flight promise.
let nativeSignInInFlight = null

async function signInNative(config, onStage, scopesOverride = null) {
  if (nativeSignInInFlight) return nativeSignInInFlight
  nativeSignInInFlight = (async () => {
    // NO SocialLogin fallback: Credential Manager Step 1 failed [16]
    // for both accounts on device, and falling back masked the real
    // DriveAuth cause (Casey 2026-12-14 6:09am CT: plugin registration
    // missing from APK -> unavailable -> Step 1 [16] shown instead).
    // Surface the DriveAuth stage error verbatim.
    return signInNativeAuthorizationClient(config, { onStage, scopesOverride })
  })()
  try {
    return await nativeSignInInFlight
  } finally {
    nativeSignInInFlight = null
  }
}

export const signInForPositionsSync = (opts) => signIn({ ...opts, positionsSync: true })

// --- Drive REST -------------------------------------------------------

async function driveFetch(url, { method = 'GET', body, headers = {}, signal } = {}) {
  const accessToken = getAccessToken()
  if (!accessToken) throw new DriveError('Not signed in to Google Drive', 401)
  const res = await fetch(url, {
    method,
    body,
    signal,
    headers: { Authorization: `Bearer ${accessToken}`, ...headers },
  })
  if (!res.ok) {
    if (res.status === 401) token = null // expired/revoked: force re-sign-in
    let detail = ''
    try {
      detail = (await res.clone().json())?.error?.message || ''
    } catch { /* non-JSON error body */ }
    throw new DriveError(`Drive request failed (${res.status})${detail ? `: ${detail}` : ''}`, res.status)
  }
  return res
}

const escapeQueryValue = (v) => String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")

// Paginated files.list. Metadata fields only — never file contents.
async function listFiles(query, { spaces = 'drive', orderBy } = {}) {
  const files = []
  let pageToken = ''
  do {
    const params = new URLSearchParams({
      q: query,
      spaces,
      pageSize: '1000',
      fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,createdTime)',
    })
    if (orderBy) params.set('orderBy', orderBy)
    if (pageToken) params.set('pageToken', pageToken)
    const res = await driveFetch(`${DRIVE_API}/files?${params}`)
    const data = await res.json()
    files.push(...(data.files || []))
    pageToken = data.nextPageToken || ''
  } while (pageToken)
  return files
}

// Locate the shelf folders by exact name at any level of My Drive.
// If Casey ever has two folders with the same shelf name, the oldest
// wins (the original library folder) — documented in GOOGLE_SETUP.md.
export async function findShelfFolders(config = driveConfig) {
  const names = config.shelfFolders.map((n) => `name = '${escapeQueryValue(n)}'`).join(' or ')
  const folders = await listFiles(
    `(${names}) and mimeType = '${FOLDER_MIME}' and trashed = false`,
    { orderBy: 'createdTime' },
  )
  const byName = new Map()
  for (const folder of folders) {
    if (!byName.has(folder.name)) byName.set(folder.name, folder)
  }
  return config.shelfFolders
    .filter((name) => byName.has(name))
    .map((name) => ({ name, id: byName.get(name).id }))
}

// Recursive metadata index of every shelf folder. Returns normalized
// catalog items (see catalogDrive.js) whose paths mirror Drive exactly:
// "Books/Adam Binder/01 - White Trash Warlock - David R. Slayton.epub".
// onProgress({ shelf, foldersDone, filesFound }) is optional.
export async function indexDrive({ onProgress, config = driveConfig } = {}) {
  const shelves = await findShelfFolders(config)
  const raw = []
  let foldersDone = 0
  for (const shelf of shelves) {
    const queue = [{ id: shelf.id, path: shelf.name }]
    while (queue.length) {
      const folder = queue.shift()
      const children = await listFiles(
        `'${escapeQueryValue(folder.id)}' in parents and trashed = false`,
      )
      for (const child of children) {
        const childPath = `${folder.path}/${child.name}`
        if (child.mimeType === FOLDER_MIME) {
          queue.push({ id: child.id, path: childPath })
        } else {
          raw.push({
            id: child.id,
            name: child.name,
            size: Number(child.size) || 0,
            mimeType: child.mimeType || '',
            path: childPath,
          })
        }
      }
      foldersDone++
      onProgress?.({ shelf: shelf.name, foldersDone, filesFound: raw.length })
    }
  }
  return normalizeItems(raw)
}

// Download one file as a Blob, reporting { loaded, total, percent }.
// total falls back to the catalog size when Drive omits Content-Length.
export async function downloadFile(itemOrId, { onProgress, signal } = {}) {
  const id = typeof itemOrId === 'string' ? itemOrId : itemOrId?.id
  if (!id) throw new DriveError('downloadFile: item id is required')
  const res = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(id)}?alt=media`, { signal })
  const total = Number(res.headers.get('content-length')) || itemOrId?.size || 0
  const mimeType = itemOrId?.mimeType || res.headers.get('content-type') || ''
  if (!res.body?.getReader) {
    const blob = await res.blob()
    onProgress?.({ loaded: blob.size, total: total || blob.size, percent: 100 })
    return blob
  }
  const reader = res.body.getReader()
  const chunks = []
  let loaded = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.byteLength
    onProgress?.({ loaded, total, percent: total ? Math.min(100, (loaded / total) * 100) : null })
  }
  return new Blob(chunks, { type: mimeType })
}

// Adapter matching cache.ensure(item, fetchFn, onProgress).
export const driveFetchFn = (item, onProgress) => downloadFile(item, { onProgress })

// Range download [start, end) as a Blob — cover extraction reads
// zip tails / ID3 tags / moov heads without downloading whole
// books. Drive honors Range with 206. A 200 means the range was
// ignored and the body is the whole file from byte 0: slicing that
// locally (the old res.blob() path) silently downloads hundreds of
// MB for a cover thumbnail. So a 200 is only accepted when the
// whole body is small (content-length <= 2x the requested range
// + 1 MiB slack); past that the body is cancelled unread and a
// range-ignored error is thrown, so the cover pipeline falls back
// to its placeholder. Either way the body is stream-read and
// cancelled as soon as the requested bytes are in hand — never
// buffered whole.
export const RANGE_IGNORED_SLACK_BYTES = 1024 * 1024
export const rangeIgnoredLimit = (rangeLength) =>
  rangeLength * 2 + RANGE_IGNORED_SLACK_BYTES

function rangeIgnoredError(detail) {
  const err = new DriveError(
    `Drive range request ignored (range-ignored): ${detail}; ` +
    'refusing to download the whole file for a range read', 200)
  err.code = 'range-ignored'
  return err
}

async function cancelBody(res, reader) {
  try {
    if (reader) await reader.cancel()
    else if (res.body?.getReader) await res.body.getReader().cancel()
    else await res.body?.cancel?.()
  } catch { /* cancellation is best-effort; the throw still stands */ }
}

export async function downloadRange(itemOrId, start, end, { signal } = {}) {
  const id = typeof itemOrId === 'string' ? itemOrId : itemOrId?.id
  if (!id) throw new DriveError('downloadRange: item id is required')
  const s = Math.max(0, Math.floor(start) || 0)
  const e = Math.max(s, Math.floor(end) || 0)
  if (e <= s) return new Blob([])
  const rangeLength = e - s
  const res = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(id)}?alt=media`,
    { signal, headers: { Range: `bytes=${s}-${e - 1}` } })
  const type = res.headers.get('content-type') || ''
  const partial = res.status === 206
  const limit = rangeIgnoredLimit(rangeLength)
  if (!partial) {
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > limit) {
      await cancelBody(res)
      throw rangeIgnoredError(
        `200 with content-length ${declared} for a ${rangeLength}-byte range ` +
        `(limit ${limit})`)
    }
  }
  if (!res.body?.getReader) {
    // No streaming available: the content-length check above is the
    // guard; a small 200 slices as before.
    const blob = await res.blob()
    if (!partial && blob.size > limit) {
      throw rangeIgnoredError(
        `200 with ${blob.size}-byte body for a ${rangeLength}-byte range ` +
        `(limit ${limit})`)
    }
    return partial ? blob.slice(0, rangeLength) : blob.slice(s, e)
  }
  const reader = res.body.getReader()
  const chunks = []
  let collected = 0
  let offset = 0 // body offset of the next chunk (0-based even on 200)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunkStart = offset
      offset += value.byteLength
      // Bytes of this chunk that fall in the wanted window. On a
      // 206 the body IS the window; on a 200 it starts at byte 0,
      // so the prefix before s is discarded as it streams past.
      const from = partial ? 0 : Math.max(0, s - chunkStart)
      const to = partial
        ? Math.min(value.byteLength, rangeLength - collected)
        : Math.min(value.byteLength, e - chunkStart)
      if (to > from) {
        chunks.push(value.subarray(from, to))
        collected += to - from
      }
      if (collected >= rangeLength) {
        await cancelBody(res, reader)
        break
      }
      // Unknown-length 200 (no content-length to pre-check): cap
      // the bytes streamed past us at the same limit, so a chunked
      // whole-file body cannot slip the guard.
      if (!partial && offset > limit) {
        await cancelBody(res, reader)
        throw rangeIgnoredError(
          `200 streamed past ${limit} bytes for a ${rangeLength}-byte range`)
      }
    }
  } finally {
    try { reader.releaseLock() } catch { /* already cancelled */ }
  }
  return new Blob(chunks, { type })
}
export const driveRangeFetch = (item, start, end) => downloadRange(item, start, end)

// --- Positions file ---------------------------------------------------
// Shape is opaque to this layer: { [itemId]: { ..., updatedAt } }.
// Local copy is always written first and is the fallback whenever
// Drive sync is unavailable (no sign-in, readonly-only token, offline,
// API error) — positions are never lost because sync failed.

let memoryPositions = null
function readLocalPositions() {
  try {
    const raw = globalThis.localStorage?.getItem(POSITIONS_LOCAL_KEY)
    if (raw) return JSON.parse(raw)
  } catch { /* storage unavailable */ }
  return memoryPositions || {}
}
function writeLocalPositions(positions) {
  memoryPositions = positions
  try {
    globalThis.localStorage?.setItem(POSITIONS_LOCAL_KEY, JSON.stringify(positions))
  } catch { /* memory copy above still holds for this session */ }
}

// Newer updatedAt wins per item; entries without updatedAt lose to
// entries with one. Pure, exported for tests/UI reuse.
export function mergePositions(a = {}, b = {}) {
  const merged = { ...a }
  for (const [id, entry] of Object.entries(b)) {
    const existing = merged[id]
    if (!existing || (entry?.updatedAt || 0) >= (existing?.updatedAt || 0)) {
      merged[id] = entry
    }
  }
  return merged
}

async function findPositionsFile(config) {
  const files = await listFiles(
    `name = '${escapeQueryValue(config.positionsFileName)}' and trashed = false`,
    { spaces: 'appDataFolder' },
  )
  return files[0] || null
}

function positionsSyncUnavailableReason() {
  if (!isSignedIn()) return 'not signed in'
  if (!hasScope(DRIVE_FILE_SCOPE)) {
    return 'drive.readonly cannot write — sign in with positions sync (drive.file) to enable Drive positions'
  }
  return null
}

// -> { positions, source: 'drive'|'local', synced, reason? }
export async function readPositions({ config = driveConfig } = {}) {
  const local = readLocalPositions()
  const reason = positionsSyncUnavailableReason()
  if (reason) return { positions: local, source: 'local', synced: false, reason }
  try {
    const file = await findPositionsFile(config)
    if (!file) return { positions: local, source: 'local', synced: true }
    const blob = await downloadFile(file.id)
    const remote = JSON.parse(await blob.text())
    const merged = mergePositions(local, remote)
    writeLocalPositions(merged)
    return { positions: merged, source: 'drive', synced: true }
  } catch (err) {
    return { positions: local, source: 'local', synced: false, reason: err.message }
  }
}

// -> { synced, source: 'drive'|'local', reason? }  (never throws for
//    sync problems; the local write has already happened)
export async function writePositions(positions, { config = driveConfig } = {}) {
  writeLocalPositions(positions)
  const reason = positionsSyncUnavailableReason()
  if (reason) return { synced: false, source: 'local', reason }
  try {
    const existing = await findPositionsFile(config)
    const body = JSON.stringify(positions)
    if (existing) {
      await driveFetch(`${DRIVE_UPLOAD_API}/files/${encodeURIComponent(existing.id)}?uploadType=media`, {
        method: 'PATCH',
        body,
        headers: { 'Content-Type': 'application/json' },
      })
    } else {
      const boundary = `shelfsort-${Date.now()}`
      const metadata = JSON.stringify({
        name: config.positionsFileName,
        parents: ['appDataFolder'],
        mimeType: 'application/json',
      })
      await driveFetch(`${DRIVE_UPLOAD_API}/files?uploadType=multipart`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body:
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n` +
          `--${boundary}--`,
      })
    }
    return { synced: true, source: 'drive' }
  } catch (err) {
    return { synced: false, source: 'local', reason: err.message }
  }
}
