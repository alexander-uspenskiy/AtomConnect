# Plan: Windows and macOS apps with calls between devices

## Where things stand

- Calls already work. The web client (`client/public/index.html`, 0.12.5) does room calls and direct calls (`POST /call`, inbox socket, accept/decline/cancel, 45 s timeout, TURN via `/ice`). Android and iOS are thin native shells around it.
- Gaps for desktop: no Windows or macOS app, and **no ring when the app is closed** on iOS (no PushKit/CallKit/APNs yet; `apns-voip` is accepted by `PUT /me/devices/push` but nothing sends it).
- Calls between any pair of devices already use the same signaling, so the real work is: packaging, ringing, and OS integration on desktop. There is no need for new media code or server protocol.

## Decision: shell vs native

Same strategy as Android and iOS: a native shell hosting the web client. A native WebRTC rewrite would duplicate 2400 lines of tested client for no gain.

| Option | Windows | macOS | Verdict |
|---|---|---|---|
| **Electron** | Chromium | Chromium | **Recommended for v1.** Identical WebRTC engine on both OSes (no WKWebView quirks), tray, notifications, auto-update, one codebase, ~100 MB installer |
| Tauri 2 | WebView2 | WKWebView | Small installer, but macOS WKWebView WebRTC and media-permission behaviour is the riskiest part; revisit if size matters |
| WebView2 (.NET) + SwiftUI WKWebView | native | native | Best OS integration, two codebases to maintain |
| iOS app on Apple Silicon Macs ("Designed for iPad") | no | free, zero work | Good stopgap for macOS today, no Windows, limited desktop UX |

Recommendation: Electron for both, with the iOS-on-Mac checkbox as an immediate macOS stopgap.

**Decided: Electron for both Windows and macOS.** Open questions 2 (installer size) is settled by this choice.

## Status (2026-12-26)

Phases 0-2 are built in `desktop/` (see `desktop/README.md`): Electron shell, tray/menu-bar residency, start at login, ring-window and notification on incoming calls, deep link, settings, CI workflow. Client 0.12.6 and the server accept `windows`/`macos` devices; `call-handled` stops ringing on the user's other open apps. Phones already ring when a desktop app is open because `POST /call` pushes FCM regardless of sockets (option D); iOS still needs PushKit. Not done: signing/notarization (needs certificates), auto-update, download page, testing on real Windows. Chosen approach is option A plus D from the closed-app comparison.

## Phases

### Phase 0: web client prep (about 1 day, no new server work)
- `deviceInfo()`: recognise `AtomConnectDesktop/<ver>` and report `platform: 'windows' | 'macos'`. Server currently allows only `web|android|ios`: widen the allowed list in `server/src/auth.ts` and `docs/API.md`.
- Add a desktop native bridge (`window.AtomDesktop`) mirroring the existing `AtomAndroid`/`webkit.messageHandlers.atom` hooks: `setAccount`, `badge`, `notify`, `callState`, `file`. The client already routes through these (index.html around lines 1258, 1501, 1821), so add a third branch.
- Hide the "phones can't share a screen" restriction for desktop (already shown when not touch). Verify screen share works in the shell (Electron needs `desktopCapturer` source picker; macOS needs Screen Recording permission).

### Phase 1: desktop shell MVP (about 1 week)
New folder `desktop/` (Electron + electron-builder).
- Load the configured client URL (same `clientUrl`/`signalingHost` prefs and validation as `Prefs.kt` / `Prefs.swift`); error panel with Retry and Server settings.
- Permissions: grant camera, mic and screen only to the configured host (`session.setPermissionRequestHandler`); macOS `NSCameraUsageDescription`/`NSMicrophoneUsageDescription` and entitlements; Windows needs nothing special.
- External links open in the system browser; `atomconnect://join/<room>` deep link (registered protocol, single-instance lock).
- File save: map the blob download hook to a native Save dialog.
- Persist login in the Electron session (cookies and localStorage survive). Mirror the account to the OS secure store (`safeStorage`) for phase 2.
- Run in tray/menu bar and **keep running when the window is closed** (this is what makes ringing work, see phase 2).
- Acceptance: sign in, call a contact on Android/iOS/web and receive a call from each; two-way audio/video; camera/mic device switching; screen share; chat and attachments; call survives window minimise; deep link joins a room.

