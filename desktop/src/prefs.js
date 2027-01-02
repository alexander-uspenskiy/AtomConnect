// Server settings and app preferences, stored as JSON in the user data folder.
// Mirrors android Prefs.kt / ios Prefs.swift (clientUrl + signalingHost, https only).
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const DEFAULT_URL = 'https://atomconnect-client.atomhealth.workers.dev';
const file = () => path.join(app.getPath('userData'), 'prefs.json');
let cache = null;

function load() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch (_e) { cache = {}; }
  return cache;
}
function save() { try { fs.mkdirSync(path.dirname(file()), { recursive: true }); fs.writeFileSync(file(), JSON.stringify(cache, null, 2)); } catch (_e) {} }

const clean = (s) => String(s || '').trim().replace(/\/+$/, '');

module.exports = {
  DEFAULT_URL,
  get clientUrl() { return clean(load().clientUrl) || DEFAULT_URL; },
  get signalingHost() { return clean(load().signalingHost); },
  get loginPrompted() { return !!load().loginPrompted; },
  set loginPrompted(v) { load().loginPrompted = !!v; save(); },
  get loginDeclined() { return !!load().loginDeclined; },
  set loginDeclined(v) { load().loginDeclined = !!v; save(); },
  get lastVersion() { return load().lastVersion; },
  set lastVersion(v) { load().lastVersion = v; save(); },
  get theme() { return load().theme; },
  set theme(t) { load().theme = t; save(); },
  set(clientUrl, signalingHost) { const c = load(); c.clientUrl = clean(clientUrl); c.signalingHost = clean(signalingHost); save(); },
  reset() { const c = load(); delete c.clientUrl; delete c.signalingHost; save(); },
  /** Error message, or '' when acceptable. */
  validate(s) {
    let u; try { u = new URL(String(s).trim()); } catch (_e) { return 'Not a valid URL'; }
    if (u.protocol !== 'https:') return 'URL must start with https:// (camera and mic need a secure origin)';
    if (!u.hostname) return 'URL has no host';
    return '';
  },
  get host() { try { return new URL(this.clientUrl).host; } catch (_e) { return ''; } },
  targetUrl(room) {
    const u = new URL(this.clientUrl);
    if (this.signalingHost) u.searchParams.set('server', this.signalingHost);
    if (room) u.hash = room;
    return u.toString();
  },
};
