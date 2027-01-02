# AtomConnect desktop (Windows and macOS)

Electron shell around the hosted web client, same idea as the Android and iOS apps: no media code here, calls are the web client's WebRTC. The shell adds what a browser tab can't:

- **Rings when the window is closed.** Closing hides the window; the app stays in the tray (Windows) or menu bar (macOS) with the inbox socket open. An incoming call pops the window above everything for a few seconds (taskbar flash / dock bounce) and shows a notification (macOS: Accept and Decline buttons). The ringtone is the page's own.
- **Start at login** (toggle in the tray menu), so the app is there to ring. Windows checks on every manual start and offers to turn it on if it is off, including when Task Manager disabled it, until you tick "Don't ask again". macOS asks on first run only. A Windows service was not used: it runs outside the user's desktop session, so it cannot show a call.
- Camera, mic and screen share granted only to the configured client host. Screen share on macOS needs Screen Recording permission (the app explains this).
- `atomconnect://join/<room>` deep link, single instance, unread badge, keeps the display awake during a call, server settings (same two fields as the mobile apps).

If the app is fully quit or the computer sleeps it does not ring; the user's phone still does (the server pushes calls to Android phones even while a desktop app is open, iOS needs the PushKit work in `docs/IOS-HANDOFF.md`). When one device answers or declines, the user's other open apps stop ringing (`call-handled`).

## Run and build

```bash
cd desktop
npm install
npm start                  # run (add -- --hidden to start in the tray)
npm run dist:mac           # dmg + zip in dist/ (unsigned unless a Developer ID is in the keychain)
npm run dist:win           # NSIS installer in dist/ (build on Windows, or in CI)
```

CI builds both on every push to `desktop/`: `.github/workflows/desktop.yml`.

## Auto-update

The app checks 20 seconds after it starts, then every 6 hours, and on demand (tray menu "Check for updates", or the page's Update button). A check is one GET of `latest.yml` (`latest-mac.yml`) from the newest GitHub release (`releases/latest/download/`), so it costs no Cloudflare requests and no GitHub API quota. Windows: a newer version downloads in the background (differential, via `.blockmap`), then offers "Restart now" (deferred while a call is running) or installs when the app quits. The page's **Update** button downloads, installs and restarts with no further questions (after a running call ends). macOS does the same through `src/mac-install.js`: it checks the .dmg against the sha512 in `latest-mac.yml` and swaps the app bundle, since Electron's own Mac updater requires an Apple Developer ID. The builds are ad-hoc signed, so macOS may ask for camera and microphone access again after an update. A version you answered "Later" to is not offered again until the app restarts or you ask. Builds from before 0.1.1 have no updater and must be reinstalled once; the page's banner tells them.

Ship an update: bump `version` in `desktop/package.json`, push a tag `desktop-vX.Y.Z`; CI builds, signs (if configured) and publishes the release with the update metadata. Then run `scripts/deploy-client.sh` so `releases.json` lists the new version.

## Signing

**Windows: free, via SignPath Foundation (for open-source projects).** CI is already wired (`sign-win` job in `.github/workflows/desktop.yml`, `.signpath/artifact-configuration.xml`); it stays off until the project is approved:

1. The repo needs an OSI-approved license file (`LICENSE`), a public repository, and the "Code signing policy" section below in this README.
2. Apply at https://signpath.org/apply (project name AtomConnect, repo URL, you as maintainer and approver). Approval takes a few days.
3. After approval, in SignPath create the project with slug `atomconnect`, the artifact configuration from `.signpath/artifact-configuration.xml`, and two signing policies: `test-signing` and `release-signing` (the release one with a manual approval by you).
4. In the GitHub repo settings add the **variables** `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`, and the **secret** `SIGNPATH_API_TOKEN` (a SignPath CI user token). Install the SignPath GitHub app/trusted build system as SignPath instructs.
5. Push a `desktop-v*` tag. CI builds, SignPath signs `AtomConnect-Setup.exe` (publisher shows as "SignPath Foundation"), `scripts/fix-update-metadata.js` recomputes the hash in `latest.yml` so auto-update still verifies, and the signed installer is published. Signed updates are full downloads (the blockmap for differential updates is dropped).

A freshly signed app still builds SmartScreen reputation over time; the warning shrinks as more people install it.

**macOS:** Apple Developer ID Application certificate, then `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`, and `"notarize": true` under `build.mac`. Needed before Mac auto-update can work.

## Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- Releases are built from this public repository by GitHub Actions and submitted to SignPath from that workflow; nothing is signed from a developer machine.
- Roles: Author and Reviewer = repository maintainers; Approver of release signing = the project owner.
- Privacy: the desktop app connects only to the configured AtomConnect server (and, once per start, to GitHub to look for a newer version). It sends no telemetry.

## How it talks to the page

`src/preload.js` exposes `window.AtomDesktop.post(msg)`. The web client (0.12.6+) posts `badge`, `notify`, `incoming`, `incoming-end`, `callState` and `account`; `main.js` ignores messages from any origin other than the configured client host. The user agent carries `AtomConnectDesktop/<ver> (windows|macos)`, which the client uses to register the device as "Windows app" / "Mac app".

## Not done yet

Notarization for macOS, and ringing a fully quit app (see `docs/DESKTOP-PLAN.md` phase 4).
