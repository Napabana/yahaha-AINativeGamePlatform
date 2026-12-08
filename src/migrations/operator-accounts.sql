CREATE TABLE operator_invites (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  actor_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  expires_at TEXT NOT NULL
) STRICT;

CREATE INDEX operator_invites_actor ON operator_invites(actor_id);
