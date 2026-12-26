// Exposes a tiny bridge to the page: window.AtomDesktop. The main process checks the sender's origin
// before acting, so only the configured client host (and the app's own local pages) can use it.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('AtomDesktop', {
  post: (msg) => { try { ipcRenderer.send('atom:post', msg); } catch (_e) {} },
  // local pages only (error.html, settings.html)
  retry: () => ipcRenderer.send('atom:retry'),
  openSettings: () => ipcRenderer.send('atom:settings'),
  getSettings: () => ipcRenderer.invoke('atom:get-settings'),
  saveSettings: (url, host) => ipcRenderer.invoke('atom:save-settings', url, host),
  resetSettings: () => ipcRenderer.invoke('atom:reset-settings'),
  platform: process.platform,
});