### Phase 2: ringing on desktop (about 1 week)
- Open app or tray-resident app: the inbox socket already delivers `call`. Add a native incoming-call experience from the shell: always-on-top ring window or toast with Accept/Decline and a ringtone, shown even when the main window is hidden; dismiss on `call-cancel` or after 45 s and post a missed-call notification.
- Windows: toast notification with Accept/Decline buttons (AppUserModelID set, installer creates Start Menu shortcut); set "Run at login" option.
- macOS: `UNUserNotificationCenter` actionable notification; consider Time Sensitive interruption level; login item via `app.setLoginItemSettings`.
- Busy handling: auto-decline with `reason:"busy"` when already in a call (client already does this).
- Not covered: ringing when the app is fully quit or the machine sleeps. Desktop has no equivalent of VoIP push. Options if needed later: Windows WNS toast push (needs an MSIX-packaged app), macOS regular APNs alert push (not VoIP; delivered as a banner, user clicks to answer). Treat as phase 4.

### Phase 3: distribution and trust (about 1 week, mostly waiting on accounts)
- macOS: Apple Developer ID (the existing $99 account), hardened runtime, notarization, DMG. Mac App Store is optional and needs sandbox work.
- Windows: code-signing certificate (Azure Trusted Signing or EV/OV cert), otherwise SmartScreen warns. NSIS or MSI installer; MSIX only if WNS is wanted.
- Auto-update: electron-updater against GitHub Releases or an R2 bucket; keep the existing `/version.json` reload prompt for client-only changes (the shell loads the hosted client, so most releases need no new installer).
- Add a Windows/macOS section to `client/public/download/index.html` (the Android page exists).
- CI: GitHub Actions matrix (windows-latest, macos-latest) building signed artifacts.

### Phase 4 (optional): polish
- Windows/macOS push for closed-app ringing (above); iOS PushKit + CallKit per `docs/IOS-HANDOFF.md` section 5 (needed so Apple phones ring when closed, independent of desktop).
- Native call UI integration: macOS Now Playing/Do Not Disturb awareness, Windows taskbar badge for unread messages, global mute hotkey.
- Echo cancellation and noise suppression defaults, per-device audio output selection (`setSinkId`).

## Server changes (small)
1. Allow platforms `windows` and `macos` in device registration validation and the admin dashboard labels.
2. Nothing else for phases 0-2: inbox sockets and `/call` work unchanged.
3. Phase 4 only: WNS/APNs-alert senders in `server/src/push.ts`.

## Risks
- **macOS WKWebView WebRTC** (if Tauri/native is chosen): media-permission and audio-session quirks. Electron avoids it.
- **Closed-app ringing** is the main product gap on desktop; set expectations: the app must be running (tray) to ring.
- **Code signing** lead time (certificate validation, notarization) can exceed the coding time. Start the accounts early.
- **TURN egress** grows with more users and screen share; keep watching `scripts/cf-usage.sh`.
- Screen share on macOS requires the user to grant Screen Recording and relaunch.

## Test matrix
Calls both directions between: Windows, macOS, iOS, Android, web (Chrome/Safari). Cases: same LAN, different networks (forces TURN), decline, busy, cancel, no answer (45 s), network switch mid-call (`restart-request`), screen share from desktop to phone, app in tray vs window closed.

## Suggested order and effort
Phase 0 (1 d) then 1 (1 wk) then 2 (1 wk) then 3 (1 wk, parallel with testing). About 3 weeks to a signed beta on both OSes.

## Questions to confirm
1. Is "Apple" macOS only, or also the iOS ringing gap (PushKit/CallKit)? It is independent work and listed in phase 4.
2. Is Electron's installer size acceptable, or should it be Tauri/native?
3. Do you have a Windows signing certificate, or should the plan include Azure Trusted Signing setup?
