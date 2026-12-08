CREATE TABLE game_version_sources (
  version_id TEXT PRIMARY KEY REFERENCES game_versions(id),
  task_id TEXT NOT NULL UNIQUE REFERENCES generation_tasks(id),
  title TEXT NOT NULL, description TEXT NOT NULL, tags_json TEXT NOT NULL
) STRICT;
INSERT INTO game_version_sources
SELECT v.id,g.source_task_id,g.title,g.description,g.tags_json
FROM games g JOIN game_versions v ON v.game_id=g.id AND v.version_no=1
WHERE g.source_task_id IS NOT NULL;

CREATE TABLE game_derivations (
  task_id TEXT PRIMARY KEY REFERENCES generation_tasks(id),
  source_game_id TEXT NOT NULL,
  source_version_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('edit','remix')),
  instruction TEXT NOT NULL,
  FOREIGN KEY(source_game_id,source_version_id) REFERENCES game_versions(game_id,id)
) STRICT;

CREATE TABLE game_lifecycle (
  game_id TEXT PRIMARY KEY REFERENCES games(id),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
  archived_at TEXT,
  archived_version_id TEXT,
  remix_allowed INTEGER NOT NULL DEFAULT 0 CHECK(remix_allowed IN (0,1)),
  FOREIGN KEY(game_id,archived_version_id) REFERENCES game_versions(game_id,id)
) STRICT;
CREATE INDEX games_by_owner ON games(owner_id,id);

CREATE VIEW game_version_details AS
SELECT v.id AS version_id,v.game_id,v.version_no,v.status,v.created_at,
  coalesce(s.task_id,CASE WHEN v.version_no=1 THEN g.source_task_id END) AS source_task_id,
  coalesce(s.title,g.title) AS title,coalesce(s.description,g.description) AS description,
  coalesce(s.tags_json,g.tags_json) AS tags_json
FROM game_versions v JOIN games g ON g.id=v.game_id
LEFT JOIN game_version_sources s ON s.version_id=v.id;
