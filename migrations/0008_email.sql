-- Email: confirmation of addresses, password reset and notifications.
ALTER TABLE user ADD COLUMN user_email_authenticated TEXT;   -- when the address was confirmed
ALTER TABLE user ADD COLUMN user_options TEXT NOT NULL DEFAULT '{}';  -- JSON preferences

-- Single-use tokens sent by email. Only the SHA-256 of a token is stored.
CREATE TABLE user_token (
  ut_hash TEXT PRIMARY KEY,
  ut_user INTEGER NOT NULL REFERENCES user(user_id),
  ut_type TEXT NOT NULL,                     -- confirm | reset
  ut_email TEXT,                             -- the address being confirmed
  ut_created TEXT NOT NULL,
  ut_expiry TEXT NOT NULL
);
CREATE INDEX ut_user_type ON user_token (ut_user, ut_type, ut_created);

-- Messages "sent" by the development mail provider (MAIL_PROVIDER=outbox). Never use it in
-- production: it stores the links from confirmation and reset emails in plain text.
CREATE TABLE mail_outbox (
  mo_id INTEGER PRIMARY KEY AUTOINCREMENT,
  mo_timestamp TEXT NOT NULL,
  mo_to TEXT NOT NULL,
  mo_subject TEXT NOT NULL,
  mo_text TEXT NOT NULL
);
