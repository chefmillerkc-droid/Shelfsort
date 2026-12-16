// ShelfSort Drive configuration — STUB ONLY, no credentials live here.
//
// Casey fills these in via environment variables (web build) after doing
// the one-time Google Cloud setup in GOOGLE_SETUP.md. Nothing in this
// file is a secret: an OAuth *client ID* is a public identifier. There
// is deliberately no client secret anywhere — the browser/Android token
// flows used here do not need one, and a secret must never ship in an app.
//
// Web (Vite): set VITE_GOOGLE_CLIENT_ID in .env.local (see .env.example).
// Native (Capacitor/Android): @capgo/capacitor-social-login uses
// Android Credential Manager. It is initialized with the WEB client ID
// (never the Android one); the Android OAuth client exists only in
// Google Cloud, identified by package name + signing SHA-1, proving
// the APK may call Google. VITE_GOOGLE_ANDROID_CLIENT_ID is recorded
// here only as a setup checklist marker — no code passes it anywhere.
// Google blocks OAuth in embedded WebViews (disallowed_useragent), so
// there is no WebView fallback on native. See GOOGLE_SETUP.md.

// Top-level Drive folders that become shelves, in display order.
// Shelves mirror Drive exactly — this list is the only curation.
export const SHELF_FOLDERS = [
  'Books',
  'Comics',
  'Audiobooks',
  'TTRPG Source Books',
  'WOD',
  'Book Covers',
]

// Read the library. This scope alone can NEVER write anything.
export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly'

// Create/read/update only files this app itself created (used solely for
// the small positions file in the hidden appDataFolder). It does not
// grant access to Casey's books. Positions Drive-sync needs this scope
// because drive.readonly cannot write; without it positions stay local.
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file'

// import.meta.env exists under Vite; guard so Node tests can import this.
const env = (typeof import.meta !== 'undefined' && import.meta.env) || {}

export const driveConfig = {
  // Web OAuth client ID (…apps.googleusercontent.com). Empty = sign-in unconfigured.
  clientId: env.VITE_GOOGLE_CLIENT_ID || '',
  // Android OAuth client ID, recorded for setup detection only.
  androidClientId: env.VITE_GOOGLE_ANDROID_CLIENT_ID || '',
  // Must match capacitor.config.json appId and the Android OAuth client.
  androidPackage: 'com.shelfsort.app',
  // Default sign-in asks for read-only Drive. Positions sync is opt-in
  // and additionally requests DRIVE_FILE_SCOPE (see drive.js).
  scopes: [DRIVE_READONLY_SCOPE],
  positionsScopes: [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE],
  // Small JSON file in Drive's hidden per-app folder (appDataFolder).
  positionsFileName: 'shelfsort-positions.json',
  shelfFolders: SHELF_FOLDERS,
}

export function isDriveConfigured(config = driveConfig) {
  return Boolean(config.clientId)
}

export function isNativeAuthConfigured(config = driveConfig) {
  // Only the web client ID goes in code. The Android client (package +
  // SHA-1) must also exist in Google Cloud or Credential Manager fails
  // at runtime with [28444] — the app cannot detect that from here.
  return Boolean(config.clientId)
}
