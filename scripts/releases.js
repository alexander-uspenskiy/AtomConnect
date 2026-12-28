#!/usr/bin/env node
// Writes client/public/releases.json (what is published for each app) and the version/checksum on the download page.
// The web page, which every app loads, compares it with the installed app and offers the update. Sources of truth:
//   android: the APK that will be deployed (client/public/download/AtomConnect.apk)
//   desktop: the latest GitHub release (desktop-vX.Y.Z)
//   ios:     MARKETING_VERSION in ios/project.yml (there is no store yet, so iPhones are only told to reinstall)
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const fail = (m) => { console.error('releases.js: ' + m); process.exit(1); };

function aapt2() {
  const local = (() => { try { return /^sdk\.dir=(.*)$/m.exec(read('android/local.properties'))[1].trim(); } catch (_e) { return ''; } })();
  const sdk = process.env.ANDROID_HOME || local;
  if (!sdk) fail('Android SDK not found: set ANDROID_HOME or sdk.dir in android/local.properties');
  const tools = path.join(sdk, 'build-tools');
  return path.join(tools, fs.readdirSync(tools).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop(), 'aapt2');
}

const apkPath = path.join(root, 'client/public/download/AtomConnect.apk');
if (!fs.existsSync(apkPath)) fail('client/public/download/AtomConnect.apk is missing; deploying now would remove the download');
const apk = fs.readFileSync(apkPath);
const badge = execFileSync(aapt2(), ['dump', 'badging', apkPath], { encoding: 'utf8' });
const m = /versionCode='(\d+)' versionName='([\d.]+)'/.exec(badge) || fail('cannot read the APK version');
const android = { version: m[2], code: Number(m[1]), apk: '/download/AtomConnect.apk', sha256: crypto.createHash('sha256').update(apk).digest('hex') };

const tag = execFileSync('gh', ['release', 'view', '--json', 'tagName', '--jq', '.tagName'], { cwd: root, encoding: 'utf8' }).trim();
const desktop = { version: (/^desktop-v([\d.]+)$/.exec(tag) || fail('latest GitHub release is not a desktop release: ' + tag))[1] };

const ios = { version: (/MARKETING_VERSION:\s*"?([\d.]+)/.exec(read('ios/project.yml')) || fail('no MARKETING_VERSION'))[1] };

fs.writeFileSync(path.join(root, 'client/public/releases.json'), JSON.stringify({ android, desktop, ios }, null, 2) + '\n');

const page = 'client/public/download/index.html';
const size = (apk.length / 1048576).toFixed(1) + 'M';
fs.writeFileSync(path.join(root, page), read(page)
  .replace(/Version [\d.]+ &middot; [\d.]+M/, `Version ${android.version} &middot; ${size}`)
  .replace(/download="AtomConnect-[\d.]+\.apk"/, `download="AtomConnect-${android.version}.apk"`)
  .replace(/SHA-256 [0-9a-f]{64}/, 'SHA-256 ' + android.sha256));

console.log(`releases.json: android ${android.version} (${android.code}), desktop ${desktop.version}, ios ${ios.version}`);
