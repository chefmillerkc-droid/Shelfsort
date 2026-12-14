# ShelfSort Google Drive setup (one-time, Casey)

ShelfSort reads your library straight from Google Drive: shelves mirror
your Drive folders (`Books`, `Comics`, `Audiobooks`,
`TTRPG Source Books`, `WOD`, `Book Covers`), metadata is indexed,
books download on open into the on-device cache (no size cap). Until this setup is done the
app runs in demo mode on bundled metadata and cannot fetch book bytes.

Auth shape, so the steps make sense:

- **Web build:** Google Identity Services token client.
- **Android app:** `@capgo/capacitor-social-login` → Android Credential
  Manager. Google blocks OAuth inside embedded WebViews
  (`disallowed_useragent`), so the web flow can never run inside the
  Capacitor app — native sign-in is the only route.
- **Scopes:** `drive.readonly` (read the library; cannot write
  anything) + `drive.file` (only for the small positions file in
  Drive's hidden per-app `appDataFolder`; `drive.file` can touch only
  files ShelfSort itself created, never your books). `drive.readonly`
  alone cannot write, which is why positions sync needs the second
  scope. Without it, positions still save on-device.
- **Two OAuth clients, one Google Cloud project:** a **Web** client
  (its ID goes in the app) and an **Android** client (package name +
  signing SHA-1, exists only in Google Cloud — its ID is never passed
  to the plugin; using the Android ID as `webClientId` is the classic
  mistake and fails).

## 1. Google Cloud project + Drive API

1. Go to <https://console.cloud.google.com> signed in as the Google
   account that owns the Drive library.
2. Top bar project picker → **New Project** → name it `ShelfSort` →
   **Create**, then make sure that project is selected.
3. **APIs & Services → Library** → search **Google Drive API** →
   **Enable**.

## 2. OAuth consent screen

1. **APIs & Services → OAuth consent screen** (newer consoles:
   **Google Auth Platform → Branding / Audience**).
2. User type **External** → app name `ShelfSort`, your email for
   support/developer contact → save through the steps.
3. **Audience / Test users:** while the app is in **Testing**, only
   listed test users can sign in — add your own Google account email.
   (Publishing to Production would trigger Google verification for
   Drive scopes; for a personal sideloaded app, staying in Testing
   with yourself as test user is the intended route. Note: refresh
   tokens in Testing expire after 7 days, but ShelfSort uses
   short-lived access tokens and just asks you to sign in again.)
4. **Data access / Scopes:** add
   `https://www.googleapis.com/auth/drive.readonly` and
   `https://www.googleapis.com/auth/drive.file`.

## 3. Web OAuth client (the ID that goes in the app)

1. **APIs & Services → Credentials → Create Credentials → OAuth
   client ID**.
2. Application type **Web application**, name `ShelfSort Web`.
3. **Authorized JavaScript origins:** add every origin the web build
   is served from, e.g. `http://localhost:5173` for local dev and the
   deployed site origin if you host it. (No redirect URIs needed for
   the token-client flow.)
4. **Create** → copy the client ID (`…apps.googleusercontent.com`).
5. Put it in `.env.local` (copy from `.env.example`):
   `VITE_GOOGLE_CLIENT_ID=<that ID>`. For CI builds, set the same
   variable in the workflow environment / repo variables.

## 4. Stable signing keystore (do this BEFORE the Android client)

The Android OAuth client is bound to the SHA-1 of the key that signs
the APK. GitHub Actions runners generate a **fresh debug keystore on
every run**, so its SHA-1 changes every build — registering that SHA-1
is not viable; sign-in would break on the next build. The fix is one
stable keystore, kept as a GitHub Actions secret, decoded in the
workflow so every APK is signed with the same key.

1. Create the keystore once, on any machine with a JDK (keep the file
   and passwords somewhere safe — losing it means a new SHA-1, a new
   Android OAuth client, and uninstall/reinstall to update the app):

   ```bash
   keytool -genkeypair -v -keystore shelfsort.keystore \
     -alias shelfsort -keyalg RSA -keysize 2048 -validity 10000
   ```

2. Get its SHA-1 (this is the value for step 5):

   ```bash
   keytool -list -v -keystore shelfsort.keystore -alias shelfsort
   # copy the "SHA1:" fingerprint line
   ```

3. Base64-encode the keystore for the secret:

   ```bash
   base64 -w0 shelfsort.keystore   # Linux; macOS: base64 -i shelfsort.keystore
   ```

4. In GitHub: repo **Settings → Secrets and variables → Actions** →
   add secrets:
   - `ANDROID_KEYSTORE_BASE64` — the base64 blob from step 3
   - `ANDROID_KEYSTORE_PASSWORD` — keystore password
   - `ANDROID_KEY_ALIAS` — `shelfsort`
   - `ANDROID_KEY_PASSWORD` — key password
