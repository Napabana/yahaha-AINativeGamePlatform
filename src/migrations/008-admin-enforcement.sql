-- A replacement must not delete an existing audit row even when recursive triggers are disabled.
CREATE TRIGGER admin_audit_no_replace BEFORE INSERT ON admin_audit
WHEN EXISTS(SELECT 1 FROM admin_audit WHERE id=NEW.id)
BEGIN
  SELECT RAISE(ABORT,'Audit rows are append-only');
END;

CREATE TRIGGER admin_publish_guard BEFORE UPDATE OF current_version_id,status ON games
WHEN NEW.status='published' AND NEW.current_version_id IS NOT NULL
AND (EXISTS(SELECT 1 FROM admin_game_holds WHERE game_id=NEW.id)
  OR EXISTS(SELECT 1 FROM admin_restricted_versions WHERE version_id=NEW.current_version_id))
BEGIN
  SELECT RAISE(ABORT,'MODERATION_RESTRICTED');
END;

-- Recheck after async storage work and within the task creation transaction.
CREATE TRIGGER admin_derivation_guard BEFORE INSERT ON game_derivations
WHEN EXISTS(SELECT 1 FROM admin_game_holds WHERE game_id=NEW.source_game_id)
  OR EXISTS(SELECT 1 FROM admin_restricted_versions WHERE version_id=NEW.source_version_id)
  OR (NEW.kind='remix' AND NOT EXISTS(SELECT 1 FROM public_game_versions
    WHERE game_id=NEW.source_game_id AND version_id=NEW.source_version_id))
BEGIN
  SELECT RAISE(ABORT,'MODERATION_RESTRICTED');
END;

CREATE VIEW admin_daily_tasks AS
SELECT t.owner_id,count(*) AS used FROM trace_events e JOIN generation_tasks t ON t.id=e.task_id
WHERE e.phase IN ('task_created','manual_retry') AND e.started_at>=strftime('%Y-%m-%d','now') GROUP BY t.owner_id;

CREATE TRIGGER admin_task_quota BEFORE INSERT ON generation_tasks
WHEN NEW.status='pending' AND EXISTS(SELECT 1 FROM admin_user_policy p LEFT JOIN admin_daily_tasks q ON q.owner_id=p.user_id
  WHERE p.user_id=NEW.owner_id AND p.daily_tasks<=coalesce(q.used,0))
BEGIN
  SELECT RAISE(ABORT,'USER_QUOTA');
END;

-- Retry logs its event before inserting the idempotency record, inside one transaction.
CREATE TRIGGER admin_retry_quota BEFORE INSERT ON generation_retries
WHEN EXISTS(SELECT 1 FROM generation_tasks t JOIN admin_user_policy p ON p.user_id=t.owner_id
  JOIN admin_daily_tasks q ON q.owner_id=t.owner_id WHERE t.id=NEW.task_id AND q.used>p.daily_tasks)
BEGIN
  SELECT RAISE(ABORT,'USER_QUOTA');
END;

CREATE TRIGGER admin_retry_audit AFTER INSERT ON generation_retries
WHEN EXISTS(SELECT 1 FROM trace_events WHERE id=NEW.event_id AND role='operator')
BEGIN
  INSERT INTO admin_audit(actor_id,action,target_id,reason,before_json,after_json,created_at)
  SELECT actor_id,'task-retry',task_id,NEW.reason,json_object('attempt',attempt,'code',code,'status','failed'),
    json_object('status','pending','eventId',id),started_at FROM trace_events WHERE id=NEW.event_id;
END;
