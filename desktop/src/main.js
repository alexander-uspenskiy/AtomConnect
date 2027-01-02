// AtomConnect desktop shell (Windows + macOS): hosts the web client in Electron and adds what a browser tab cannot do:
// stay alive in the tray so calls can ring after the window is closed, pop the window to the front on an incoming call,
// native notifications, run at login, and the atomconnect://join/<room> deep link.
const {
  app, BrowserWindow, Tray, Menu, Notification, ipcMain, session, shell, dialog, nativeImage,
  powerSaveBlocker, desktopCapturer, systemPreferences, nativeTheme,
} = require('electron');
const path = require('path');
const prefs = require('./prefs');
const theme = require('./theme');
const updater = require('./updater');
const autostart = require('./autostart');

const SCHEME = 'atomconnect';
const ROOM_RE = /^[\w-]{1,64}$/;
const PLATFORM = process.platform === 'win32' ? 'windows' : 'macos';
const IS_MAC = process.platform === 'darwin';

// Present as plain Chromium plus our marker: the web client reads it to register this device as "Windows app" / "Mac app".
app.userAgentFallback = app.userAgentFallback
  .replace(/\s?Electron\/\S+/, '').replace(/\s?atomconnect-desktop\/\S+/i, '').replace(/\s?AtomConnect\/\S+/, '')
  + ` AtomConnectDesktop/${app.getVersion()} (${PLATFORM})`;

let win = null, tray = null, settingsWin = null;
let quitting = false, inCall = false, blockerId = null;
let ringNote = null, alwaysOnTopTimer = null;
const startHidden = process.argv.includes('--hidden') || (IS_MAC && app.getLoginItemSettings().wasOpenedAtLogin);

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

// ---------- helpers ----------
const clientHost = () => prefs.host;
const urlHost = (u) => { try { return new URL(u).host; } catch (_e) { return ''; } };
const isClientUrl = (u) => !!u && urlHost(u) === clientHost() && u.startsWith('https:');
const isLocalUrl = (u) => !!u && u.startsWith('file://');
const fromClient = (e) => isClientUrl(e.senderFrame && e.senderFrame.url);
const fromLocal = (e) => isLocalUrl(e.senderFrame && e.senderFrame.url);
const js = (code) => (win && !win.isDestroyed() ? win.webContents.executeJavaScript(code, true).catch(() => {}) : Promise.resolve());
const asset = (n) => path.join(__dirname, n);

function parseRoom(arg) {
  if (typeof arg !== 'string' || !arg.startsWith(SCHEME + '://')) return null;
  try { const room = decodeURIComponent(new URL(arg).pathname.split('/').filter(Boolean).pop() || ''); return ROOM_RE.test(room) ? room : null; }
  catch (_e) { return null; }
}

/** atomconnect://google?code=<64 hex>: one-time code from the Google sign-in bridge page (system browser) */
function parseGoogle(arg) {
  if (typeof arg !== 'string' || !arg.startsWith(SCHEME + '://google')) return null;
  try { const u = new URL(arg); const c = u.hostname === 'google' ? u.searchParams.get('code') : null; return c && /^[0-9a-f]{64}$/.test(c) ? c : null; }
  catch (_e) { return null; }
}
function openGoogle(code) {
  showWindow();
  const run = () => js(`window.atomGoogle && window.atomGoogle(${JSON.stringify(code)})`);
  if (isClientUrl(win.webContents.getURL()) && !win.webContents.isLoading()) run(); else win.webContents.once('did-finish-load', () => setTimeout(run, 500));
}

function showWindow() {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
  if (IS_MAC) app.dock.show();
}

/** Bring the window above everything for a few seconds (incoming call), then drop back to a normal window. */
function surfaceForCall() {
  showWindow();
  if (!win) return;
  win.setAlwaysOnTop(true, 'screen-saver');
  win.moveTop();
  clearTimeout(alwaysOnTopTimer);
  alwaysOnTopTimer = setTimeout(() => { if (win && !win.isDestroyed()) win.setAlwaysOnTop(false); }, 5000);
  if (IS_MAC) app.dock.bounce('critical'); else win.flashFrame(true);
}

function openRoom(room) {
  showWindow();
  if (isClientUrl(win.webContents.getURL())) js(`window.atomJoin && window.atomJoin(${JSON.stringify(room)})`);
  else win.loadURL(prefs.targetUrl(room));
}

// ---------- window ----------
function loadClient() {
  win.loadURL(prefs.targetUrl()).catch(() => {}); // failures are handled by did-fail-load
}
function showError(msg) {
  if (!win || win.isDestroyed()) return;
  win.loadFile(asset('error.html'), { query: { msg: String(msg).slice(0, 300) } }).catch(() => {});
}

