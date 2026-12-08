CREATE TABLE oauth_identities (
  provider TEXT NOT NULL CHECK(provider IN ('google', 'github')),
  authority TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  linked_at TEXT NOT NULL,
  PRIMARY KEY (provider, authority, subject),
  UNIQUE (user_id, provider)
) STRICT;

CREATE TABLE oauth_attempts (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('google', 'github')),
  authority TEXT NOT NULL,
  client_id TEXT NOT NULL,
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  session_hash TEXT,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX oauth_attempts_expiry ON oauth_attempts(expires_at);
