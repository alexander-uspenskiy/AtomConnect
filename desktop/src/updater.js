// Auto-update. Checks 20 s after launch (so it never competes with a call that is being set up), then every 6 hours,
// because the app sits in the tray for days. Also on demand: the "Check for updates" menu item and the page's Update button.
// A version the user was already asked about is not offered again until they ask or restart the app.
//
// A check is a single GET of a tiny static file (latest.yml) from the newest GitHub release, so it uses neither the
// Cloudflare Workers quota nor the GitHub API rate limit. The installer itself is only downloaded when a newer
// version exists (Windows: downloaded in the background, differential via the .blockmap, installed on quit or on
// "Restart now"; macOS: downloaded and swapped in by mac-install.js once the user agrees). The page's Update button is
// that agreement: it downloads, installs and restarts without further questions. Never while a call is running.
const { app, dialog, shell, net } = require('electron');
const path = require('path');
const macInstall = require('./mac-install');
const { autoUpdater } = require('electron-updater');
const prefs = require('./prefs');

const FEED = 'https://github.com/alexander-uspenskiy/AtomConnect/releases/latest/download';
const IS_WIN = process.platform === 'win32';
const START_DELAY_MS = 20000;
const EVERY_MS = 6 * 60 * 60 * 1000;

let api = null, ready = null, manual = false, checking = false, offered = null;
let wanted = false, installing = false; // wanted: the user clicked Update, so install as soon as it is possible

/** Progress for the page's update banner. */
function report(state, percent = 0) {
  const w = api && api.getWindow();
  if (w) w.webContents.executeJavaScript(`window.atomUpdate && window.atomUpdate(${JSON.stringify(state)}, ${Number(percent) || 0})`).catch(() => {});
}

function restartWindows() { api.beforeInstall(); autoUpdater.quitAndInstall(true, true); }

async function installMac(info) {
  if (installing) return;
  installing = true;
  try {
    report('downloading', 0);
    const bundle = path.resolve(process.execPath, '../../..');
    const staged = await macInstall.stage({ bundle, info, feed: FEED, arch: process.arch, appId: 'app.atomconnect.desktop', fetchImpl: (u) => net.fetch(u), onProgress: (p) => report('downloading', p) });
    while (api.isBusy()) await new Promise((r) => setTimeout(r, 5000)); // a call started meanwhile
    report('installing');
    macInstall.swapAfterExit({ bundle, staged, pid: process.pid });
    api.beforeInstall(); app.quit();
  } catch (e) {
    installing = false; wanted = false; report('error');
    const r = await dialog.showMessageBox(api.getWindow() || undefined, { type: 'warning', message: 'The update could not be installed', detail: String((e && e.message) || e).slice(0, 300), buttons: ['Open download page', 'Close'], defaultId: 0, cancelId: 1 });
    if (r.response === 0) shell.openExternal(prefs.clientUrl + '/download/');
  }
}

function init({ getWindow, isBusy, beforeInstall }) {
  api = { getWindow, isBusy, beforeInstall };
  if (!app.isPackaged) return; // dev runs have no update metadata

  autoUpdater.setFeedURL({ provider: 'generic', url: FEED });
  autoUpdater.autoDownload = IS_WIN;           // mac: mac-install.js downloads, after the user agrees
  autoUpdater.autoInstallOnAppQuit = IS_WIN;   // "Later" still installs when the app quits
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;

  autoUpdater.on('error', (e) => {
    checking = false;
    if (wanted) { wanted = false; report('error'); }
    if (manual) { manual = false; dialog.showMessageBox(getWindow() || undefined, { type: 'info', message: 'Could not check for updates', detail: String((e && e.message) || e).slice(0, 300) }); }
  });
  autoUpdater.on('update-not-available', () => {
    checking = false;
    if (wanted) { wanted = false; manual = false; report('current'); return; }
    if (manual) { manual = false; dialog.showMessageBox(getWindow() || undefined, { type: 'info', message: 'AtomConnect is up to date', detail: 'Version ' + app.getVersion() }); }
  });
  autoUpdater.on('update-available', async (info) => {
    const asked = manual; checking = false; manual = false;
    if (asked) offered = null;
    if (IS_WIN) { if (wanted) report('downloading', 0); return; } // downloads on its own, then update-downloaded
    if (wanted) return installMac(info);
    if (offered === info.version) return;
    offered = info.version;
    const r = await dialog.showMessageBox(getWindow() || undefined, { type: 'info', message: `AtomConnect ${info.version} is available`, detail: `You have ${app.getVersion()}.`, buttons: ['Update now', 'Later'], defaultId: 0, cancelId: 1 });
    if (r.response === 0) { wanted = true; installMac(info); }
  });
  autoUpdater.on('download-progress', (p) => { if (wanted) report('downloading', Math.floor(p.percent)); });
  autoUpdater.on('update-downloaded', (info) => { if (wanted || offered !== info.version) { ready = info; prompt(); } });

  setTimeout(() => { check(false); setInterval(() => check(false), EVERY_MS); }, START_DELAY_MS);
}

function check(isManual, install) {
  if (!app.isPackaged) { if (isManual) dialog.showMessageBox({ type: 'info', message: 'Updates are disabled in development runs' }); return; }
  if (install) { wanted = true; offered = null; }
  if (checking || installing) return;
  checking = true; manual = !!isManual && !install;
  autoUpdater.checkForUpdates().catch(() => { checking = false; });
}

/** An update is downloaded: offer the restart, unless a call is running (then ask again when it ends). */
async function prompt() {
  if (!ready || !api) return;
  if (api.isBusy()) return;
  const info = ready; ready = null; offered = info.version;
  if (wanted) { report('installing'); return restartWindows(); }
  const r = await dialog.showMessageBox(api.getWindow() || undefined, { type: 'question', message: `AtomConnect ${info.version} is ready to install`, detail: 'The app restarts for a few seconds. If you choose Later it installs the next time AtomConnect quits.', buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1 });
  if (r.response === 0) restartWindows();
}

module.exports = { init, check, onIdle: prompt };
