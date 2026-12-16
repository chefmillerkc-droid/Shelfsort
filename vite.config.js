import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Build stamp baked in at build time (CI or local), shown in
// Settings so Casey/Clarence can tell exactly which build is on the
// phone — 2026-12-14 debugging was hampered by every build calling
// itself just "ShelfSort 0.8".
const buildStamp = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

const libarchiveNodeBranchIgnore = () => ({
  // libarchive.js worker-bundle has a Node-only branch (guarded by a
  // process.versions.node check, never taken in browser/WebView) using
  // new URL("./", import.meta.url); mark it @vite-ignore so Vite does
  // not warn that it cannot resolve it at build time.
  name: 'libarchive-node-branch-ignore',
  transform(code, id) {
    if (id.includes('libarchive.js') && code.includes('new URL("./",import.meta.url)')) {
      return code.replaceAll(
        'new URL("./",import.meta.url)',
        'new URL(/* @vite-ignore */ "./",import.meta.url)',
      )
    }
  },
})

export default defineConfig({
  // Relative asset paths so the built app works when hosted under a
  // subpath (e.g. GitHub Pages at /Shelfsort/) as well as at a root.
  base: './',
  plugins: [react(), libarchiveNodeBranchIgnore()],
  define: {
    __BUILD_STAMP__: JSON.stringify(buildStamp),
  },
  // pdf.js uses top-level await; modern browsers / WebViews support it.
  // libarchive.js worker-bundle has a Node-only branch (guarded by a
  // process.versions.node check, never taken in browser/WebView) that
  // dynamic-imports Node's "module". Externalizing it silences Vite's
  // "externalized for browser compatibility" warning; the import stays
  // in the output but is unreachable outside Node.
  build: {
    target: 'esnext',
    rollupOptions: { external: ['module'] },
  },
  worker: {
    plugins: () => [libarchiveNodeBranchIgnore()],
    rollupOptions: { external: ['module'] },
  },
})
