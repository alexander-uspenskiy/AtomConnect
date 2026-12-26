# Android push (Firebase Cloud Messaging): setup

The code is in place (server sender, Android receiver, incoming-call screen). Push stays **off until you do the three steps below**; until then calls ring only while the callee's app or page is open, and the 0.3.0 build works normally without it.

## What you do (about 10 minutes, free)

1. **Create the Firebase project.** https://console.firebase.google.com > Add project (name e.g. `atomconnect`; Google Analytics can stay off).
2. **Register the Android app.** Project overview > Add app > Android. Package name `app.atomconnect.client` (must match exactly). Skip the SDK steps. Download `google-services.json` and put it at `android/app/google-services.json` (it is gitignored; it holds no secrets but is project-specific, so keep it with your keystore backup).
3. **Create the server key.** Project settings > Service accounts > Generate new private key (downloads a JSON file). Store it as a Worker secret, then deploy:
   ```bash
   cd server
   npx wrangler secret put FCM_SERVICE_ACCOUNT < /path/to/downloaded-key.json
   npx wrangler d1 migrations apply atomconnect --remote     # adds devices.push_kind (migration 0003)
   npx wrangler deploy
   ```
   Do not commit the key file, and delete the download afterwards.
4. **Rebuild the app** (`cd android && ./gradlew assembleRelease bundleRelease`) and install it. The build picks up `google-services.json` automatically.

Then, on the phone: install, sign in (the app asks for notification permission and registers its FCM token), close the app, and call that account from another device.

## How it works

- After sign-in the web client hands the session to the app (`AtomAndroid.setAccount`). The app gets its FCM token and registers it with `PUT /me/devices/push {token, kind:"fcm"}`. Signing out clears the token, and a phone token belongs to one account at a time.
- `POST /call` still rings open apps over their inbox sockets. It also sends a high-priority FCM **data** message (`type:"call"`, TTL 45 s) to every registered Android device of the callee. When the caller cancels, `call-cancel` is pushed too.
- The app's `PushService` ignores the message if the app is on screen (the socket already rang), otherwise it posts a ringing notification (ringtone, vibration, Accept and Decline, full-screen intent) and opens `IncomingCallActivity` over the lock screen.
- Accept reports `accept`, opens the app, and `atomJoin(room)` joins the call. Decline reports `decline` (works with the web page closed, using the stored session token). Unanswered notifications time out after 45 s.
- Dead tokens (FCM `UNREGISTERED`) are cleared automatically.

## Limits and notes

- Free: FCM has no cost or quota that matters here. The Worker adds one OAuth fetch per hour (cached) plus one fetch per device per call, well inside the free plan's per-request subrequest limit.
- A force-stopped app (Settings > Force stop) receives no pushes until the user opens it once. Some phone makers (Xiaomi, Huawei, Oppo...) also restrict background apps; users may need to allow "autostart"/unrestricted battery.
- Android 14+ full-screen intents: apps from the Play Store whose main function is calling get the permission by default. A sideloaded app may only show the heads-up notification (still with ringtone and Accept/Decline) until the user allows it under Settings > Apps > AtomConnect > Full screen notifications.
- Notification permission (Android 13+) is requested after sign-in; without it a closed app cannot ring.
- The FCM token and the session token are kept in app-private storage. Calls from people not in the callee's contacts still ring (with "not in your contacts"); a block list is planned (`docs/IOS-HANDOFF.md` section 7).
- iOS uses the same `PUT /me/devices/push` with `kind:"apns-voip"`; the APNs sender is still to be written.
