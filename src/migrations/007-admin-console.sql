CREATE TABLE admin_audit (
  id INTEGER PRIMARY KEY,
  actor_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  before_json TEXT NOT NULL CHECK(json_valid(before_json)),
  after_json TEXT NOT NULL CHECK(json_valid(after_json)),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX admin_audit_target ON admin_audit(target_id,id);
CREATE TRIGGER admin_audit_no_update BEFORE UPDATE ON admin_audit BEGIN
  SELECT RAISE(ABORT,'Audit rows are append-only');
END;
CREATE TRIGGER admin_audit_no_delete BEFORE DELETE ON admin_audit BEGIN
  SELECT RAISE(ABORT,'Audit rows are append-only');
END;

CREATE TABLE admin_game_holds (
  game_id TEXT PRIMARY KEY REFERENCES games(id),
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE admin_version_holds (
  version_id TEXT PRIMARY KEY REFERENCES game_versions(id),
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE admin_version_metadata (
  version_id TEXT PRIMARY KEY REFERENCES game_versions(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  tags_json TEXT NOT NULL CHECK(json_valid(tags_json))
) STRICT;
CREATE TABLE admin_updates (
  game_id TEXT PRIMARY KEY REFERENCES games(id),
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE admin_user_policy (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  upload_bytes INTEGER NOT NULL CHECK(upload_bytes BETWEEN 0 AND 104857600),
  daily_tasks INTEGER NOT NULL CHECK(daily_tasks BETWEEN 0 AND 100),
  review_required INTEGER NOT NULL CHECK(review_required IN (0,1))
) STRICT;
CREATE TABLE moderation_cases (
  id INTEGER PRIMARY KEY,
  task_id TEXT REFERENCES generation_tasks(id),
  version_id TEXT REFERENCES game_versions(id),
  kind TEXT NOT NULL CHECK(kind IN ('input','output','integrity')),
  state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected')),
  code TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK((kind='input' AND task_id IS NOT NULL AND version_id IS NULL) OR (kind<>'input' AND version_id IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX moderation_input ON moderation_cases(task_id) WHERE kind='input';
CREATE INDEX moderation_by_version ON moderation_cases(version_id,state);
CREATE UNIQUE INDEX moderation_open ON moderation_cases(version_id,kind) WHERE state='pending';

-- Hold configured accounts for input review before any worker can claim the task.
CREATE TRIGGER moderation_input_review AFTER INSERT ON generation_tasks
WHEN NEW.status='pending' AND EXISTS(SELECT 1 FROM admin_user_policy WHERE user_id=NEW.owner_id AND review_required=1)
BEGIN
  INSERT INTO moderation_cases(task_id,kind,state,code,created_at)
  VALUES (NEW.id,'input','pending','INPUT_REVIEW',NEW.created_at);
  UPDATE generation_tasks SET status='failed',error_code='MODERATION_PENDING',error_message='Input is awaiting operator review.' WHERE id=NEW.id;
END;
CREATE TRIGGER moderation_output_review AFTER INSERT ON game_version_sources
WHEN EXISTS(SELECT 1 FROM generation_tasks t JOIN admin_user_policy p ON p.user_id=t.owner_id
  WHERE t.id=NEW.task_id AND p.review_required=1)
BEGIN
  INSERT INTO moderation_cases(task_id,version_id,kind,state,code,created_at)
  SELECT NEW.task_id,NEW.version_id,'output','pending','OUTPUT_REVIEW',created_at FROM game_versions WHERE id=NEW.version_id;
END;

CREATE VIEW admin_restricted_versions AS
SELECT version_id FROM admin_version_holds UNION
SELECT version_id FROM moderation_cases WHERE version_id IS NOT NULL AND state IN ('pending','rejected');
CREATE VIEW public_game_versions AS
SELECT g.id AS game_id,v.id AS version_id FROM games g JOIN game_versions v ON v.game_id=g.id AND v.id=g.current_version_id
WHERE g.status='published' AND v.status='published'
AND NOT EXISTS(SELECT 1 FROM game_lifecycle l WHERE l.game_id=g.id AND l.archived_at IS NOT NULL)
AND NOT EXISTS(SELECT 1 FROM admin_game_holds h WHERE h.game_id=g.id)
AND NOT EXISTS(SELECT 1 FROM admin_restricted_versions r WHERE r.version_id=v.id);

DROP VIEW game_version_details;
CREATE VIEW game_version_details AS
SELECT v.id AS version_id,v.game_id,v.version_no,v.status,v.created_at,
  coalesce(s.task_id,CASE WHEN v.version_no=1 THEN g.source_task_id END) AS source_task_id,
  coalesce(m.title,s.title,g.title) AS title,coalesce(m.description,s.description,g.description) AS description,
  coalesce(m.tags_json,s.tags_json,g.tags_json) AS tags_json
FROM game_versions v JOIN games g ON g.id=v.game_id
LEFT JOIN game_version_sources s ON s.version_id=v.id
LEFT JOIN admin_version_metadata m ON m.version_id=v.id;
CREATE INDEX admin_play_activity ON trace_events(game_id,version_id,started_at) WHERE role='public-player';
