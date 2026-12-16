#!/usr/bin/env node
// Install the ShelfSortTts native plugin into the generated android/
// project. android/ is created by `npx cap add android` in CI and is
// not stored in this repo, so this runs after cap add/sync, before
// gradlew. Idempotent: safe to re-run (marker comments guard patches).
//
//   node native/tts-plugin/install.mjs [--fetch-sherpa]
//
// --fetch-sherpa downloads the sherpa-onnx Android AAR from the
// k2-fsa/sherpa-onnx GitHub release into the plugin module's libs/.
// Override the asset with SHERPA_AAR_URL=<direct .aar url> if the
// release layout changes. Without the flag (or the env var) the AAR
// must already exist at android/shelfsort-tts/libs/sherpa-onnx.aar.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')
const androidDir = join(repoRoot, 'android')
const moduleDir = join(androidDir, 'shelfsort-tts')
const fetchSherpa = process.argv.includes('--fetch-sherpa')

function fail(msg) {
  console.error(`[tts-plugin] ERROR: ${msg}`)
  process.exit(1)
}
function info(msg) { console.log(`[tts-plugin] ${msg}`) }

if (!existsSync(androidDir)) {
  fail('android/ not found — run `npx cap add android` first.')
}

// 1. Copy the plugin module in.
cpSync(join(here, 'android'), moduleDir, { recursive: true })
info(`copied plugin module -> ${moduleDir}`)

// 2. settings.gradle: include the module.
{
  const path = join(androidDir, 'settings.gradle')
  let text = readFileSync(path, 'utf8')
  if (!text.includes("':shelfsort-tts'")) {
    text += "\n// ShelfSortTts local plugin (native/tts-plugin)\ninclude ':shelfsort-tts'\n"
    writeFileSync(path, text)
    info('settings.gradle: included :shelfsort-tts')
  }
}

// 3. Root build.gradle: Kotlin Gradle plugin classpath (the generated
//    Capacitor project is Java-only; our module is Kotlin).
{
  const path = join(androidDir, 'build.gradle')
  let text = readFileSync(path, 'utf8')
  if (!text.includes('kotlin-gradle-plugin')) {
    const anchor = text.match(/.*classpath.*com\.android\.tools\.build:gradle.*\n/)
    if (!anchor) fail('android/build.gradle: could not find AGP classpath line to anchor Kotlin classpath')
    text = text.replace(
      anchor[0],
      anchor[0] + "        classpath 'org.jetbrains.kotlin:kotlin-gradle-plugin:2.0.21'\n",
    )
    writeFileSync(path, text)
    info('android/build.gradle: added Kotlin Gradle plugin classpath')
  }
}

