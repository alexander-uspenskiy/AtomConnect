// Auto-update. Checks 20 s after launch (so it never competes with a call that is being set up), then every 6 hours,
// because the app sits in the tray for days. Also on demand: the "Check for updates" menu item and the page's Update button.
// A version the user was already asked about is not offered again until they ask or restart the app.
//
// A check is a single GET of a tiny static file (latest.yml) from the newest GitHub release, so it uses neither the
// Cloudflare Workers quota nor the GitHub API rate limit. The installer itself is only downloaded when a newer
// version exists (Windows: downloaded in the background, differential via the .blockmap, installed on quit or on
// "Restart now"; never while a call is running). macOS updates need a notarized build, so until then the Mac app only
// tells the user and opens the download page.
const { app, dialog, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const prefs = require('./prefs');

const FEED = 'https://github.com/alexander-uspenskiy/AtomConnect/releases/latest/download';
const IS_WIN = process.platform === 'win32';
const START_DELAY_MS = 20000;
const EVERY_MS = 6 * 60 * 60 * 1000;

let api = null, ready = null, manual = false, checking = false, offered = null;

function init({ getWindow, isBusy, beforeInstall }) {
  api = { getWindow, isBusy, beforeInstall };
  if (!app.isPackaged) return; // dev runs have no update metadata

  autoUpdater.setFeedURL({ provider: 'generic', url: FEED });
  autoUpdater.autoDownload = IS_WIN;           // mac: tell the user, they install from the download page
  autoUpdater.autoInstallOnAppQuit = IS_WIN;   // "Later" still installs when the app quits
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;

  autoUpdater.on('error', (e) => {
    checking = false;
    if (manual) { manual = false; dialog.showMessageBox(getWindow() || undefined, { type: 'info', message: 'Could not check for updates', detail: String((e && e.message) || e).slice(0, 300) }); }
  });
  autoUpdater.on('update-not-available', () => {
    checking = false;
    if (manual) { manual = false; dialog.showMessageBox(getWindow() || undefined, { type: 'info', message: 'AtomConnect is up to date', detail: 'Version ' + app.getVersion() }); }
  });
  autoUpdater.on('update-available', async (info) => {
    const asked = manual; checking = false; manual = false;
    if (asked) offered = null;
    if (IS_WIN) return; // downloads on its own, prompt comes with update-downloaded
    if (offered === info.version) return;
    offered = info.version;
    const r = await dialog.showMessageBox(getWindow() || undefined, { type: 'info', message: `AtomConnect ${info.version} is available`, detail: `You have ${app.getVersion()}.`, buttons: ['Open download page', 'Later'], defaultId: 0, cancelId: 1 });
    if (r.response === 0) shell.openExternal(prefs.clientUrl + '/download/');
  });
  autoUpdater.on('update-downloaded', (info) => { if (offered !== info.version) { ready = info; prompt(); } });

  setTimeout(() => { check(false); setInterval(() => check(false), EVERY_MS); }, START_DELAY_MS);
}

function check(isManual) {
  if (!app.isPackaged) { if (isManual) dialog.showMessageBox({ type: 'info', message: 'Updates are disabled in development runs' }); return; }
  if (checking) return;
  checking = true; manual = !!isManual;
  autoUpdater.checkForUpdates().catch(() => { checking = false; });
}

/** An update is downloaded: offer the restart, unless a call is running (then ask again when it ends). */
async function prompt() {
  if (!ready || !api) return;
  if (api.isBusy()) return;
  const info = ready; ready = null; offered = info.version;
  const r = await dialog.showMessageBox(api.getWindow() || undefined, { type: 'question', message: `AtomConnect ${info.version} is ready to install`, detail: 'The app restarts for a few seconds. If you choose Later it installs the next time AtomConnect quits.', buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1 });
  if (r.response === 0) { api.beforeInstall(); autoUpdater.quitAndInstall(false, true); }
}

module.exports = { init, check, onIdle: prompt };
