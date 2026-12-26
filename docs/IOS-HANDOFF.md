# Building the AtomConnect iOS app: handoff brief

Written for a fresh session that has not seen the earlier work. Read this, then `docs/API.md` (backend contract) and
`android/` (the finished Android app, the reference implementation to mirror). State of the repo when this was written:
client 0.9.27 (web), Worker with accounts, contacts, direct calls (inbox sockets) and the Android WebView app. Direct-call
ringing works only while the callee's app or page is open; ringing a closed app needs push (section 5).

## 1. What AtomConnect is

P2P messenger with chat, voice and adaptive video: WebRTC in a single-file web client (`client/public/index.html`),
Cloudflare Worker + Durable Objects for signaling, D1 for accounts. There is **no native media code**: the Android app is a
thin native shell (a `WebView` that loads the hosted web client) plus native glue. Do the same on iOS.

Two modes (see `docs/API.md`): **room calls** need no account; **direct calls** (call a contact) need both people signed in.
Accounts, contacts and the Call button already exist in the web client, so a shell that loads the client gets them for free.

## 2. Recommended approach

Native Swift app, SwiftUI shell + `WKWebView` loading the configured client URL. Not Capacitor (adds Node tooling for no gain),
not a native WebRTC rewrite (months of work duplicating the client).

- **Phase 1, shell (days):** configurable server URL, camera and mic permissions, deep links, file saving, keep screen on, audio session. Ships to TestFlight and works with rooms and with direct calls while the app is open.
- **Phase 2, ringing when closed (1-2 weeks incl. server work):** PushKit VoIP push + CallKit, APNs sender in the Worker, native bridge for the session token.
- **Phase 3, store readiness:** account deletion, report/block, privacy policy, App Review notes (section 7).

Target iOS 15+ (WebRTC in `WKWebView` works from 14.3; the media-capture permission delegate needs 15).

## 3. Prerequisites

