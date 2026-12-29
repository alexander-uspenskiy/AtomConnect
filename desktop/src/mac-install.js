// In-place update of the Mac app. Squirrel.Mac (electron-updater) only accepts builds signed with an Apple Developer ID,
// so we do it ourselves: download the release's .dmg, check it against the sha512 in latest-mac.yml, copy the new app
// next to the old one, then swap them once this process has exited. No Electron imports, so it can be run under node.
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const run = (cmd, args) => new Promise((ok, no) => execFile(cmd, args, (e, out, err) => (e ? no(new Error(`${path.basename(cmd)}: ${String(err || e.message).trim()}`)) : ok(out.trim()))));
const plist = (app, key) => run('/usr/bin/plutil', ['-extract', key, 'raw', path.join(app, 'Contents/Info.plist')]);

/** Why this copy can't replace itself, or null when it can. */
function blocker(bundle) {
  if (!bundle.endsWith('.app')) return 'not running from an app bundle';
  if (bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) return 'move AtomConnect to the Applications folder first';
  try { fs.accessSync(path.dirname(bundle), fs.constants.W_OK); fs.accessSync(bundle, fs.constants.W_OK); } catch (_e) { return 'no permission to replace the app'; }
  return null;
}

async function download(url, file, sha512, fetchImpl, onProgress) {
  const r = await fetchImpl(url);
  if (!r.ok) throw new Error('download failed: HTTP ' + r.status);
  const total = Number(r.headers.get('content-length')) || 0, hash = crypto.createHash('sha512'), fd = fs.openSync(file, 'w');
  let got = 0, last = -1;
  try {
    for await (const chunk of r.body) {
      fs.writeSync(fd, chunk); hash.update(chunk); got += chunk.length;
      const pct = total ? Math.floor((got / total) * 100) : 0;
      if (pct !== last) { last = pct; onProgress(pct); }
    }
  } finally { fs.closeSync(fd); }
  if (hash.digest('base64') !== sha512) throw new Error('the downloaded file is damaged (checksum mismatch)');
}

/** Downloads and verifies the new app and leaves it next to `bundle`. Returns its path. */
async function stage({ bundle, info, feed, arch, appId, fetchImpl, onProgress = () => {} }) {
  const why = blocker(bundle);
  if (why) throw new Error(why);
  const file = (info.files || []).find((f) => f.url.endsWith(`-${arch}.dmg`));
  if (!file) throw new Error('this release has no installer for ' + arch);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atom-update-')), dmg = path.join(tmp, 'update.dmg'), mnt = path.join(tmp, 'mnt');
  const staged = bundle + '.update';
  try {
    await download(`${feed}/${file.url}`, dmg, file.sha512, fetchImpl, onProgress);
    fs.mkdirSync(mnt);
    await run('/usr/bin/hdiutil', ['attach', dmg, '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mnt]);
    try {
      const name = fs.readdirSync(mnt).find((n) => n.endsWith('.app'));
      if (!name) throw new Error('the installer has no app in it');
      fs.rmSync(staged, { recursive: true, force: true });
      await run('/usr/bin/ditto', [path.join(mnt, name), staged]);
    } finally { await run('/usr/bin/hdiutil', ['detach', mnt, '-force']).catch(() => {}); }
    if ((await plist(staged, 'CFBundleIdentifier')) !== appId || (await plist(staged, 'CFBundleShortVersionString')) !== info.version) throw new Error('the installer holds a different app or version');
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged]);
    return staged;
  } catch (e) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw e;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** Starts a detached helper that waits for `pid` to exit, swaps the apps (restoring the old one on failure) and reopens. */
function swapAfterExit({ bundle, staged, pid, reopen = true }) {
  const script = `while kill -0 "$1" 2>/dev/null; do sleep 0.3; done
rm -rf "$2.old"
if mv "$2" "$2.old"; then
  if mv "$3" "$2"; then rm -rf "$2.old"; else mv "$2.old" "$2"; fi
fi
[ "$4" = 1 ] && /usr/bin/open "$2"`;
  spawn('/bin/sh', ['-c', script, 'atom-update', String(pid), bundle, staged, reopen ? '1' : '0'], { detached: true, stdio: 'ignore' }).unref();
}

module.exports = { blocker, stage, swapAfterExit };
