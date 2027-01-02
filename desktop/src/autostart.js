// Start at login: without it AtomConnect is not running after a reboot, so calls cannot ring.
const ARGS = ['--hidden'];

/** Will the app really start at the next login? */
function enabled(app, platform = process.platform) {
  if (platform !== 'win32') return app.getLoginItemSettings().openAtLogin;
  // Windows: openAtLogin only matches when the same args are passed back, and stays true for an entry
  // switched off in Task Manager > Startup apps. executableWillLaunchAtLogin reflects what Windows will do.
  return app.getLoginItemSettings({ args: ARGS }).executableWillLaunchAtLogin;
}

/** Writes (or removes) the login item; on Windows this also re-enables one switched off in Task Manager. */
function set(app, on) { app.setLoginItemSettings({ openAtLogin: on, args: on ? ARGS : [] }); }

module.exports = { enabled, set };