- Apple Developer Program, $99/year (required for TestFlight, App Store, push). Xcode on the Mac (already installed).
- Bundle id suggestion `app.atomconnect.client` (same as Android's application id). VoIP topic is `<bundle id>.voip`.
- A **physical iPhone** for anything involving camera, VoIP push and CallKit (the simulator has no camera and gets no VoIP pushes).
- Project location: `ios/` in this repo (`ios/AtomConnect.xcodeproj`), with an `ios/.gitignore` for `build/`, `xcuserdata/`, `DerivedData/`.

## 4. Phase 1 spec: mirror the Android app

Android reference files: `android/app/src/main/java/app/atomconnect/client/{MainActivity,Prefs,SettingsActivity}.kt`, manifest in `android/app/src/main/AndroidManifest.xml`.

| Behaviour | Android | iOS equivalent |
|---|---|---|
| Server URL setting | `Prefs.kt`: `clientUrl` (default `https://atomconnect-client.atomhealth.workers.dev`), optional `signalingHost`, https only | `UserDefaults` with the same two keys and the same validation. Target URL = `clientUrl` + `?server=<signalingHost>` (when set) + `#<room>` (deep link). Reachable via a Home Screen quick action (`UIApplicationShortcutItem`) and via the error panel; optionally also a `Settings.bundle`. |
| Settings screen | `SettingsActivity` (URL, signaling host, Save, Reset) | SwiftUI form, same fields and "Reset to default" |
| Load / errors | WebView, error panel with Retry and Server settings (main-frame errors and HTTP errors only) | `WKNavigationDelegate` `didFailProvisionalNavigation` / `didFail` and `decidePolicyFor navigationResponse` (HTTP status >= 400), same panel |
| Camera and mic | `onPermissionRequest`, granted only for the configured host | `WKUIDelegate.webView(_:requestMediaCapturePermissionFor:initiatedByFrame:type:decisionHandler:)`: `.grant` if `origin.host` equals the configured host, else `.deny`. Info.plist: `NSCameraUsageDescription`, `NSMicrophoneUsageDescription`. iOS asks the user once per app. |
| Media config | `mediaPlaybackRequiresUserGesture = false` | `config.allowsInlineMediaPlayback = true`, `config.mediaTypesRequiringUserActionForPlayback = []`, `allowsPictureInPictureMediaPlayback = true` |
| User agent | appends `AtomConnectAndroid/<ver>` | `applicationNameForUserAgent = "AtomConnectiOS/<ver>"`. **Web change needed:** `deviceInfo()` in `index.html` detects `/AtomConnectAndroid/`; add `AtomConnectiOS` -> `platform:'ios'`, name `iOS app`. |
| External links | non-configured hosts open in the system browser | `decidePolicyFor navigationAction`: same host stays, everything else `UIApplication.shared.open`, return `.cancel` |
| Deep link | `atomconnect://join/<room>` | `CFBundleURLTypes` scheme `atomconnect`; room must match `^[\w-]{1,64}$`; load `targetUrl(room)`. Universal links (`https://<client>/#room`) are optional and need an `apple-app-site-association` file on the client host plus the Associated Domains entitlement. |
| Saving received files | injects a JS hook that turns `<a download href="blob:...">` clicks into `AtomAndroid.save(name, mime, base64)` | `WKUserScript` at document end containing the same hook (copy `DOWNLOAD_HOOK` from `MainActivity.kt`) but posting to a `WKScriptMessageHandler`; write the bytes to a temp file and present `UIActivityViewController` (Save to Files). Keep the filename sanitising from `Bridge.save`. `<input type=file>` works natively. |
| Screen stays on | `FLAG_KEEP_SCREEN_ON` | `UIApplication.shared.isIdleTimerDisabled = true` while the app is active |
| Back button | sends app to background | n/a |
| Insets | applies system bar and IME insets | SwiftUI safe area; the client already uses `viewport-fit=cover` |
| Background | none yet | Background Modes: `audio` (and `voip` in phase 2). Set `AVAudioSession` category `.playAndRecord`, mode `.voiceChat` when a call starts, so audio continues when the app is backgrounded. |

Session persistence gotcha: `WKWebView` keeps `localStorage` between launches, but iOS can purge web storage of rarely used web content, and the login (`acct` in localStorage) lives there. Make it robust: have the client tell native the account state (bridge below), keep a copy in the **Keychain**, and re-inject it at launch with a `WKUserScript` at document start when `localStorage.acct` is missing. (Alternative: list the client host under `WKAppBoundDomains` in Info.plist and set `limitsNavigationsToAppBoundDomains`, which exempts storage from the purge but also blocks navigation to other hosts.)

**Native bridge** (add to the web client, small): after sign-in, sign-out and token refresh the client calls `window.webkit?.messageHandlers?.atom?.postMessage({type:'account', account: <acct JSON or null>})`. Android can get the same call through a `@JavascriptInterface` later. Phase 2 needs this so native code can answer calls without the page.

Acceptance for phase 1: install on iPhone; sign up in the app; join a room from a second device (web or Android) and get two-way video and audio; chat and file transfer work; rotate the phone; background and foreground mid-call keeps audio; change the server URL in settings and reload; `atomconnect://join/test` opens room `test`; a direct call from the other device while the iOS app is open shows the Accept/Decline screen and connects.

## 5. Phase 2: ring when the app is closed (PushKit + CallKit)

Flow (see `docs/CALLS-PROPOSAL.md` section 3 and the call sequence in `docs/API.md`): the caller's `POST /call` currently answers
`delivered:false` when the callee has no open inbox socket. New behaviour: in that case the Worker sends a **VoIP push** to each of the
callee's iOS devices (and an FCM message for Android devices, designed the same way) and still returns `delivered:true` if any push was accepted.

**Server work (Worker, `server/src/`):**
1. **Done:** migration `0003` (`devices.push_kind`), `PUT /me/devices/push { token, kind }` (accepts `fcm` and `apns-voip`), and the FCM sender in `server/src/push.ts` (`sendFcm`) with its call sites in `POST /call` and `POST /call/answer` (cancel) in `server/src/auth.ts`. Add the APNs sender next to `sendFcm` and call it from the same places (`pushTargets` currently selects only `push_kind='fcm'`; extend it).
2. (see 1)
3. In `POST /call`: if the inbox delivered to 0 sockets, load the callee's devices with a push token and send. Payload: `{ room, from:{id,username,alias}, callId }`. Keep the rate limit.
4. APNs sender: HTTP/2 `POST https://api.push.apple.com/3/device/<token>` (`api.sandbox.push.apple.com` for Xcode-installed debug builds), headers `apns-push-type: voip`, `apns-topic: <bundle>.voip`, `apns-priority: 10`, `apns-expiration: 0`, `authorization: bearer <JWT>`. The JWT is ES256, claims `iss` = Team ID, `iat` = now, header `kid` = Key ID; sign it with WebCrypto in the Worker (reuse it for up to ~50 minutes). Secrets: `wrangler secret put APNS_KEY` (the `.p8` contents), `APNS_KEY_ID`, `APNS_TEAM_ID`; var `APNS_TOPIC`, `APNS_SANDBOX`. **Verify early** that a Worker's `fetch` reaches APNs over HTTP/2 (it should; if not, use a tiny relay).
5. Drop tokens APNs reports as `410 Unregistered`.
6. Keep the inbox-socket path: socket first (app open), push only when there is no socket (avoids double ringing).

**iOS work:**
1. Capabilities: Push Notifications, Background Modes (Voice over IP, Audio).
2. `PKPushRegistry` with `.voIP`; on a new token send it to `PUT /me/devices/push` using the session token held in the Keychain (from the bridge above).
3. On every VoIP push you **must** call `CXProvider.reportNewIncomingCall` immediately (Apple terminates apps that don't, and stops delivering pushes). Show the caller's `alias ?? username`.
4. Answer: `POST /call/answer {action:"accept"}` then load the WebView with the room (`targetUrl(room)`) and start the audio session (CallKit's `provider(_:didActivate:)`). Decline or timeout: `POST /call/answer {action:"decline"}`. If the caller cancels first (`call-cancel` arrives through the inbox socket or a follow-up push) call `reportCall(with:endedAt:reason:)`.
5. Outgoing calls placed from the app can stay purely web (no CallKit needed), optionally reported with `CXStartCallAction` for system integration.
6. Test on a physical device only, with a TestFlight or Xcode build; use the sandbox APNs host for debug builds.

## 6. Web client changes the iOS app needs (small)

- `deviceInfo()`: recognise `AtomConnectiOS` -> `platform:'ios'`.
- Bridge call on account changes (see Phase 1). Optional `window.AtomNative` feature flags.
- Bump `VERSION` in `client/public/index.html` and `version.json`, then deploy the client (`docs/API.md` -> Deploying). The iOS app loads the live client, so these changes reach iOS and Android without an app update.

## 7. App Store readiness (do before submitting)

- **Account deletion is mandatory** (App Store guideline 5.1.1(v)) because the app lets users create accounts. There is no endpoint yet: add `DELETE /me` (requires the password key as proof) that deletes the user row (foreign keys cascade to devices, sessions and contacts) plus an entry in the account dialog.
- **Report and block** (guideline 1.2, user-to-user communication). Direct calls currently ring for any signed-in user. Add: block a user (table `blocks(owner_id, blocked_id)`, checked in `/call`, hidden from lookup), and a "who can call me" option (everyone / contacts only, using the `contacts(contact_id)` index). Add a way to report a user.
- Privacy policy URL (host a static page on the client Worker) and the App Privacy answers: data collected = username, user ID, contacts (user content), device ID/push token; all linked to the user, none used for tracking, no third-party analytics.
- Usage strings for camera and microphone, App Review notes with a demo account (create one for the reviewers) and an explanation of the two call modes.
- Do not add third-party sign-in (Sign in with Apple is only required when other social logins exist).
- Release: set version and build, archive in Xcode, upload to App Store Connect, test via TestFlight (free, up to 10,000 testers, first external build needs a short Beta App Review).

## 8. Costs

Apple Developer Program $99/year is the only mandatory cost. Everything else runs on the Cloudflare free tier (see `docs/API.md` for limits). APNs is free. Watch Cloudflare TURN egress (`scripts/cf-usage.sh`): mobile users relay more often.

## 9. Things already learned (avoid repeating)

- `wrangler`: use `../server/node_modules/.bin/wrangler` from `client/` (plain `npx wrangler` there hit a corrupted npx cache). macOS `sed -i` needs `-i ''`.
- Workers Free CPU is about 10 ms per request: no server-side password hashing; the client derives the key (`docs/API.md`).
- `client/public/version.json` was once accidentally emptied; keep it valid JSON, it drives the "new version" banner.
- Android needed: permission granted per host only, `FLAG_KEEP_SCREEN_ON`, a blob-download hook, edge-to-edge insets. Expect the same classes of issue on iOS.
- Test locally with `cd server && npx wrangler dev --port 8799` and any static server on `client/public` using `index.html?server=localhost:8799` (the client treats a `localhost` server as http/ws).
- Local D1: `npx wrangler d1 migrations apply atomconnect --local`; clear rate-limit counters with `npx wrangler d1 execute atomconnect --local --command "DELETE FROM attempts"`.

## 10. Suggested order of work

1. `ios/` project, `WKWebView` shell, server URL setting, permissions, error panel, deep link. Run on device.
2. Download hook, audio session, idle timer, PiP check, Keychain mirror and bridge (with the small web change). TestFlight build.
3. Server: migration 0003, push endpoint, APNs sender. Then PushKit + CallKit in the app.
4. Account deletion, block/report, privacy policy, App Review submission.