// 4. app/build.gradle: depend on the module + arm64-only ABIs.
{
  const path = join(androidDir, 'app', 'build.gradle')
  let text = readFileSync(path, 'utf8')
  if (!text.includes("project(':shelfsort-tts')")) {
    const anchor = text.match(/dependencies\s*\{\n/)
    if (!anchor) fail('android/app/build.gradle: no dependencies block found')
    text = text.replace(
      anchor[0],
      anchor[0] + "    implementation project(':shelfsort-tts') // ShelfSortTts\n",
    )
    info('app/build.gradle: added implementation project(\':shelfsort-tts\')')
  }
  if (!text.includes('sherpa-onnx.aar')) {
    const anchor = text.match(/dependencies\s*\{\n/)
    if (!anchor) fail('android/app/build.gradle: no dependencies block found')
    text = text.replace(
      anchor[0],
      anchor[0] + "    implementation files('../shelfsort-tts/libs/sherpa-onnx.aar') // ShelfSortTts runtime AAR\n",
    )
    info('app/build.gradle: added sherpa-onnx AAR implementation dep')
  }
  if (!text.includes('shelfsort-tts abiFilters')) {
    const anchor = text.match(/.*versionName.*\n/)
    if (!anchor) fail('android/app/build.gradle: no versionName line to anchor abiFilters')
    text = text.replace(
      anchor[0],
      anchor[0] +
        '        // shelfsort-tts abiFilters: sherpa-onnx arm64 only, keeps APK lean\n' +
        "        ndk { abiFilters 'arm64-v8a' }\n",
    )
    info('app/build.gradle: set abiFilters arm64-v8a')
  }
  writeFileSync(path, text)
}

// 5. MainActivity: register the plugin class.
{
  const javaRoot = join(androidDir, 'app', 'src', 'main', 'java')
  const findMain = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) { const hit = findMain(p); if (hit) return hit }
      else if (entry.name === 'MainActivity.java') return p
    }
    return null
  }
  const mainPath = existsSync(javaRoot) ? findMain(javaRoot) : null
  if (!mainPath) fail('MainActivity.java not found under android/app/src/main/java')
  let text = readFileSync(mainPath, 'utf8')
  if (!text.includes('ShelfSortTtsPlugin')) {
    text = text.replace(
      /(package [^;]+;\n)/,
      '$1\nimport android.os.Bundle;\nimport com.shelfsort.tts.ShelfSortTtsPlugin;\n',
    )
    if (/void onCreate\(/.test(text)) {
      text = text.replace(
        /(super\.onCreate\([^)]*\);\n)/,
        '$1        registerPlugin(ShelfSortTtsPlugin.class);\n',
      )
    } else {
      text = text.replace(
        /(public class MainActivity extends BridgeActivity \{)/,
        '$1\n    @Override\n    public void onCreate(Bundle savedInstanceState) {\n' +
          '        registerPlugin(ShelfSortTtsPlugin.class);\n' +
          '        super.onCreate(savedInstanceState);\n    }\n',
      )
    }
    if (!text.includes('registerPlugin(ShelfSortTtsPlugin.class)')) {
      fail(`could not patch ${mainPath} — register ShelfSortTtsPlugin manually`)
    }
    writeFileSync(mainPath, text)
    info(`MainActivity: registered ShelfSortTtsPlugin (${mainPath})`)
  }
  // ShelfSortDriveAuth (AuthorizationClient Drive auth, same module).
  // Separate idempotent patch so existing android/ trees gain it too.
  let text2 = readFileSync(mainPath, 'utf8')
  if (!text2.includes('ShelfSortDriveAuthPlugin')) {
    if (!text2.includes('import com.shelfsort.tts.ShelfSortDriveAuthPlugin;')) {
      text2 = text2.replace(
        /(import com\.shelfsort\.tts\.ShelfSortTtsPlugin;\n)/,
        '$1import com.shelfsort.tts.ShelfSortDriveAuthPlugin;\n',
      )
    }
    text2 = text2.replace(
      /(registerPlugin\(ShelfSortTtsPlugin\.class\);\n)/,
      '$1        registerPlugin(ShelfSortDriveAuthPlugin.class);\n',
    )
    if (!text2.includes('registerPlugin(ShelfSortDriveAuthPlugin.class)')) {
      fail(`could not patch ${mainPath} — register ShelfSortDriveAuthPlugin manually`)
    }
    writeFileSync(mainPath, text2)
    info(`MainActivity: registered ShelfSortDriveAuthPlugin (${mainPath})`)
  }
  // ShelfSortAuto (Android Auto bridge, same module). Separate
  // idempotent patch, same pattern as DriveAuth above. NOTE:
  // scripts/patch-main-activity.mjs rewrites MainActivity wholesale
  // in CI, so the registration must exist THERE too — patching only
  // here is how DriveAuth vanished from early APKs (2026-12-14).
  let text3 = readFileSync(mainPath, 'utf8')
  if (!text3.includes('ShelfSortAutoPlugin')) {
    if (!text3.includes('import com.shelfsort.tts.ShelfSortAutoPlugin;')) {
      text3 = text3.replace(
        /(import com\.shelfsort\.tts\.ShelfSortDriveAuthPlugin;\n)/,
        '$1import com.shelfsort.tts.ShelfSortAutoPlugin;\n',
      )
    }
    text3 = text3.replace(
      /(registerPlugin\(ShelfSortDriveAuthPlugin\.class\);\n)/,
      '$1        registerPlugin(ShelfSortAutoPlugin.class);\n',
    )
    if (!text3.includes('registerPlugin(ShelfSortAutoPlugin.class)')) {
      fail(`could not patch ${mainPath} — register ShelfSortAutoPlugin manually`)
    }
    writeFileSync(mainPath, text3)
    info(`MainActivity: registered ShelfSortAutoPlugin (${mainPath})`)
  }
}