function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 380, minHeight: 520, show: false, autoHideMenuBar: true,
    backgroundColor: theme.colors().bg, title: 'AtomConnect', icon: asset('tray@2x.png'),
    webPreferences: {
      preload: asset('preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false, // a hidden window must keep its inbox socket and ringtone running
      autoplayPolicy: 'no-user-gesture-required', // the ringtone plays while nobody has touched the page
      spellcheck: true,
    },
  });
  const wc = win.webContents;

  wc.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => {
    if (isClientUrl(url) || isLocalUrl(url) || url.startsWith('blob:')) return;
    e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url);
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => { if (isMain && code !== -3) showError(desc + (url ? ' (' + urlHost(url) + ')' : '')); });
  wc.on('did-navigate', (_e, url, httpCode) => { if (httpCode >= 400 && isClientUrl(url)) showError('HTTP ' + httpCode); });
  wc.on('render-process-gone', () => setTimeout(loadClient, 1000));
  wc.on('context-menu', (_e, p) => {
    const items = [];
    if (p.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' });
    else if (p.selectionText) items.push({ role: 'copy' });
    if (p.linkURL && /^https?:/.test(p.linkURL)) items.push({ label: 'Open link in browser', click: () => shell.openExternal(p.linkURL) });
    if (items.length) Menu.buildFromTemplate(items).popup();
  });

  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); if (IS_MAC && !settingsWin) app.dock.hide(); } });
  win.on('focus', () => win.flashFrame(false));
  win.once('ready-to-show', () => { if (!startHidden) win.show(); });
  loadClient();
}

// ---------- permissions, screen share ----------
function setupSession() {
  const ses = session.defaultSession;
  const allowed = new Set(['media', 'display-capture', 'notifications', 'fullscreen', 'clipboard-sanitized-write', 'clipboard-read']);
  ses.setPermissionRequestHandler(async (wc, perm, cb, details) => {
    const ok = allowed.has(perm) && isClientUrl(details.requestingUrl || wc.getURL());
    if (ok && perm === 'media' && IS_MAC) { // macOS asks the user once per app
      for (const t of details.mediaTypes || []) { if (t === 'audio' || t === 'video') { try { await systemPreferences.askForMediaAccess(t === 'audio' ? 'microphone' : 'camera'); } catch (_e) {} } }
    }
    cb(ok);
  });
  ses.setPermissionCheckHandler((wc, perm, origin) => allowed.has(perm) && isClientUrl(origin));

  // Screen share: macOS 15+ gets the system picker, everything else a simple list of screens and windows.
  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    if (!isClientUrl(request.frame && request.frame.url)) return callback({});
    if (IS_MAC && systemPreferences.getMediaAccessStatus('screen') === 'denied') {
      const r = await dialog.showMessageBox(win, { type: 'info', message: 'Screen Recording is turned off for AtomConnect', detail: 'Allow it in System Settings, Privacy & Security, Screen Recording, then restart the app.', buttons: ['Open System Settings', 'Cancel'], defaultId: 0, cancelId: 1 });
      if (r.response === 0) shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
      return callback({});
    }
    let sources = [];
    try { sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } }); } catch (_e) {}
    if (!sources.length) return callback({});
    const pick = await new Promise((resolve) => {
      let picked = null;
      const items = sources.map((s) => ({ label: s.name.slice(0, 60) || s.id, click: () => { picked = s; } }));
      Menu.buildFromTemplate([{ label: 'Share screen or window', enabled: false }, { type: 'separator' }, ...items]).popup({ window: win, callback: () => setTimeout(() => resolve(picked), 0) });
    });
    pick ? callback({ video: pick }) : callback({});
  }, { useSystemPicker: true });
}

// ---------- color scheme ----------
/** Light or dark title bar per the mode picked on the page; the scheme's background behind the windows. */
function applyTheme() {
  nativeTheme.themeSource = theme.current().mode;
  paintWindows();
}
function paintWindows() {
  for (const w of [win, settingsWin]) if (w && !w.isDestroyed()) w.setBackgroundColor(theme.colors().bg);
}

