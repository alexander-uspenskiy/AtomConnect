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

## 2. Contact book (implemented, D1)

Table `contacts(owner_id, contact_id, alias, created_at, updated_at)`, primary key `(owner_id, contact_id)`, foreign keys to `users` with `ON DELETE CASCADE`, index on `contact_id` for reverse lookups. API: `GET /contacts`, `POST /contacts {q, alias}` (q = username or ID, must exist), `PUT /contacts/:id {alias}`, `DELETE /contacts/:id`. All need a session.

Why this is the best fit for the free tier:
- **One source of truth on the server**, so web and Android show the same list, and "add only if the user exists" is a single indexed lookup. An encrypted blob (the earlier idea) can't validate that a contact exists and costs more client code.
- **Tiny rows (~100 bytes):** 500 contacts x 10,000 users is about 500 MB of D1's 5 GB free storage. The per-user cap is 500.
- **Few queries:** one indexed `SELECT ... JOIN` per list, and one row per add, edit or delete. D1 Free allows about 5M row reads and 100k row writes a day, which covers thousands of daily users. The client caches the list in localStorage, so the dialog opens instantly and refreshes in the background.
- **Cheap writes:** rate-limited to 60 per minute per user. Deleting an account cascades to its contacts and devices.
- **Contact = account ID, not username**, so the contact survives anything that changes display data. Usernames are immutable in v1.
- **Privacy tradeoff:** the server can see who knows whom. Encrypting the list would hide that but lose the existence check, so I'd only add it if that matters.

Later: a "who may call me" setting (anyone / contacts only) uses the `contact_id` index. Presence is not stored in D1; keep it in memory in a Durable Object so writes don't burn the free write budget.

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