5. **Workflow requirement (coordinator owns the workflow file):**
   before the Gradle build, decode the secret to a file and sign the
   APK with it (debug or release variant — either is fine for
   sideloading, but it must be this key every time), e.g.:

   ```yaml
   - name: Decode signing keystore
     env:
       ANDROID_KEYSTORE_BASE64: ${{ secrets.ANDROID_KEYSTORE_BASE64 }}
     run: echo "$ANDROID_KEYSTORE_BASE64" | base64 -d > "$RUNNER_TEMP/shelfsort.keystore"
   ```

   then point Gradle signing config at `$RUNNER_TEMP/shelfsort.keystore`
   with the password/alias secrets. Never commit the keystore or
   passwords to the repo.

   Local alternative for checking a build you already have:
   `cd android && ./gradlew signingReport` prints variant SHA-1s, and
   `keytool -printcert -jarfile app.apk` prints the SHA-1 of an
   installed APK — useful to confirm the APK in hand matches the
   registered client.

## 5. Android OAuth client

1. **APIs & Services → Credentials → Create Credentials → OAuth
   client ID**.
2. Application type **Android**, name `ShelfSort Android`.
3. Package name: `com.shelfsort.app` (matches `capacitor.config.json`).
4. SHA-1 certificate fingerprint: the stable keystore SHA-1 from
   step 4.2.
5. **Create.** Optionally record the Android client ID in
   `.env.local` as `VITE_GOOGLE_ANDROID_CLIENT_ID` (checklist marker
   only; no code passes it anywhere).

One Android client per signing key: if you ever sign with a different
key (e.g. a separate release key, or Play App Signing later), create
another Android client with that SHA-1 in the same project.

## 6. MainActivity patch (CI requirement — read this)

Custom Google API scopes on Android (our Drive scopes) require the
app's `MainActivity` to implement the plugin's marker interface
`ModifiedMainActivityForSocialLoginPlugin` and forward
`onActivityResult` to the plugin. On a stock Capacitor
`BridgeActivity`, `SocialLogin.login({ options: { scopes: [...] } })`
is rejected at runtime.

`android/` is gitignored and generated in CI (`npx cap add android` /
`cap sync`), so a hand-edited MainActivity would vanish on the next
build. **Requirement for the workflow (coordinator-owned):** after
generating/syncing `android/` and before the Gradle build, a CI step
must patch
`android/app/src/main/java/com/shelfsort/app/MainActivity.java` to:

```java
package com.shelfsort.app;

import android.content.Intent;
import com.getcapacitor.BridgeActivity;
import ee.forgr.capacitor.social.login.ModifiedMainActivityForSocialLoginPlugin;

public class MainActivity extends BridgeActivity
        implements ModifiedMainActivityForSocialLoginPlugin {

    @Override
    public void IHaveModifiedTheMainActivityForTheUseWithSocialLoginPlugin() {
        // Marker only — tells the plugin custom scopes are safe to request.
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        // BridgeActivity routes this to plugins (the social-login
        // plugin's handleOnActivityResult); do not swallow it.
        super.onActivityResult(requestCode, resultCode, data);
    }
}
```

(Checked against installed `@capgo/capacitor-social-login` 8.7.13:
the plugin gates custom scopes on
`activity instanceof ModifiedMainActivityForSocialLoginPlugin`, and
Capacitor's BridgeActivity forwards `onActivityResult` to the
plugin. Re-verify names if the plugin is upgraded.) The alternative is committing a generated `android/`
directory to the repo with the patch in it — either works, but one of
the two must happen or native Drive-scope sign-in will fail.

## 7. Verify

1. Web: `npm run dev`, open the app, sign in — consent screen lists
   Drive read + app-file access; shelves populate from Drive.
2. Android: install the CI APK (signed with the stable keystore),
   sign in — Credential Manager account picker, then consent for the
   Drive scopes; shelves populate; open a book and it downloads.
3. Positions: read a bit, reopen — position restored. It syncs via
   the `appDataFolder` positions file when the `drive.file` scope was
   granted, and stays on-device otherwise.

## Troubleshooting

- **`[28444] Developer console is not set up correctly`** — package
  name / SHA-1 / web client ID mismatch. The plugin logs `package=`,
  `signingSha1=`, and masked `webClientId` under Logcat tag
  `GoogleProvider`; compare against the Android client in the same
  Google Cloud project as the Web client. Most common cause here:
  APK signed with an ephemeral CI debug key instead of the stable
  keystore (step 4).
- **`disallowed_useragent`** — OAuth was attempted in a WebView. On
  Android that means native sign-in was bypassed; the app must use
  Credential Manager via the plugin, never the web GIS flow in-app.
- **Scope/MainActivity rejection on login** — the step 6 patch is
  missing from that build.
- **Sign-in works, shelves empty** — shelf folders are found by exact
  name (`Books`, `Comics`, `Audiobooks`, `TTRPG Source Books`, `WOD`,
  `Book Covers`). If two Drive folders share a shelf name, the oldest
  one wins; rename or merge the duplicate in Drive.
- **`access_denied` / app not verified** — your account is not on the
  consent screen's test-user list (step 2.3), or a scope is missing
  from Data access (step 2.4).
