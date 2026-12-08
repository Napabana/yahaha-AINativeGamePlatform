ALTER TABLE generation_tasks ADD COLUMN v2_run INTEGER;
ALTER TABLE generation_tasks ADD COLUMN manual_retries INTEGER NOT NULL DEFAULT 0;
CREATE INDEX generation_owner_history ON generation_tasks(owner_id, created_at DESC, id DESC);

CREATE TABLE operators (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  granted_at TEXT NOT NULL
) STRICT;

CREATE TABLE trace_events (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER REFERENCES trace_events(id),
  task_id TEXT REFERENCES generation_tasks(id),
  game_id TEXT,
  version_id TEXT,
  attempt INTEGER,
  phase TEXT NOT NULL,
  role TEXT NOT NULL,
  tool TEXT,
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','retry','uncertain','resumed')),
  code TEXT,
  request_id TEXT,
  session_id TEXT,
  actor_id TEXT REFERENCES users(id),
  input_sha TEXT,
  output_sha TEXT,
  details TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;
CREATE INDEX trace_task ON trace_events(task_id,id);
CREATE INDEX trace_game ON trace_events(game_id,id);
CREATE INDEX trace_version ON trace_events(version_id,id);
CREATE UNIQUE INDEX trace_play_event ON trace_events(session_id,phase) WHERE session_id IS NOT NULL AND phase <> 'bundle_read';

CREATE TABLE generation_checkpoints (
  task_id TEXT NOT NULL REFERENCES generation_tasks(id),
  stage TEXT NOT NULL,
  revision INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  input_sha TEXT NOT NULL CHECK(length(input_sha)=64),
  output_sha TEXT NOT NULL CHECK(length(output_sha)=64),
  payload TEXT NOT NULL,
  event_id INTEGER NOT NULL REFERENCES trace_events(id),
  completed_at TEXT NOT NULL,
  PRIMARY KEY(task_id,stage)
) STRICT;

CREATE TABLE generation_retries (
  task_id TEXT NOT NULL REFERENCES generation_tasks(id),
  failed_attempt INTEGER NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK(reason IN ('SERVICE_RESTORED','RETRY_UNCERTAIN')),
  event_id INTEGER NOT NULL REFERENCES trace_events(id),
  PRIMARY KEY(task_id,failed_attempt)
) STRICT;
