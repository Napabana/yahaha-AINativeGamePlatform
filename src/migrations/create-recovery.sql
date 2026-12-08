CREATE TABLE create_input_filenames (
  owner_id TEXT NOT NULL REFERENCES users(id),
  artifact_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  PRIMARY KEY (owner_id, artifact_id)
) STRICT;

CREATE TABLE create_input_revisions (
  task_id TEXT PRIMARY KEY REFERENCES generation_tasks(id),
  source_task_id TEXT NOT NULL REFERENCES generation_tasks(id)
) STRICT;

-- Keep rejected receipts for audit while retiring them from the reusable cache.
CREATE TABLE retired_generation_checkpoints AS SELECT * FROM generation_checkpoints WHERE 0;
CREATE TRIGGER explicit_generation_retry AFTER INSERT ON generation_retries
WHEN (SELECT error_code FROM generation_tasks WHERE id = NEW.task_id) IN ('PLAN_INVALID', 'PERCEPTION_INVALID')
BEGIN
  INSERT INTO retired_generation_checkpoints SELECT * FROM generation_checkpoints
    WHERE task_id=NEW.task_id AND (stage <> 'perception_0' OR
      (SELECT error_code FROM generation_tasks WHERE id=NEW.task_id)='PERCEPTION_INVALID');
  DELETE FROM generation_checkpoints WHERE task_id=NEW.task_id AND (stage <> 'perception_0' OR
      (SELECT error_code FROM generation_tasks WHERE id=NEW.task_id)='PERCEPTION_INVALID');
END;
