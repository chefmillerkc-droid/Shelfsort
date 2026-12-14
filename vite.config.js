import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Build stamp baked in at build time (CI or local), shown in
// Settings so Casey/Clarence can tell exactly which build is on the
// phone — 2026-12-14 debugging was hampered by every build calling
// itself just "ShelfSort 0.8".
const buildStamp = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

export default defineConfig({
  // Relative asset paths so the built app works when hosted under a
  // subpath (e.g. GitHub Pages at /Shelfsort/) as well as at a root.
  base: './',
  plugins: [react()],
  define: {
    __BUILD_STAMP__: JSON.stringify(buildStamp),
  },
  // pdf.js uses top-level await; modern browsers / WebViews support it.
  build: { target: 'esnext' },
})
