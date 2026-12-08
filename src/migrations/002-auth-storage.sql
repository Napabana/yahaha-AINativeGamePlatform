CREATE TABLE artifacts (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind = 'upload'),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'staged', 'ready')),
  bucket TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  original_mime TEXT NOT NULL CHECK (original_mime IN ('image/png', 'image/jpeg')),
  original_size INTEGER NOT NULL CHECK (original_size BETWEEN 1 AND 5242880),
  original_sha256 TEXT NOT NULL CHECK (length(original_sha256) = 64),
  mime_type TEXT CHECK (mime_type = 'image/png'),
  size INTEGER CHECK (size BETWEEN 1 AND 4194304),
  sha256 TEXT CHECK (length(sha256) = 64),
  width INTEGER CHECK (width BETWEEN 1 AND 1024),
  height INTEGER CHECK (height BETWEEN 1 AND 1024),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (bucket, storage_key),
  UNIQUE (id, owner_id),
  CHECK ((status = 'reserved' AND mime_type IS NULL AND size IS NULL AND sha256 IS NULL AND width IS NULL AND height IS NULL)
      OR (status IN ('staged', 'ready') AND mime_type IS NOT NULL AND size IS NOT NULL AND sha256 IS NOT NULL AND width IS NOT NULL AND height IS NOT NULL))
) STRICT;
CREATE INDEX artifacts_expiry ON artifacts (status, expires_at);

CREATE TABLE idempotency_keys (
  owner_id TEXT NOT NULL REFERENCES users(id),
  operation TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, operation, key)
) STRICT;

CREATE TABLE request_limits (
  scope TEXT NOT NULL,
  subject TEXT NOT NULL,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (scope, subject)
) STRICT;
CREATE INDEX request_limits_expiry ON request_limits (expires_at);
CREATE INDEX sessions_expiry ON sessions (expires_at);
