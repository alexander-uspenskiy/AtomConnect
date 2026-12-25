-- Contact book: one row per (owner, contact). A contact must be an existing account.
-- ~100 bytes a row: 500 contacts x 10k users is ~500 MB of D1's 5 GB free storage.
CREATE TABLE contacts (
  owner_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  alias      TEXT,                       -- optional display name chosen by the owner
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, contact_id)
);
-- reverse lookup ("who has me as a contact"), for call permissions later
CREATE INDEX contacts_contact ON contacts(contact_id);
