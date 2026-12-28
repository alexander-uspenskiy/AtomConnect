// Appearance: mode (system / light / dark) and color scheme, remembered per device. Load in <head> after theme.css so the
// first paint already has the right colors. The native apps are told the resolved colors, to match their own chrome.
(function () {
  var SCHEMES = { teal: 'Teal', ocean: 'Ocean', violet: 'Violet', berry: 'Berry', amber: 'Amber', graphite: 'Graphite' };
  var MODES = ['system', 'light', 'dark'];
  var root = document.documentElement, mode, scheme;
  var get = function (k) { try { return localStorage.getItem(k); } catch (_e) { return null; } };
  var put = function (k, v) { try { localStorage.setItem(k, v); } catch (_e) {} };

  function read() {
    var m = get('theme'), s = get('scheme');
    mode = MODES.indexOf(m) >= 0 ? m : 'system';
    scheme = Object.prototype.hasOwnProperty.call(SCHEMES, s) ? s : 'teal';
  }

  // Both the light and the dark set, so an app can still follow the system setting while the page is not running
  function palette() {
    var css = getComputedStyle(root);
    var v = function (n) { return css.getPropertyValue('--' + n).trim(); };
    var set = function (p) {
      return { bg: v(p + 'bg'), surface: v(p + 'surface'), surface2: v(p + 'surface2'), line: v(p + 'line'), fg: v(p + 'fg'), mute: v(p + 'mute'),
               accent: v(p + 'accent'), accentFg: v(p + 'accent-fg'), danger: v(p + 'danger') };
    };
    return { mode: mode, scheme: scheme, light: set('l-'), dark: set('d-'),
             call: { top: v('call-top'), bottom: v('call-bottom'), tint: v('call-tint'), tintFg: v('call-tint-fg') } };
  }

  function tellApp() {
    try {
      var p = palette(), w = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.atom;
      if (window.AtomAndroid && window.AtomAndroid.setTheme) window.AtomAndroid.setTheme(JSON.stringify(p));
      if (w) w.postMessage({ type: 'theme', theme: p });
      if (window.AtomDesktop && window.AtomDesktop.post) window.AtomDesktop.post({ type: 'theme', theme: p });
    } catch (_e) {}
  }

  function apply() {
    root.setAttribute('data-scheme', scheme);
    if (mode === 'system') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', mode);
    var meta = document.querySelector('meta[name=theme-color]');
    var accent = getComputedStyle(root).getPropertyValue('--accent').trim();
    if (meta && accent) meta.content = accent;
    tellApp();
  }

  read(); apply();
  try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () { apply(); }); } catch (_e) {}
  // another open tab (call page, admin) changed it
  window.addEventListener('storage', function (e) { if (e.key === 'theme' || e.key === 'scheme') { read(); apply(); } });

  window.AtomTheme = {
    SCHEMES: SCHEMES, MODES: MODES,
    mode: function () { return mode; },
    scheme: function () { return scheme; },
    setMode: function (m) { if (MODES.indexOf(m) < 0) return; mode = m; put('theme', m); apply(); },
    setScheme: function (s) { if (!Object.prototype.hasOwnProperty.call(SCHEMES, s)) return; scheme = s; put('scheme', s); apply(); },
  };
})();
