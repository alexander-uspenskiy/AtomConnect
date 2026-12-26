// After SignPath signs the installer its bytes change, so the hash and size in latest.yml (which electron-updater
// verifies) must be recomputed, and the differential-update blockmap no longer matches: drop it (the updater then
// downloads the full installer). Usage: node fix-update-metadata.js <dir with signed AtomConnect-Setup.exe and latest.yml>
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const dir = process.argv[2];
const exe = path.join(dir, 'AtomConnect-Setup.exe'), yml = path.join(dir, 'latest.yml');
const buf = fs.readFileSync(exe);
const sha = crypto.createHash('sha512').update(buf).digest('base64');
let t = fs.readFileSync(yml, 'utf8');
t = t.replace(/sha512: .*/g, 'sha512: ' + sha).replace(/size: \d+/g, 'size: ' + buf.length).replace(/^\s*blockMapSize: .*\n/gm, '');
fs.writeFileSync(yml, t);
try { fs.unlinkSync(exe + '.blockmap'); } catch (_e) {}
console.log('latest.yml updated:', buf.length, 'bytes');
