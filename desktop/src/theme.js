// The color scheme chosen on the web page (client/public/theme.js), so the window, title bar and the app's own pages
// (error, server settings) match it. Teal until the page has reported.
const { nativeTheme } = require('electron');
const prefs = require('./prefs');

const KEYS = ['bg', 'surface', 'line', 'fg', 'mute', 'accent', 'accentFg', 'danger'];
const DEFAULT = {
  mode: 'system',
  light: { bg: '#f6f7f9', surface: '#ffffff', line: '#dee2e8', fg: '#111827', mute: '#646e7d', accent: '#0d9488', accentFg: '#ffffff', danger: '#b91c1c' },
  dark: { bg: '#0b0d11', surface: '#13161c', line: '#2a303b', fg: '#e6e9ee', mute: '#949dab', accent: '#2dd4bf', accentFg: '#042f2e', danger: '#f87171' },
};

/** A copy holding only the expected fields, or null unless it is a complete set of #rrggbb colors. */
function clean(t) {
  if (!t || !['system', 'light', 'dark'].includes(t.mode)) return null;
  const out = { mode: t.mode };
  for (const side of ['light', 'dark']) {
    out[side] = {};
    for (const k of KEYS) {
      const v = t[side] && t[side][k];
      if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v)) return null;
      out[side][k] = v;
    }
  }
  return out;
}

const current = () => clean(prefs.theme) || DEFAULT;
/** The colors in effect now; nativeTheme.themeSource already carries the chosen mode. */
const colors = () => current()[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];

module.exports = { clean, current, colors };
