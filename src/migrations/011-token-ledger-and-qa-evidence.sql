CREATE TABLE account_token_policy (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  token_limit INTEGER NOT NULL CHECK(token_limit BETWEEN 0 AND 1000000000000),
  revision INTEGER NOT NULL CHECK(revision > 0)
) STRICT;

CREATE TABLE model_token_calls (
  event_id INTEGER PRIMARY KEY REFERENCES trace_events(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  task_id TEXT NOT NULL REFERENCES generation_tasks(id),
  attempt INTEGER NOT NULL CHECK(attempt > 0),
  phase TEXT NOT NULL,
  reserved_tokens INTEGER NOT NULL CHECK(reserved_tokens > 0),
  status TEXT NOT NULL CHECK(status IN ('reserved','unknown','settled','unused')),
  source TEXT NOT NULL CHECK(source IN ('dispatch','gateway','no_dispatch','no_receipt','lease_ended','operator')),
  actual_tokens INTEGER CHECK(actual_tokens BETWEEN 0 AND 1000000000000),
  input_tokens INTEGER CHECK(input_tokens BETWEEN 0 AND 1000000000000),
  output_tokens INTEGER CHECK(output_tokens BETWEEN 0 AND 1000000000000),
  reserved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  receipt_deadline TEXT NOT NULL,
  UNIQUE(task_id,attempt,phase),
  CHECK((status IN ('reserved','unknown') AND actual_tokens IS NULL) OR
    (status='unused' AND actual_tokens IS 0) OR (status='settled' AND actual_tokens IS NOT NULL AND actual_tokens > 0))
) STRICT;
CREATE INDEX model_token_account ON model_token_calls(user_id,status,event_id);

CREATE TABLE model_token_journal (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES model_token_calls(event_id),
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  actual_tokens INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  recorded_at TEXT NOT NULL
) STRICT;
CREATE INDEX model_token_journal_call ON model_token_journal(event_id,id);

CREATE TRIGGER model_token_reserved AFTER INSERT ON model_token_calls BEGIN
  INSERT INTO model_token_journal(event_id,status,source,actual_tokens,input_tokens,output_tokens,recorded_at)
    VALUES(NEW.event_id,NEW.status,NEW.source,NEW.actual_tokens,NEW.input_tokens,NEW.output_tokens,NEW.updated_at);
END;
CREATE TRIGGER model_token_changed AFTER UPDATE ON model_token_calls BEGIN
  INSERT INTO model_token_journal(event_id,status,source,actual_tokens,input_tokens,output_tokens,recorded_at)
    VALUES(NEW.event_id,NEW.status,NEW.source,NEW.actual_tokens,NEW.input_tokens,NEW.output_tokens,NEW.updated_at);
END;
CREATE TRIGGER model_token_lease_ended AFTER UPDATE OF status,lease_token ON generation_tasks
WHEN OLD.status='running' AND (NEW.status<>'running' OR NEW.lease_token IS NOT OLD.lease_token)
BEGIN
  UPDATE model_token_calls SET status='unknown', source='lease_ended', updated_at=NEW.updated_at
    WHERE task_id=OLD.id AND attempt=OLD.v2_run AND status='reserved';
END;

-- Failed QA with evidence which may be replayed on a later run. It cannot be a resume checkpoint.
CREATE TABLE qa_retry_evidence (
  event_id INTEGER PRIMARY KEY REFERENCES trace_events(id),
  payload TEXT NOT NULL,
  output_sha TEXT NOT NULL
) STRICT;
