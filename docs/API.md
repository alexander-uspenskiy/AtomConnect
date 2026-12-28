# AtomConnect backend reference

Everything the clients (web, Android, iOS) talk to. All endpoints are on the signaling Worker
(`https://atomconnect-signaling.atomhealth.workers.dev`, code in `server/src/`). JSON in and out, CORS open (`*`).
Errors are `{ "error": "message" }` with a normal HTTP status. Authenticated calls send `Authorization: Bearer <token>`.

## Architecture

| Piece | Where | Free-tier note |
|---|---|---|
| Static web client | Worker `atomconnect-client` (`client/public/index.html`), `https://atomconnect-client.atomhealth.workers.dev` | assets only, no CPU |
| Signaling Worker | `server/src/index.ts` | 100k requests/day (shared by everything below) |
| `Room` Durable Object | one per room id; relays WebRTC signaling | hibernating websockets |
| `Inbox` Durable Object | one per signed-in user; open sockets that receive incoming calls | hibernating, ping/pong auto-response |
| `Registry` Durable Object | singleton, session and quality stats for the admin dashboard | |
| D1 database `atomconnect` | accounts, devices, sessions, contacts, rate-limit counters (`server/migrations/`) | 5 GB, 5M reads and 100k writes a day |
| TURN | Cloudflare Realtime TURN, credentials minted by `GET /ice` | egress is the cost to watch (`scripts/cf-usage.sh`) |

Two ways to talk:
- **Room call:** open to everyone, no account. Both people open the same room id (invite link `https://<client>/#<room>`).
- **Direct call:** both people signed in. The caller invites the callee through their inbox socket; the invite carries a fresh room id and the call itself is an ordinary room call.

## Identity and accounts

