-- Store-and-forward messages: a row lives only until the recipient's app has downloaded and acknowledged it
-- (the app keeps the permanent copy in its local database). Keeps D1 usage tiny on the free tier.
CREATE TABLE messages (
  id      TEXT PRIMARY KEY,                                   -- client-generated, makes retries idempotent
  to_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body    TEXT NOT NULL,
  ts      INTEGER NOT NULL                                    -- ms since epoch, set by the server
);
CREATE INDEX messages_to ON messages(to_id, ts);