// 6. sherpa-onnx AAR.
const aarPath = join(moduleDir, 'libs', 'sherpa-onnx.aar')
async function fetchSherpaAar() {
  // Direct pinned asset URL: the unauthenticated GitHub API listing
  // rate-limits (403) on shared CI runners, so don't query it.
  let url = process.env.SHERPA_AAR_URL
    || 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-static-link-onnxruntime-1.13.8.aar'
  if (!url) {
    info('querying k2-fsa/sherpa-onnx latest release for an Android AAR asset…')
    const res = await fetch('https://api.github.com/repos/k2-fsa/sherpa-onnx/releases/tags/v1.13.8', {
      headers: { 'User-Agent': 'ShelfSort-TTS-install', Accept: 'application/vnd.github+json' },
    })
    if (!res.ok) fail(`GitHub API ${res.status} listing sherpa-onnx releases`)
    const release = await res.json()
    const assets = release.assets || []
    const aar = assets.find((a) => a.name.startsWith('sherpa-onnx-static-link-onnxruntime') && a.name.endsWith('.aar'))
      || assets.find((a) => a.name.endsWith('.aar') && !a.name.includes('rknn'))
    if (!aar) {
      fail(
        `no .aar asset in sherpa-onnx release ${release.tag_name}. ` +
        'Set SHERPA_AAR_URL to a direct AAR download, or place the AAR at ' +
        'android/shelfsort-tts/libs/sherpa-onnx.aar manually. ' +
        `Assets seen: ${assets.map((a) => a.name).join(', ')}`,
      )
    }
    url = aar.browser_download_url
    info(`found ${aar.name} (${release.tag_name})`)
  }
  const res = await fetch(url, { headers: { 'User-Agent': 'ShelfSort-TTS-install' } })
  if (!res.ok) fail(`downloading sherpa-onnx AAR: HTTP ${res.status} from ${url}`)
  const bytes = Buffer.from(await res.arrayBuffer())
  mkdirSync(dirname(aarPath), { recursive: true })
  writeFileSync(aarPath, bytes)
  info(`sherpa-onnx AAR -> ${aarPath} (${(bytes.length / 1e6).toFixed(1)} MB)`)
  // The plugin compiles against com.k2fsa.sherpa.onnx.OfflineTts. If a
  // future AAR ships only native libs, fail here with a clear message
  // instead of a cryptic Kotlin unresolved-reference in Gradle.
  if (!bytes.includes(Buffer.from('OfflineTts')) && bytes.length < 5e6) { // classes.jar is nested-compressed; size+name check only
    fail(
      'downloaded AAR does not appear to contain the OfflineTts Kotlin API ' +
      '(com.k2fsa.sherpa.onnx). Vendor sherpa-onnx/kotlin-api/Tts.kt from ' +
      'the k2-fsa/sherpa-onnx repo into the plugin sources, or pick a ' +
      'different SHERPA_AAR_URL. See native/tts-plugin/README.md.',
    )
  }
}

if (fetchSherpa || process.env.SHERPA_AAR_URL) {
  await fetchSherpaAar()
} else if (!existsSync(aarPath)) {
  fail(
    'sherpa-onnx.aar missing. Re-run with --fetch-sherpa (downloads from ' +
    'k2-fsa/sherpa-onnx releases) or set SHERPA_AAR_URL.',
  )
}

// final registration check: all plugins must be registered
{
  const javaRoot = join(androidDir, 'app', 'src', 'main', 'java')
  const findMain = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) { const hit = findMain(p); if (hit) return hit }
      else if (entry.name === 'MainActivity.java') return p
    }
    return null
  }
  const mainPath = findMain(javaRoot)
  const text = mainPath ? readFileSync(mainPath, 'utf8') : ''
  for (const cls of ['ShelfSortTtsPlugin', 'ShelfSortDriveAuthPlugin', 'ShelfSortAutoPlugin']) {
    if (!text.includes(`registerPlugin(${cls}.class)`)) {
      fail(`${cls} not registered in MainActivity after install`)
    }
  }
  info('MainActivity: ShelfSortTtsPlugin + ShelfSortDriveAuthPlugin + ShelfSortAutoPlugin registered')
}
info('done. Next: cd android && ./gradlew assembleDebug')