// ---------- native bridge (window.AtomDesktop.post) ----------
let overlayImg = null;
function redDot() {
  if (overlayImg) return overlayImg;
  const s = 16, buf = Buffer.alloc(s * s * 4);
  for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
    const inside = (x - 7.5) ** 2 + (y - 7.5) ** 2 <= 7 ** 2, o = (y * s + x) * 4;
    buf[o] = 0x3b; buf[o + 1] = 0x30; buf[o + 2] = 0xe5; buf[o + 3] = inside ? 255 : 0; // BGRA
  }
  return (overlayImg = nativeImage.createFromBitmap(buf, { width: s, height: s }));
}
function setBadge(n) {
  n = Math.max(0, Math.min(999, Number(n) || 0));
  if (IS_MAC) app.dock.setBadge(n ? String(n) : '');
  else if (win && !win.isDestroyed()) win.setOverlayIcon(n ? redDot() : null, n ? n + ' unread' : '');
  if (tray) tray.setToolTip(n ? `AtomConnect (${n} unread)` : 'AtomConnect');
}

function endRing() {
  if (ringNote) { try { ringNote.close(); } catch (_e) {} ringNote = null; }
  clearTimeout(alwaysOnTopTimer); if (win && !win.isDestroyed()) { win.setAlwaysOnTop(false); win.flashFrame(false); }
}

function incomingCall(name, room) {
  endRing();
  surfaceForCall();
  if (!Notification.isSupported()) return;
  const n = new Notification({
    title: 'Incoming call', body: String(name).slice(0, 80), urgency: 'critical', timeoutType: 'never', silent: true, // the page plays the ringtone
    actions: IS_MAC ? [{ type: 'button', text: 'Accept' }, { type: 'button', text: 'Decline' }] : undefined,
    closeButtonText: IS_MAC ? 'Decline' : undefined,
  });
  const press = (id) => js(`(function(){var b=document.getElementById('${id}'),w=document.getElementById('incoming');if(b&&w&&w.classList.contains('show'))b.click();})()`);
  n.on('click', () => showWindow());
  n.on('action', (_e, i) => { if (i === 0) { showWindow(); press('incAccept'); } else press('incDecline'); });
  n.on('close', () => { if (ringNote === n) ringNote = null; });
  ringNote = n; n.show();
}

ipcMain.on('atom:post', (e, msg) => {
  if (!fromClient(e) || !msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'badge': setBadge(msg.count); break;
    case 'update': updater.check(true, true); break;
    case 'theme': { const t = theme.clean(msg.theme); if (t) { prefs.theme = t; applyTheme(); } break; }
    case 'incoming': if (typeof msg.name === 'string') incomingCall(msg.name, String(msg.room || '')); break;
    case 'incoming-end': endRing(); break;
    case 'callState': {
      inCall = !!msg.inCall;
      if (inCall && blockerId === null) blockerId = powerSaveBlocker.start('prevent-display-sleep');
      if (!inCall && blockerId !== null) { powerSaveBlocker.stop(blockerId); blockerId = null; }
      if (!inCall) updater.onIdle(); // an update that finished downloading during the call is offered now
      break;
    }
    case 'notify': {
      if (!Notification.isSupported() || typeof msg.title !== 'string') break;
      const n = new Notification({ title: msg.title.slice(0, 80), body: String(msg.body || '').slice(0, 200) });
      const peer = String(msg.peer || '');
      n.on('click', () => { showWindow(); if (peer) js(`window.atomOpenChat && window.atomOpenChat(${JSON.stringify(peer)})`); });
      n.show(); break;
    }
    default: break;
  }
});
ipcMain.handle('atom:get-theme', (e) => (fromLocal(e) ? theme.current() : null));
ipcMain.on('atom:retry', (e) => { if (fromLocal(e)) loadClient(); });
ipcMain.on('atom:settings', (e) => { if (fromLocal(e)) openSettings(); });
ipcMain.handle('atom:get-settings', (e) => (fromLocal(e) ? { url: prefs.clientUrl, host: prefs.signalingHost, def: prefs.DEFAULT_URL } : null));
ipcMain.handle('atom:save-settings', (e, url, host) => {
  if (!fromLocal(e)) return 'denied';
  const err = prefs.validate(url); if (err) return err;
  prefs.set(url, host); loadClient(); if (settingsWin) settingsWin.close(); return '';
});
ipcMain.handle('atom:reset-settings', (e) => { if (!fromLocal(e)) return null; prefs.reset(); loadClient(); return { url: prefs.clientUrl, host: '' }; });

