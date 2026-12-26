# AtomConnect desktop (Windows and macOS)

Electron shell around the hosted web client, same idea as the Android and iOS apps: no media code here, calls are the web client's WebRTC. The shell adds what a browser tab can't:

- **Rings when the window is closed.** Closing hides the window; the app stays in the tray (Windows) or menu bar (macOS) with the inbox socket open. An incoming call pops the window above everything for a few seconds (taskbar flash / dock bounce) and shows a notification (macOS: Accept and Decline buttons). The ringtone is the page's own.
- **Start at login** (asked on first run, toggle in the tray menu), so the app is there to ring.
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

## Signing (needed before sharing widely)

- macOS: Apple Developer ID Application certificate, then set `CSC_LINK`, `CSC_KEY_PASSWORD`, and notarization (`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`); add `"notarize": true` under `build.mac`.
- Windows: code-signing certificate (or Azure Trusted Signing) via `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD`; unsigned installers trigger SmartScreen.

## How it talks to the page

`src/preload.js` exposes `window.AtomDesktop.post(msg)`. The web client (0.12.6+) posts `badge`, `notify`, `incoming`, `incoming-end`, `callState` and `account`; `main.js` ignores messages from any origin other than the configured client host. The user agent carries `AtomConnectDesktop/<ver> (windows|macos)`, which the client uses to register the device as "Windows app" / "Mac app".

## Not done yet

Auto-update (electron-updater), a download page entry, and ringing a fully quit app (see `docs/DESKTOP-PLAN.md` phase 4).