- Username: 3-20 chars `[A-Za-z0-9_.-]`, starts alphanumeric, unique case-insensitively, immutable. Some names are reserved (admin, root, ...).
- User ID: random 10 chars of Crockford base32 (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`), shown as `ABCDE-FGHJK`. Stable public identity; contacts and calls address users by ID.
- Device ID: random 16-byte hex string the client generates once per install and keeps (`did`). Sent at signup/login. Platform is `web`, `android`, `ios`, `windows` or `macos`.
- **The password never reaches the server.** The client computes
  `authKey = hex( PBKDF2-HMAC-SHA256( password, salt = "atomconnect:v1:" + lowercase(username), iterations = 600000, 256 bits ) )`
  and sends `authKey` (64 hex chars). The server stores `SHA-256(authKey + salt)` with a random per-user salt. (Reason: Workers Free has about 10 ms CPU per request, too little for a server-side password hash.) A native client must derive the key the same way (iOS: `CCKeyDerivationPBKDF` with `kCCPRFHmacAlgSHA256`).
- Session token: 64 hex chars, stored hashed, valid 30 days, extended automatically when under 15 days remain. One per device login.
- Recovery code: 36 chars = user ID (10) + secret (26). Shown once at signup, after recovery, and after "new recovery code". Displayed as `ABCDE-FGHJK.XXXX-XXXX-...`; normalise by uppercasing, removing non-alphanumerics, and mapping `I`/`L` to `1` and `O` to `0`.

## HTTP endpoints

`device` = `{ "id": "<8-64 chars [\w-]>", "platform": "web|android|ios|windows|macos", "name": "<=40 chars" }`.

| Method and path | Auth | Body | Result |
|---|---|---|---|
| `GET /ice` | no | | `{ iceServers: [...] }` (TURN when configured, else STUN). Never cache. |
| `GET /users/check?username=x` | no | | `{ available: bool }` |
| `POST /auth/signup` | no | `{ username, authKey, device, turnstile? }` | `{ userId, username, token, recoveryCode }`. 409 name taken/reserved. 5 per hour per IP. |
| `POST /auth/login` | no | `{ username, authKey, device }` | `{ userId, username, token }`. 401 on wrong credentials. 10 failures per 10 min per username, then 429. |
| `POST /auth/recover` | no | `{ username, code, authKey (new password), device }` | `{ userId, username, token, recoveryCode (new) }`. Signs out every device; old code stops working. |
| `GET /auth/config` | no | | `{ google: "<client id>" \| null }`. Clients show "Continue with Google" only when set. See [GOOGLE-SIGNIN.md](GOOGLE-SIGNIN.md). |
| `GET /auth/google/start?c=<challenge>` | no | | HTML bridge page for app shells (system browser). Shows Google's button, then returns to the app via `atomconnect://google?code=<64 hex>`. |
| `POST /auth/google/claim` | no | `{ idToken, challenge }` | `{ code }`. Called by the bridge page. The token's `nonce` must equal `challenge` (43 chars base64url of SHA-256(verifier)). Code is one-time, valid 10 min. |
| `POST /auth/google` | no | `{ device, idToken }` or `{ device, code, verifier }`, plus `username` for a new account | Known Google account: `{ userId, username, token }`. New: `{ needsUsername: true }` until `username` is sent, then `{ userId, username, token, google: true }` (no recovery code). 409 name taken/reserved. Signup shares the 5 per hour per IP limit. |
| `POST /auth/logout` | yes | | `{ ok }` (ends this session) |
| `GET /me` | yes | | `{ userId, username, deviceId, devices: [{id,name,platform,created_at,last_seen}], google: bool, hasPassword: bool }` |
| `POST /me/google` | yes | `{ idToken }` or `{ code, verifier }` | links a Google account to this account. 409 if it belongs to another account. |
| `DELETE /me/google` | yes | | unlinks Google. 409 if the account has no password (Google is its only sign-in). |
| `DELETE /me/devices/:deviceId` | yes | | removes a device and its sessions |
| `POST /me/password` | yes | `{ authKey (current), newAuthKey }` | signs out all other devices |
| `POST /me/recovery` | yes | `{ authKey }` | `{ recoveryCode }` (new, old one dies) |
| `GET /users/lookup?q=` | yes | | `{ id, username }` by ID (dash/case ignored) or username |
| `GET /contacts` | yes | | `{ contacts: [{ id, username, alias, created_at }] }` sorted by name |
| `POST /contacts` | yes | `{ q, alias? }` | the new contact. 404 unknown user, 409 duplicate or over 500. |
| `PUT /contacts/:id` | yes | `{ alias }` | `{ ok }` (empty alias clears it) |
| `DELETE /contacts/:id` | yes | | `{ ok }` |
| `PUT /me/devices/push` | yes | `{ token, kind: "fcm"\|"apns-voip" }` | registers this device's push token (moves it off any other account). Cleared on logout. |
| `POST /call` | yes | `{ to: userId, room }` | `{ delivered: bool, devices: n }`. `delivered` is true if an open app was rung or a push was accepted (`pushed` = FCM messages sent); false means the callee is unreachable. 10 calls per minute. |
| `POST /call/answer` | yes | `{ to: userId, room, action: "accept"\|"decline"\|"cancel", reason? }` | `{ delivered }` |
| `POST /messages` | yes | `{ id, to: userId, body }` | `{ ok, ts, delivered, pushed }`. Stores the message for the recipient (`id` is client-generated, 8-64 chars, makes retries idempotent; body max 2000 chars). 60 per minute; 500 pending per recipient. Live-delivered to the recipient's inbox sockets as `{type:"msg", id, from, body, ts, inContacts}`; FCM push only when no socket was open. |
| `GET /messages` | yes | | `{ messages: [{ id, from:{id,username,alias}, body, ts, inContacts }] }`, up to 200 pending for this user, oldest first. |
| `POST /messages/ack` | yes | `{ ids: [...] }` | `{ ok, deleted }`. **Deletes the server copy.** Clients must store messages in their local database first, then ack. Unacked rows are purged after 30 days. |

### Attachments (photos and files): device to device, never stored on Cloudflare

Messages stay text-only on the server. A file is announced with an ordinary `POST /messages` whose `body` is the marker `\u2060AC1` (word joiner + `AC1`) followed by JSON, and the bytes travel over a WebRTC data channel:

| `k` | Body JSON | Meaning |
|---|---|---|
| `att` | `{k:"att", f, n, s, t, w?, h?, th?}` | A file was sent. `f` file id (8-40 chars `[\w-]`), `n` name, `s` size (max 50 MB), `t` mime, `w`/`h` pixels and `th` a 28 px JPEG as base64 (<= 1000 chars) for images. Stored and shown as a message; the server only turns it into the push text "📎 name". |
| `get` | `{k:"get", f, r}` | The recipient asks the sender for file `f`; `r` is a fresh room id `xf-` + 16 chars `[a-z0-9]`. Never stored in the chat, never pushed; both ends ack it like any message. |

Flow: the sender keeps the file in its local database (IndexedDB). The recipient joins the room `r` on `/ws` (rooms starting `xf-` are excluded from call statistics), then sends the `get` message. The sender checks that `f` is a file it sent to that user and that the request is under 10 minutes old, joins the room, and the two negotiate a data channel the same way as a call (the first one in the room offers). The sender sends `{k:"hdr", s}`, then 16 KiB binary chunks, then `{k:"end"}`; the receiver answers `{k:"ok"}` (or `{k:"no"}` to abort), stores the blob locally and both leave. The sender can answer `{k:"err", m}` instead. This only works while the sender is online (its app open), which is the price for keeping files off the server. Live photos up to 10 MB are requested automatically; everything else on a tap.

Admin API (`/admin/api/*`, bearer `ADMIN_TOKEN`) is for the dashboard only.

## WebSockets

### Inbox: `wss://<signaling>/inbox`
- Authenticate with the WebSocket subprotocol `bearer.<token>` (browsers cannot set headers). The server echoes the protocol. Bad or expired token: HTTP 401 before upgrade.
- Send the text `ping` every ~25 s; the server auto-answers `pong` without waking the object.
- Server pushes JSON, one message per event, to every open socket of that user:
  - `{ type:"call", room, from:{id,username,alias|null}, inContacts, ts }`: incoming call. `alias` is the callee's own name for the caller.
  - `{ type:"call-cancel", room, from }`: the caller gave up.
  - `{ type:"call-decline", room, from, reason? }`: callee declined (`reason:"busy"` if already in a call).
  - `{ type:"call-accept", room, from }`: callee accepted (caller stops its no-answer timer).
  - `{ type:"call-handled", room, action:"accept"|"decline" }`: sent to the callee's own sockets when one of their devices answered or declined (not for an automatic busy decline); other open apps stop ringing.
- Reconnect with backoff (1 s doubling to 30 s). After 3 failures call `GET /me` once: a 401 means the session ended, so sign out locally.

### Room signaling: `wss://<signaling>/ws?room=<room>&prev=<oldPeerId>&v=<clientVersion>`
Room id `^[\w-]{1,64}$`. Up to 5 peers when every client sends `&mesh=1`, else 2 (`xf-` file rooms are always 2); a full room is closed with code 4001. Calls are a full mesh: one peer connection per pair, the existing participants offer to the newcomer. Server sends `welcome {id, peers[], prevs{}}`, `peer-joined {id, prev?}`, `peer-left {id}`. `hangup` removes only its sender from a conference. Over the data channel each side sends `viewport {role: main|thumb, width, height, dpr}`, and the sender encodes to match. Clients exchange `offer`, `answer`, `ice`, `restart-request`, `hangup` with a `to` peer id. Clients also send `ping` (answered `pong`), `stats` and `media-event` for the admin dashboard. The admin dashboard shows which native app each peer runs, read from the `User-Agent`: apps must end it with `AtomConnect<Android|iOS|Desktop>/<version>` (desktop adds ` (windows|macos)`). Offers/answers carry plain SDP; media is WebRTC with TURN fallback from `/ice`. The reference implementation is the `connectWs`/`newPc` code in `client/public/index.html`.

## Direct call sequence

1. Caller (signed in, inbox socket open) `POST /call {to, room}` with `room` = `c` + 11 random base36 chars, then joins that room and shows "Calling...". If `delivered` is false, do not join; tell the user the callee is offline.
2. Callee's inbox socket gets `call`: ring (sound, vibration, full-screen UI) with Accept and Decline. If the callee is already in a call or ringing, answer `decline` with `reason:"busy"` automatically.
3. Accept: `POST /call/answer {action:"accept"}`, join the room. Decline: `POST /call/answer {action:"decline"}`.
4. Caller cancels or hits the 45 s timeout: `POST /call/answer {action:"cancel"}` and leaves the room. The callee's invite also self-dismisses after 45 s ("missed call").
5. Caller receiving `call-decline` leaves the room and shows "<name> declined" or "<name> is busy".

## Data model (D1)

`users(id, username UNIQUE NOCASE, auth_hash, salt, recovery_hash, created_at, google_sub UNIQUE)` (Google-only accounts have `auth_hash = '!'`, so password login and recovery can never match; only Google's `sub` is stored, no email), `google_claims(code_hash, sub, challenge, expires_at)` (one-time bridge codes), `devices(user_id, id, name, platform, push_token, created_at, last_seen)`, `sessions(token_hash, user_id, device_id, created_at, expires_at)`, `contacts(owner_id, contact_id, alias, created_at, updated_at)`, `messages(id, to_id, from_id, body, ts)` (store-and-forward: a row exists only until the recipient acks it), `attempts(k, n, t)` for rate limits. A daily cron removes expired sessions, old counters and devices unseen for 90 days.

## Deploying

```bash
cd server && npx wrangler d1 migrations apply atomconnect --remote && npx wrangler deploy
cd ../client && ../server/node_modules/.bin/wrangler deploy      # plain npx wrangler can fail on a corrupted npx cache
```
`server/wrangler.jsonc` (real IDs) is gitignored; copy from `wrangler.example.jsonc`. Bump `VERSION` in `client/public/index.html` and `client/public/version.json` on each client release (the page checks `/version.json` and offers a reload).