function openSettings() {
  if (settingsWin) return settingsWin.focus();
  settingsWin = new BrowserWindow({
    width: 460, height: 360, resizable: false, minimizable: false, maximizable: false, title: 'Server settings', autoHideMenuBar: true,
    backgroundColor: theme.colors().bg,
    parent: win && win.isVisible() ? win : undefined,
    webPreferences: { preload: asset('preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  settingsWin.loadFile(asset('settings.html'));
  settingsWin.on('closed', () => { settingsWin = null; });
}

// ---------- tray, menu, login item ----------
function setLogin(on) { autostart.set(app, on); buildTray(); }

/** Windows: checked on every manual start, until turned on or "Don't ask again". macOS: asked on first run only. */
async function offerAutostart() {
  if (startHidden || autostart.enabled(app)) return;
  if (IS_MAC ? prefs.loginPrompted : !app.isPackaged || prefs.loginDeclined) return;
  if (IS_MAC) prefs.loginPrompted = true;
  const r = await dialog.showMessageBox(win, {
    type: 'question', message: 'Receive calls after your computer restarts?',
    detail: 'AtomConnect is not set to start with your computer, so calls will not ring until you open it. It can start automatically and wait quietly in the ' + (IS_MAC ? 'menu bar' : 'system tray') + '. You can change this from its menu.',
    buttons: ['Yes, start at login', 'Not now'], defaultId: 0, cancelId: 1,
    checkboxLabel: IS_MAC ? undefined : "Don't ask again",
  });
  if (r.response === 0) setLogin(true);
  else if (!IS_MAC && r.checkboxChecked) prefs.loginDeclined = true;
}

function buildTray() {
  const login = autostart.enabled(app);
  const menu = Menu.buildFromTemplate([
    { label: 'Open AtomConnect', click: showWindow },
    { type: 'separator' },
    { label: IS_MAC ? 'Open at login' : 'Start with Windows', type: 'checkbox', checked: login, click: (i) => setLogin(i.checked) },
    { label: 'Server settings…', click: openSettings },
    { label: 'Check for updates…', click: () => updater.check(true) },
    { type: 'separator' },
    { label: 'Quit AtomConnect', click: () => { quitting = true; app.quit(); } },
  ]);
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(asset(IS_MAC ? 'tray.png' : 'tray@2x.png')).resize({ width: IS_MAC ? 18 : 16, height: IS_MAC ? 18 : 16 }));
    tray.setToolTip('AtomConnect');
    tray.on('click', showWindow); tray.on('double-click', showWindow);
  }
  tray.setContextMenu(menu);
}

function buildAppMenu() {
  const t = [
    ...(IS_MAC ? [{ label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, { label: 'Server settings…', click: openSettings }, { label: 'Check for updates…', click: () => updater.check(true) }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { label: 'Quit AtomConnect', accelerator: 'Cmd+Q', click: () => { quitting = true; app.quit(); } }] }] : []),
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ label: 'Reload', accelerator: 'CmdOrCtrl+R', click: loadClient }, { role: 'togglefullscreen' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'close' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(t));
}

// ---------- lifecycle ----------
if (process.defaultApp) { if (process.argv.length >= 2) app.setAsDefaultProtocolClient(SCHEME, process.execPath, [path.resolve(process.argv[1])]); }
else app.setAsDefaultProtocolClient(SCHEME);
app.on('second-instance', (_e, argv) => {
  const g = argv.map(parseGoogle).find(Boolean);
  if (g) return openGoogle(g);
  const room = argv.map(parseRoom).find(Boolean);
  room ? openRoom(room) : showWindow();
});
app.on('open-url', (e, url) => { e.preventDefault(); const g = parseGoogle(url); if (g) { if (!app.isReady()) app.__pendingGoogle = g; else openGoogle(g); return; } const room = parseRoom(url); if (!app.isReady()) { app.__pendingRoom = room; return; } room ? openRoom(room) : showWindow(); });
app.on('activate', showWindow);
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { /* stay in the tray: this is what lets calls ring */ });

app.whenReady().then(async () => {
  nativeTheme.on('updated', paintWindows);
  setupSession(); buildAppMenu(); buildTray(); applyTheme();
  // First start after an app update: drop cached pages so the web client is as new as the app.
  if (prefs.lastVersion !== app.getVersion()) { await session.defaultSession.clearCache().catch(() => {}); prefs.lastVersion = app.getVersion(); }
  createWindow();
  updater.init({ getWindow: () => (win && !win.isDestroyed() ? win : null), isBusy: () => inCall, beforeInstall: () => { quitting = true; } });
  const room = app.__pendingRoom || process.argv.map(parseRoom).find(Boolean);
  if (room) win.webContents.once('did-finish-load', () => openRoom(room));
  const g = app.__pendingGoogle || process.argv.map(parseGoogle).find(Boolean);
  if (g) openGoogle(g);
  if (!room && !g) await offerAutostart(); // not on top of a call or sign-in link being opened
});
