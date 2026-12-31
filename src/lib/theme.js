// ShelfSort themes. Each theme is a set of CSS variables applied to
// :root; the stylesheet reads only variables, so a theme swap is a
// variable swap. Choice persists in localStorage.
const KEY = 'shelfsort-theme-v1'

export const THEMES = [
  {
    id: 'magenta', name: 'Magenta',
    vars: {
      '--bg': '#000000', '--bg2': '#12060e', '--surface': '#1c0a16',
      '--surface2': '#2b1220', '--text': '#ffffff', '--grey': '#c9a9bd',
      '--grey2': '#9b7f8f', '--accent': '#ff2e93', '--accent-fill': '#e20074',
      '--accent-ink': '#ffffff', '--line': '#331726',
      '--head1': '#3d0030', '--head2': '#8a0052', '--head3': '#c4006e',
    },
  },
  {
    id: 'midnight', name: 'Midnight Blue',
    vars: {
      '--bg': '#0e0f12', '--bg2': '#15171c', '--surface': '#1f222a',
      '--surface2': '#2a2e38', '--text': '#f2f3f5', '--grey': '#9aa0a6',
      '--grey2': '#6f757d', '--accent': '#8ab4f8', '--accent-fill': '#a8c7fa',
      '--accent-ink': '#0b1b33', '--line': '#262a33',
      '--head1': '#0e0f12', '--head2': '#151a26', '--head3': '#1d2a44',
    },
  },
  {
    id: 'violet', name: 'Violet',
    vars: {
      '--bg': '#0a0614', '--bg2': '#120a24', '--surface': '#1a1033',
      '--surface2': '#26184a', '--text': '#f4f0ff', '--grey': '#b3a6d9',
      '--grey2': '#8577ad', '--accent': '#a78bfa', '--accent-fill': '#8b5cf6',
      '--accent-ink': '#ffffff', '--line': '#2a1c52',
      '--head1': '#1c0b3d', '--head2': '#3b1478', '--head3': '#5b21b6',
    },
  },
  {
    id: 'ember', name: 'Ember',
    vars: {
      '--bg': '#0d0705', '--bg2': '#180d08', '--surface': '#221209',
      '--surface2': '#331b0e', '--text': '#fff4ec', '--grey': '#d3b096',
      '--grey2': '#a37f63', '--accent': '#fb923c', '--accent-fill': '#ea580c',
      '--accent-ink': '#ffffff', '--line': '#3d2010',
      '--head1': '#2e0d02', '--head2': '#6b2404', '--head3': '#9a3412',
    },
  },
  {
    id: 'forest', name: 'Forest',
    vars: {
      '--bg': '#050d08', '--bg2': '#0a1710', '--surface': '#10241a',
      '--surface2': '#1a3627', '--text': '#ecfdf3', '--grey': '#9fc4ae',
      '--grey2': '#71917f', '--accent': '#34d399', '--accent-fill': '#059669',
      '--accent-ink': '#ffffff', '--line': '#1d3d2c',
      '--head1': '#022c1a', '--head2': '#065f46', '--head3': '#047857',
    },
  },
  {
    id: 'crimson', name: 'Crimson',
    vars: {
      '--bg': '#0d0507', '--bg2': '#180a0e', '--surface': '#221016',
      '--surface2': '#331824', '--text': '#fff1f2', '--grey': '#d3a0ac',
      '--grey2': '#a37682', '--accent': '#fb7185', '--accent-fill': '#e11d48',
      '--accent-ink': '#ffffff', '--line': '#3d1a26',
      '--head1': '#2e020d', '--head2': '#6b0420', '--head3': '#9f1239',
    },
  },
  {
    id: 'paper', name: 'Paper (light)',
    vars: {
      '--bg': '#f7f3ea', '--bg2': '#fffdf7', '--surface': '#ffffff',
      '--surface2': '#ece4d4', '--text': '#2a2118', '--grey': '#7a6a58',
      '--grey2': '#a08d76', '--accent': '#b45309', '--accent-fill': '#b45309',
      '--accent-ink': '#ffffff', '--line': '#e3d9c6',
      '--head1': '#78350f', '--head2': '#92400e', '--head3': '#b45309',
    },
  },
]

export function themeById(id) {
  return THEMES.find((t) => t.id === id) || THEMES[0]
}

export function loadThemeId(store) {
  try {
    const s = store || globalThis.localStorage
    return s?.getItem(KEY) || THEMES[0].id
  } catch { return THEMES[0].id }
}

export function saveThemeId(id, store) {
  try {
    const s = store || globalThis.localStorage
    s?.setItem(KEY, id)
  } catch { /* private mode etc. — theme just won't persist */ }
}

export function applyTheme(id, root) {
  const t = themeById(id)
  const el = root || globalThis.document?.documentElement
  if (!el) return t
  for (const [k, v] of Object.entries(t.vars)) el.style.setProperty(k, v)
  el.dataset.theme = t.id
  return t
}
