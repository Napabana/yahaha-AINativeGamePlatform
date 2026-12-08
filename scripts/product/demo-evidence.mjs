import { DatabaseSync } from 'node:sqlite';
import { bundles } from '../../src/bundles.js';
import { loadConfig } from '../../src/config.js';
import { openStorage } from '../../src/storage.js';
import { spriteReferences, uuid, validateScene } from '../../src/web/scene-contract.js';
import { demos } from './demo-scenes.mjs';

const [gameId, expectedVersionId, extra] = process.argv.slice(2);
let db;
let storage;
let stage = 'arguments';
try {
  if (!uuid.test(gameId) || (expectedVersionId !== undefined && !uuid.test(expectedVersionId)) || extra !== undefined) {
    throw new Error('Specify a game UUID and optionally the observed version UUID');
  }
  stage = 'configuration';
  const config = loadConfig();
  stage = 'SQLite';
  db = new DatabaseSync(config.sqlitePath, { readOnly: true });
  db.exec('PRAGMA busy_timeout=1000');
  const row = db.prepare(`SELECT g.id AS gameId,g.owner_id AS ownerId,g.source_task_id AS taskId,
      v.id AS versionId,g.published_at AS publishedAt,p.published_by AS publishedBy,t.status AS taskStatus,t.attempt
    FROM games g JOIN game_versions v ON v.id=g.current_version_id AND v.game_id=g.id
    JOIN publish_records p ON p.game_id=g.id AND p.version_id=v.id AND p.published_at=g.published_at
    LEFT JOIN generation_tasks t ON t.id=g.source_task_id AND t.owner_id=g.owner_id
    WHERE g.id=? AND g.status='published' AND v.status='published'`).get(gameId);
  if (!row || row.ownerId !== row.publishedBy) throw new Error('No matching publication');
  if (expectedVersionId && row.versionId !== expectedVersionId) {
    stage = 'version mismatch';
    throw new Error('Observed version is not the current publication');
  }
  const source = row.taskId ? 'create' : 'handmade';
  if (source === 'handmade' && !demos.some((demo) => demo.gameId === gameId && demo.versionId === row.versionId)) {
    throw new Error('Unknown handmade source');
  }
  const output = { ...row, source };
  if (row.taskId) {
    stage = 'generation provenance';
    if (row.taskStatus !== 'succeeded') throw new Error('Source task did not succeed');
    output.steps = db.prepare(`SELECT run_attempt AS attempt,seq,role,status,started_at AS startedAt,finished_at AS finishedAt,
      error_code AS errorCode,
      CASE WHEN role IN ('planner','generator','repair') THEN json_extract(output_json,'$.stats.responseId') END AS responseId,
      CASE WHEN role IN ('planner','generator','repair') THEN json_extract(output_json,'$.stats.inputTokens') END AS inputTokens,
      CASE WHEN role IN ('planner','generator','repair') THEN json_extract(output_json,'$.stats.outputTokens') END AS outputTokens,
      CASE WHEN role IN ('planner','generator','repair') THEN json_extract(output_json,'$.stats.totalTokens') END AS totalTokens
      FROM agent_steps WHERE task_id=? ORDER BY run_attempt,seq`).all(row.taskId).map((step) => ({ ...step,
      durationMs: step.finishedAt === null ? null : Date.parse(step.finishedAt) - Date.parse(step.startedAt) }));
    const latest = output.steps.filter((step) => step.attempt === row.attempt && step.status === 'succeeded');
    const required = ['planner', 'generator', 'validator', 'artifact'];
    if (required.some((role) => !latest.some((step) => step.role === role))) throw new Error('Missing successful generation steps');
    const responses = latest.filter(({ role }) => ['planner', 'generator', 'repair'].includes(role)).map(({ responseId }) => responseId);
    if (responses.some((id) => !id) || new Set(responses).size !== responses.length) throw new Error('Missing or repeated model response IDs');
    output.uploads = db.prepare(`SELECT a.id AS artifactId,a.size,a.sha256
      FROM task_assets ta JOIN artifacts a ON a.id=ta.artifact_id AND a.owner_id=ta.owner_id
      WHERE ta.task_id=? ORDER BY a.id`).all(row.taskId);
  }
  stage = 'S3 verification';
  storage = openStorage(config.storage);
  const bundle = bundles({ ...config, db, storage });
  const files = db.prepare(`SELECT path,bucket,storage_key AS objectKey,mime_type AS mimeType,size,sha256
    FROM bundle_artifacts WHERE version_id=? ORDER BY path`).all(row.versionId);
  if (files.some((file) => file.bucket !== storage.bucket || file.objectKey !== `bundles/${gameId}/${row.versionId}/${file.path}`)) {
    throw new Error('Unexpected bundle index');
  }
  const signal = AbortSignal.timeout(30_000);
  const { value } = await bundle.manifest(gameId, row.versionId, signal);
  if (files.length !== value.files.length + 1) throw new Error('Bundle index and manifest differ');
  let scene;
  for (const file of value.files) {
    const bytes = await bundle.file(row.versionId, file, signal);
    if (file.path === value.entry) scene = JSON.parse(bytes.toString('utf8'));
  }
  stage = 'scene and asset provenance';
  const spriteFiles = value.files.filter(({ path }) => path !== value.entry && path !== value.cover);
  if (validateScene(scene, spriteFiles.map(({ path }) => path))) throw new Error('Invalid published scene');
  const usedSprites = new Set(spriteReferences(scene));
  if (output.uploads) {
    for (const upload of output.uploads) {
      const path = `assets/${upload.artifactId}.png`;
      if (!usedSprites.has(path) || !spriteFiles.some((file) => file.path === path && file.size === upload.size && file.sha256 === upload.sha256)) {
        throw new Error('Upload is not bound to its published version');
      }
      upload.bundlePath = path;
    }
  }
  console.log(JSON.stringify({ ...output, rules: scene.rules, verifiedObjects: files }));
} catch {
  console.error(JSON.stringify({ event: 'demo_evidence_failed', stage }));
  process.exitCode = 1;
} finally {
  storage?.close();
  db?.close();
}
