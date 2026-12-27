-- Sign in with Google. Only Google's stable account id ("sub") is stored: no email, name or picture.
-- Google-only accounts have no password: auth_hash = '!' (never equals a SHA-256 hex), salt = '', and recovery_hash is the
-- hash of a random secret nobody knows, so password login and code recovery can never succeed for them.
ALTER TABLE users ADD COLUMN google_sub TEXT;
CREATE UNIQUE INDEX users_google ON users(google_sub) WHERE google_sub IS NOT NULL;

-- Apps that cannot show Google's sign-in themselves (Android/iOS/desktop shells) sign in through the system browser.
-- The bridge page trades the verified Google token for a one-time code (PKCE: only the app that knows the verifier can use it).
CREATE TABLE google_claims (
  code_hash  TEXT PRIMARY KEY,
  sub        TEXT NOT NULL,
  challenge  TEXT NOT NULL,                          -- base64url(SHA-256(verifier))
  expires_at INTEGER NOT NULL
);
CREATE INDEX google_claims_exp ON google_claims(expires_at);
