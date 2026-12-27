# Sign in with Google

Google is an alternative to username + password. A new Google user still chooses a public username. AtomConnect stores only Google's stable account id (`sub`): no email, name or picture. Google-only accounts have no password and no recovery code; existing accounts can link or unlink Google in the Account dialog (unlinking needs a password).

Unset `GOOGLE_CLIENT_ID` and the feature is off: the button is hidden and nothing else changes.

## How it works

- **Web client:** Google's own button gives an ID token; the client sends it to `POST /auth/google`. The server verifies signature (Google's JWKS), issuer, audience and expiry.
- **Android, iOS, desktop apps:** Google blocks sign-in inside embedded WebViews, so the app opens `/auth/google/start` in the system browser. That page gets the ID token, trades it for a one-time code (`POST /auth/google/claim`) bound to a PKCE challenge, and returns to the app with `atomconnect://google?code=...`. The app hands the code to the page (`window.atomGoogle`), which finishes with `POST /auth/google` using the code and its secret verifier. A stolen code is useless without the verifier.

## Setup

1. Google Cloud Console > APIs & Services > Credentials > **Create credentials > OAuth client ID**, type **Web application**. (Configure the consent screen first: scopes `openid` only are needed.)
2. **Authorized JavaScript origins** must include both:
   - the web client origin (for example `https://atomconnect.example.workers.dev`, and `http://localhost:8787` for local dev), and
   - the signaling worker origin (for example `https://atomconnect-signaling.example.workers.dev`), which serves the bridge page used by the apps.
   No redirect URIs are needed.
3. Put the client ID in `server/wrangler.jsonc` under `vars`: `"GOOGLE_CLIENT_ID": "<id>.apps.googleusercontent.com"`. It is public, not a secret.
4. Apply the migration and deploy:
   ```bash
   cd server && npx wrangler d1 migrations apply atomconnect --remote && npx wrangler deploy
   ```
5. Check `GET https://<signaling-host>/auth/config` returns your client ID.

While the consent screen is in "Testing", only listed test users can sign in; publish it for everyone.

## Apps

The `atomconnect://google` link is registered in the Android manifest (host `google`), the iOS URL scheme (already `atomconnect`) and the desktop protocol handler. No Google SDK or extra client IDs are used in the apps. Rebuild the apps to pick up the handler.
