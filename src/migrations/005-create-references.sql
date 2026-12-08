ALTER TABLE generation_tasks ADD COLUMN multimodal INTEGER NOT NULL DEFAULT 0 CHECK(multimodal IN (0,1));

CREATE TABLE create_references (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK(status IN ('reserved','staged','ready')),
  storage_key TEXT NOT NULL UNIQUE, original_mime TEXT NOT NULL CHECK(original_mime IN ('text/plain','application/json','video/mp4')),
  original_size INTEGER NOT NULL CHECK(original_size BETWEEN 1 AND 16777216), original_sha256 TEXT NOT NULL CHECK(length(original_sha256)=64),
  size INTEGER, sha256 TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  UNIQUE(id,owner_id),
  CHECK ((status='reserved' AND size IS NULL AND sha256 IS NULL) OR
    (status IN ('staged','ready') AND size IS NOT NULL AND size>0 AND sha256 IS NOT NULL AND length(sha256)=64))
) STRICT;
CREATE TABLE task_references (
  task_id TEXT NOT NULL, artifact_id TEXT NOT NULL, owner_id TEXT NOT NULL, usage TEXT NOT NULL,
  PRIMARY KEY(task_id,artifact_id),
  FOREIGN KEY(task_id,owner_id) REFERENCES generation_tasks(id,owner_id),
  FOREIGN KEY(artifact_id,owner_id) REFERENCES create_references(id,owner_id)
) STRICT;
