CREATE TABLE game_reactions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('like','favorite')),
  PRIMARY KEY(user_id,kind,game_id)
) STRICT;
CREATE INDEX game_reactions_by_game ON game_reactions(game_id,kind);

CREATE VIEW public_play_starts AS
SELECT id, game_id, version_id, session_id, started_at
FROM trace_events
WHERE role='public-player' AND phase='game_start' AND status='succeeded' AND session_id IS NOT NULL;
CREATE INDEX public_play_starts_by_game ON trace_events(game_id,started_at)
WHERE role='public-player' AND phase='game_start' AND status='succeeded' AND session_id IS NOT NULL;
