// Exposes a tiny bridge to the page: window.AtomDesktop. The main process checks the sender's origin
// before acting, so only the configured client host (and the app's own local pages) can use it.
const { contextBridge, ipcRenderer } = require('electron');

// The app's own pages (error.html, settings.html) take their colors from the scheme chosen on the web page.
if (location.protocol === 'file:') {
  window.addEventListener('DOMContentLoaded', async () => {
    const t = await ipcRenderer.invoke('atom:get-theme');
    if (!t) return;
    const dark = window.matchMedia('(prefers-color-scheme: dark)');
    const paint = () => { for (const [k, v] of Object.entries(t[dark.matches ? 'dark' : 'light'])) document.documentElement.style.setProperty('--' + k, v); };
    paint(); dark.addEventListener('change', paint);
  });
}

contextBridge.exposeInMainWorld('AtomDesktop', {
  post: (msg) => { try { ipcRenderer.send('atom:post', msg); } catch (_e) {} },
  // local pages only (error.html, settings.html)
  retry: () => ipcRenderer.send('atom:retry'),
  openSettings: () => ipcRenderer.send('atom:settings'),
  getSettings: () => ipcRenderer.invoke('atom:get-settings'),
  saveSettings: (url, host) => ipcRenderer.invoke('atom:save-settings', url, host),
  resetSettings: () => ipcRenderer.invoke('atom:reset-settings'),
  platform: process.platform,
  canUpdate: true, // the page may post {type: 'update'}
});
