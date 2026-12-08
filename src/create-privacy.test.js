import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { migrate, openDatabase } from './db.js';
import { iso, sha256 } from './http.js';
import { checkpoint, finishTrace, saveCheckpoint, trace } from './trace.js';

test('downstream checkpoints reject copied private cues, including on recovery', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db);
  const now = iso();
  const owner = randomUUID();
  const task = { id: randomUUID(), v2_run: 1 };
  db.prepare(`INSERT INTO users(id,email,password_hash,display_name,created_at) VALUES (?,?,?,?,?)`)
    .run(owner, 'privacy@example.test', 'unused', 'Creator', now);
  db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,v2_run,multimodal)
    VALUES (?,?,?,'pending',?,?,1,1)`).run(task.id, owner, 'Make a racing game.', now, now);
  const start = (phase, input) => trace(db, { taskId: task.id, attempt: task.v2_run, phase, role: 'model', input });
  const record = (phase, data) => {
    const input = sha256(phase);
    const event = start(phase, input);
    const output = saveCheckpoint(db, task, phase, input, { data }, event);
    finishTrace(db, event, 'succeeded', { output });
    return { input, event };
  };
  const cue = 'Pedal pressure changes braking distance';
  const render = 'Number twenty-seven on the side';
  const motion = 'The rider leans steadily into a wide left turn';
  record('perception_0', { rules: [cue], visual: [
    { source: randomUUID(), observations: [render] },
    { source: `${randomUUID()}:1`, observations: [motion] },
  ] });
  const safe = record('planner_0', { title: render });
  assert.deepEqual(checkpoint(db, task.id, 'planner_0', safe.input, () => true).value.data, { title: render });
  assert.throws(() => record('code_0', { modules: [{ code: `// ${cue.toUpperCase()}` }] }), { code: 'CHECKPOINT_INVALID' });

  // Simulate a pre-check checkpoint with matching trace evidence. Recovery must still reject it.
  const payload = JSON.stringify({ data: { title: motion } });
  const digest = sha256(payload);
  db.prepare("UPDATE generation_checkpoints SET payload=?,output_sha=? WHERE task_id=? AND stage='planner_0'")
    .run(payload, digest, task.id);
  db.prepare('UPDATE trace_events SET output_sha=? WHERE id=?').run(digest, safe.event);
  assert.throws(() => checkpoint(db, task.id, 'planner_0', safe.input, () => true), { code: 'CHECKPOINT_INVALID' });
  assert.ok(db.prepare('SELECT details FROM trace_events WHERE task_id=?').all(task.id).every(({ details }) => details === null));
});
