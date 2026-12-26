// Without a Developer ID, electron-builder leaves the arm64 app with a broken signature
// and macOS reports a downloaded copy as "damaged". Ad-hoc signing makes it a normal
// "unidentified developer" app (right-click, Open). Skipped when a real identity signed it.
const { execFileSync } = require('child_process')
const path = require('path')

exports.default = async function (context) {
  if (context.electronPlatformName !== 'darwin') return
  if (process.env.CSC_LINK || process.env.CSC_NAME) return
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  execFileSync('codesign', ['--force', '--deep', '-s', '-', app], { stdio: 'inherit' })
}
