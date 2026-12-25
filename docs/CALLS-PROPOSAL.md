# Calling a contact on their device (proposal)

Goal: pick a contact in the web contact book, press Call, and the contact's phone rings like WhatsApp/Telegram, even if the app is closed.

## 1. Accounts and user ID (implemented)

Two ways to talk, with different access rules:

| Mode | Login needed? | How |
|---|---|---|
| **Room call** (share a room id or link) | **No.** Anyone can join, as today | `/ws?room=...`, unchanged |
| **Direct call** (call a contact from the app or web contact book) | **Yes, both sides signed in** | signed-in session required by every `/call` endpoint; the callee must have an account to be reachable |

Account design (D1, see `server/migrations/0001_accounts.sql`, `server/src/auth.ts`):
- Username (chosen, unique, case-insensitive, immutable in v1) + password. A random 10-character **user ID** (`ABCDE-FGHJK`) is the stable public identity; contacts store the ID, not the username.
- The password never reaches the server: the client derives a 256-bit key with PBKDF2 (600k iterations, salt = username) and the server stores only `SHA-256(key + salt)`. Reason: the Workers Free plan's ~10 ms CPU limit is too small for a server-side password hash.
- Each device gets its own session (random bearer token, stored hashed, 30 days, sliding). Devices are listed in the account dialog and can be removed. The `devices` table will hold the FCM/APNs push token.
- Recovery code (shown once at signup) resets a forgotten password; it is rotated on use. Rate limits on signup, login, recovery and lookups; optional Turnstile on signup.
- Public lookup by username or ID is available to signed-in users only (`GET /users/lookup`).

## 2. Where to keep the contact book

Contact = `{ userId, alias, addedAt }`, plus optional notes.

- **Local-first (phase 1):** IndexedDB in the client. Same code in browser and in the Android WebView. Nothing on the server.
- **Sync (phase 2, recommended):** the client encrypts the whole list with a key derived from the backup phrase and stores the encrypted blob in a per-user Durable Object (`PUT/GET /contacts`, signed). The server can't read who you know. Web and Android share one book.
- Avoid a plaintext server-side contact table: the social graph is the most sensitive data you'd hold.
- Importing the phone's own contacts needs a native permission and phone-number matching; defer it.

## 3. Call flow

New Durable Object `User` (one per `userId`): public key, device list `[{platform, pushToken}]`, encrypted contacts blob, live inbox sockets.

1. Caller (signed in) taps a contact. Client generates a room id and sends `POST /call {to: userId, room}` with the session token. Callers without an account cannot start direct calls, and a callee must have an account to be reachable.
2. Worker checks the session and delivers the invite:
   - callee has the app open: over the callee's inbox WebSocket (instant, no push);
   - otherwise: a high-priority FCM data message to each Android device (free, needs a Firebase project and a service account in a Worker secret; the Worker signs the FCM v1 request with WebCrypto).
3. Caller joins the room and shows "Calling..." with a 45 s timeout.
4. Android `FirebaseMessagingService` receives the message and posts a full-screen-intent notification (ringing, Accept/Decline). On Android 14+ this needs the `USE_FULL_SCREEN_INTENT` permission; a self-managed Telecom `ConnectionService` is the more robust way to get system call treatment.
5. Accept opens `MainActivity` with `atomconnect://join/<room>` (already supported by the APK), which joins the existing room flow. Decline sends `POST /call/answer {room, decline}` and the caller sees "Declined".
6. No answer: the invite expires and the callee gets a "missed call" notification.

Existing room, WebRTC and TURN code is reused unchanged; only the "who gets told about the room" layer is new.

## 4. iOS later

Same Worker endpoints. The device entry uses an APNs VoIP token and the app uses PushKit + CallKit (native Swift plugin, $99/year Apple account, physical iPhone to test).

## 5. Android work needed

- Firebase project, `google-services.json`, FCM dependency, token registration to `POST /devices`.
- Foreground service of type `microphone`/`camera` so the call keeps working when the app is backgrounded on Android 14+.
- Incoming-call notification channel (importance high, category call).
- Picture-in-picture on leaving the app mid-call.

## 6. Suggested order

1. ~~Identity~~ done: accounts, user ID, devices. Next: contact book (local, then encrypted sync) and QR/link contact add.
2. `User` Durable Object + inbox WebSocket: calls between two open web/Android apps.
3. FCM: ringing when the app is closed.
4. Encrypted contact sync and backup phrase.
5. iOS (PushKit/CallKit).
