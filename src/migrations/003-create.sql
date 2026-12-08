CREATE TABLE generation_tasks (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id),
  prompt TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','failed')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt BETWEEN 0 AND 2), current_step TEXT,
  lease_token TEXT, lease_until TEXT, deadline_at TEXT,
  error_code TEXT, error_message TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT,
  UNIQUE(id,owner_id)
) STRICT;
CREATE INDEX generation_queue ON generation_tasks(status,created_at);
CREATE INDEX generation_leases ON generation_tasks(status,lease_until);
CREATE UNIQUE INDEX generation_owner_active ON generation_tasks(owner_id) WHERE status IN ('pending','running');
CREATE TABLE task_assets (
  task_id TEXT NOT NULL, artifact_id TEXT NOT NULL, owner_id TEXT NOT NULL, usage TEXT NOT NULL,
  PRIMARY KEY(task_id,artifact_id),
  FOREIGN KEY(task_id,owner_id) REFERENCES generation_tasks(id,owner_id),
  FOREIGN KEY(artifact_id,owner_id) REFERENCES artifacts(id,owner_id)
) STRICT;
CREATE TABLE agent_steps (
  task_id TEXT NOT NULL REFERENCES generation_tasks(id), run_attempt INTEGER NOT NULL, seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('planner','generator','validator','repair','artifact')),
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
  summary TEXT NOT NULL, input_json TEXT NOT NULL, output_json TEXT, error_code TEXT,
  started_at TEXT NOT NULL, finished_at TEXT,
  PRIMARY KEY(task_id,run_attempt,seq)
) STRICT;
CREATE TABLE games (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), source_task_id TEXT UNIQUE,
  title TEXT NOT NULL, description TEXT NOT NULL, tags_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('draft','published')), current_version_id TEXT, published_at TEXT,
  FOREIGN KEY(source_task_id,owner_id) REFERENCES generation_tasks(id,owner_id),
  FOREIGN KEY(id,current_version_id) REFERENCES game_versions(game_id,id),
  CHECK((status='published') = (current_version_id IS NOT NULL AND published_at IS NOT NULL))
) STRICT;
CREATE INDEX games_published ON games(status,published_at DESC,id DESC);
CREATE TABLE game_versions (
  id TEXT PRIMARY KEY, game_id TEXT NOT NULL REFERENCES games(id), version_no INTEGER NOT NULL CHECK(version_no>0),
  status TEXT NOT NULL CHECK(status IN ('draft','published')), created_at TEXT NOT NULL,
  UNIQUE(game_id,id), UNIQUE(game_id,version_no)
) STRICT;
CREATE TABLE bundle_artifacts (
  version_id TEXT NOT NULL REFERENCES game_versions(id), path TEXT NOT NULL,
  bucket TEXT NOT NULL, storage_key TEXT NOT NULL, size INTEGER NOT NULL CHECK(size>0),
  mime_type TEXT NOT NULL, sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  PRIMARY KEY(version_id,path), UNIQUE(bucket,storage_key)
) STRICT;
CREATE TABLE publish_records (
  game_id TEXT NOT NULL, version_id TEXT PRIMARY KEY, published_by TEXT NOT NULL REFERENCES users(id),
  published_at TEXT NOT NULL, FOREIGN KEY(game_id,version_id) REFERENCES game_versions(game_id,id)
) STRICT;
