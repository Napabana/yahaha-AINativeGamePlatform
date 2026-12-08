import { ApiError, fields, invalid, iso, notFound, transaction } from './http.js';
import { idempotency, parseText } from './game-lifecycle.js';
import { bundlePath } from './bundles.js';
import { metadata, schemaIssue, uuid } from './web/scene-contract.js';
import { privateResultAllowed } from './create-output-privacy.js';
import { trace } from './trace.js';

const base = '/api/v1/admin';
const roles = { creator: 'o.user_id IS NULL', admin: 'o.user_id IS NOT NULL' };
const state = `CASE WHEN l.archived_at IS NOT NULL THEN 'archived' WHEN h.game_id IS NOT NULL THEN 'taken_down'
  WHEN g.current_version_id IN (SELECT version_id FROM admin_restricted_versions) THEN 'quarantined' ELSE g.status END`;
const updated = `max(coalesce(u.updated_at,''),coalesce(g.published_at,''),coalesce(l.archived_at,''),
  coalesce((SELECT max(created_at) FROM game_versions WHERE game_id=g.id),''))`;
const gameRows = `FROM games g JOIN users a ON a.id=g.owner_id LEFT JOIN game_lifecycle l ON l.game_id=g.id
  LEFT JOIN admin_game_holds h ON h.game_id=g.id LEFT JOIN admin_updates u ON u.game_id=g.id`;
const gameFields = `g.id,g.owner_id,g.title,g.description,g.tags_json,g.current_version_id,g.status AS underlying_status,
  a.display_name AS author,${state} AS status,${updated} AS updated_at`;
const parseId = (id) => { if (typeof id !== 'string' || !uuid.test(id)) throw invalid(); return id; };
const integer = (n, max) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max;
const conflict = () => new ApiError(409, 'ADMIN_STATE_CHANGED', 'Refresh the record before applying this change.');
export const restricted = () => new ApiError(409, 'MODERATION_RESTRICTED', 'This game or version is restricted.');
const quotaExceeded = () => new ApiError(429, 'USER_QUOTA', 'The account has reached its configured limit.');

export function appendAudit(db, { actor = null, action, target, reason, before = null, after = null }) {
  db.prepare(`INSERT INTO admin_audit(actor_id,action,target_id,reason,before_json,after_json,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(actor, action, target, reason, JSON.stringify(before), JSON.stringify(after), iso());
}

export function admitGeneration(db, owner, { retry = false } = {}) {
  const policy = db.prepare('SELECT daily_tasks FROM admin_user_policy WHERE user_id=?').get(owner);
  if (!policy) return;
  const since = iso().slice(0, 10);
  const { n } = db.prepare(`SELECT count(*) AS n FROM trace_events WHERE phase IN ('task_created','manual_retry') AND started_at>=?
    AND task_id IN (SELECT id FROM generation_tasks WHERE owner_id=?)`).get(since, owner);
  if (n >= policy.daily_tasks || (retry && policy.daily_tasks === 0)) throw quotaExceeded();
}

function range(query) {
  const end = new Date(query.to || Date.now());
  const start = new Date(query.from || end.valueOf() - 7 * 86_400_000);
  if (![query.from, query.to].every((value) => value === undefined || /^\d{4}-\d\d-\d\d$/.test(value)) ||
      !Number.isFinite(+end) || !Number.isFinite(+start) || +start >= +end || +end - +start > 366 * 86_400_000) throw invalid('Choose a valid date range up to 366 days.');
  return [start.toISOString(), end.toISOString()];
}

function list(db, query, { select, from, conditions, values, columns, defaultSort }) {
  const { page = '1', sort = defaultSort, direction = 'desc' } = query;
  if (!/^\d{1,4}$/.test(page) || Number(page) < 1 || !Object.hasOwn(columns, sort) || !['asc','desc'].includes(direction)) throw invalid();
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const order = columns[sort];
  const pageSize = 20;
  const { n: total } = db.prepare(`SELECT count(*) AS n ${from} ${where}`).get(...values);
  const items = db.prepare(`${select} ${from} ${where} ORDER BY ${order} ${direction},1 ${direction} LIMIT ? OFFSET ?`)
    .all(...values, pageSize, (Number(page) - 1) * pageSize);
  return { items, page: Number(page), pageSize, total };
}

function filters(q) {
  const conditions = [], values = [];
  return { conditions, values, add(sql, value) { conditions.push(sql); if (value !== undefined) values.push(value); },
    search(column, key) { if (q[key]) this.add(`instr(lower(${column}),lower(?))>0`, parseText(q[key], 1, 254)); } };
}

function editMetadata(db, row, body, target) {
  const { title, description, tags } = body;
  const next = { title, description, tags };
  if (Object.keys(metadata).some((key) => schemaIssue(metadata[key], next[key])) || new Set(tags).size !== tags.length) throw invalid('Check title, description and tags.');
  if (target?.source_task_id && !privateResultAllowed(db, target.source_task_id, 'plan', next)) throw invalid('Metadata contains private reference content.');
  const tagsJSON = JSON.stringify(tags);
  if (target) db.prepare(`INSERT INTO admin_version_metadata VALUES (?,?,?,?) ON CONFLICT(version_id) DO UPDATE SET
    title=excluded.title,description=excluded.description,tags_json=excluded.tags_json`).run(target.version_id, title, description, tagsJSON);
  if (!target || row.current_version_id === target.version_id) db.prepare('UPDATE games SET title=?,description=?,tags_json=? WHERE id=?')
    .run(title, description, tagsJSON, row.id);
  return next;
}

export function registerAdminConsole(app, { db, origin, operatorRead, bundle }) {
  const read = { onRequest: operatorRead };
  const write = { onRequest: [...operatorRead, origin], bodyLimit: 8192 };
  const game = db.prepare(`SELECT ${gameFields} ${gameRows} WHERE g.id=?`);
  const version = db.prepare('SELECT * FROM game_version_details WHERE game_id=? AND version_id=?');
  const published = db.prepare('SELECT version_id FROM public_game_versions WHERE game_id=?');
  const holds = db.prepare('SELECT 1 FROM admin_version_holds WHERE version_id=?');
  const touch = db.prepare(`INSERT INTO admin_updates VALUES (?,?) ON CONFLICT(game_id) DO UPDATE SET updated_at=excluded.updated_at`);
  function scoped(params) {
    const row = game.get(parseId(params.gameId));
    const target = row && params.versionId && version.get(row.id, parseId(params.versionId));
    if (!row || (params.versionId && !target)) throw notFound();
    return { row, target };
  }
  async function verify(row, target) {
    if (!bundle || !target) throw restricted();
    await bundle.verifyPublish(row.id, target.version_id, AbortSignal.timeout(18_000));
  }
  const auditRevision = (id) => db.prepare('SELECT coalesce(max(id),0) AS revision FROM admin_audit WHERE target_id=?').get(id).revision;
  const card = (row) => ({ ...row, tags: JSON.parse(row.tags_json), cover: row.current_version_id ?
    `${base}/games/${row.id}/versions/${row.current_version_id}/cover` : null });
  app.get(`${base}/overview`, read, async ({ query }) => {
    const [from, to] = range(query);
    const { plays, collected } = db.prepare(`SELECT count(*) FILTER(WHERE phase='game_start') AS plays,count(*) AS collected FROM trace_events
      WHERE role='public-player' AND started_at>=? AND started_at<?`).get(from,to);
    return { users: db.prepare('SELECT count(*) AS n FROM users').get().n,
      published: db.prepare('SELECT count(*) AS n FROM public_game_versions').get().n,
      plays: collected ? plays : null, failed: db.prepare(`SELECT count(*) AS n FROM generation_tasks WHERE status='failed'
        AND finished_at>=? AND finished_at<?`).get(from,to).n, from, to };
  });
  app.get(`${base}/users`, read, async ({ query: q }) => {
    const f = filters(q);
    if (q.q) { const term = parseText(q.q, 1, 254); f.add('(instr(lower(a.display_name),lower(?))>0 OR instr(lower(a.email),lower(?))>0)', term); f.values.push(term); }
    if (q.role) { if (!Object.hasOwn(roles, q.role)) throw invalid(); f.add(roles[q.role]); }
    return list(db, q, { ...f, select: `SELECT a.id,a.display_name,a.email,a.created_at,CASE WHEN o.user_id IS NULL THEN 'creator' ELSE 'admin' END AS role,
      (SELECT count(*) FROM games WHERE owner_id=a.id) AS works`, from: 'FROM users a LEFT JOIN operators o ON o.user_id=a.id',
    columns: { name: 'a.display_name COLLATE NOCASE', email: 'a.email', role: 'role', created: 'a.created_at', works: 'works' }, defaultSort: 'created' });
  });
  app.get(`${base}/users/:id`, read, async ({ params }) => {
    const id = parseId(params.id);
    const row = db.prepare('SELECT id,email,display_name,created_at FROM users WHERE id=?').get(id);
    if (!row) throw notFound();
    return { ...row, policy: db.prepare('SELECT upload_bytes,daily_tasks,review_required FROM admin_user_policy WHERE user_id=?').get(id) ?? null };
  });
  app.get(`${base}/games`, read, async ({ query: q }) => {
    const f = filters(q);
    f.search('g.title','q'); f.search('a.display_name','author');
    if (q.owner) f.add('g.owner_id=?', parseId(q.owner));
    if (q.status) f.add(`(${state})=?`, q.status);
    const result = list(db, q, { ...f, select: `SELECT ${gameFields}`, from: gameRows,
      columns: { title: 'g.title COLLATE NOCASE', author: 'a.display_name COLLATE NOCASE', status: 'status', updated: 'updated_at' }, defaultSort: 'updated' });
    return { ...result, items: result.items.map(card) };
  });
  app.get(`${base}/games/:gameId`, read, async ({ params, query }) => {
    const { row } = scoped(params);
    const versions = list(db, query, { select: `SELECT v.*,EXISTS(SELECT 1 FROM admin_version_holds WHERE version_id=v.version_id) AS quarantined,
      EXISTS(SELECT 1 FROM admin_restricted_versions WHERE version_id=v.version_id) AS restricted`, from: 'FROM game_version_details v',
    conditions: ['v.game_id=?'], values: [row.id], columns: { version: 'v.version_no' }, defaultSort: 'version' });
    const live = published.get(row.id);
    return { ...card(row), versions, live: Boolean(live), play: live ? `/play/${row.id}` : null,
      descriptor: live ? `/api/v1/games/${row.id}/play` : null };
  });
  app.get(`${base}/games/:gameId/versions/:versionId/objects`, read, async ({ params }) => {
    const { row, target } = scoped(params);
    const items = db.prepare(`SELECT path,size,mime_type,sha256 FROM bundle_artifacts WHERE version_id=? ORDER BY path LIMIT 100`)
      .all(target.version_id).filter(({ path }) => bundlePath(path, true)).map((item) => ({ ...item, private: !bundlePath(item.path, false) }));
    return { items, gameId: row.id, version: target, quarantined: Boolean(holds.get(target.version_id)) };
  });
  app.get(`${base}/games/:gameId/versions/:versionId/cover`, read, async ({ params }, reply) => {
    const { row, target } = scoped(params);
    if (!bundle) throw notFound();
    const signal = AbortSignal.timeout(5000);
    const { value } = await bundle.manifest(row.id,target.version_id,signal);
    return reply.type('image/png').send(await bundle.file(target.version_id,value.files.find((item) => item.path === 'assets/cover.png'),signal));
  });
  app.get(`${base}/runtime`, read, async ({ query: q }) => {
    const [from,to] = range(q);
    const gameId = q.game ? parseId(q.game) : null;
    const versionId = q.version ? parseId(q.version) : null;
    const filters = ['(? IS NULL OR v.game_id=?)', '(? IS NULL OR v.version_id=?)'];
    const values = [gameId, gameId, versionId, versionId];
    if (q.failures === '1') { filters.push("e.phase='load_failed'"); }
    const fromClause = `FROM game_version_details v JOIN games g ON g.id=v.game_id LEFT JOIN trace_events e ON e.game_id=v.game_id AND e.version_id=v.version_id
      AND e.role='public-player' AND e.started_at>=? AND e.started_at<?`;
    const source = q.failures === '1'
      ? `SELECT e.id,e.game_id,e.version_id,e.session_id,e.started_at,e.code,g.title ${fromClause} WHERE ${filters.join(' AND ')}`
      : `SELECT v.version_id,v.game_id,v.version_no,v.source_task_id,g.title,
      CASE WHEN count(e.id)>0 THEN count(*) FILTER(WHERE e.phase='game_start') END AS plays,
      CASE WHEN count(e.id)>0 THEN count(*) FILTER(WHERE e.phase='load_success') END AS loaded,
      CASE WHEN count(e.id)>0 THEN count(*) FILTER(WHERE e.phase='load_failed') END AS failed,
      max(e.started_at) FILTER(WHERE e.phase='load_failed') AS last_error
      ${fromClause} WHERE ${filters.join(' AND ')} GROUP BY v.version_id`;
    const columns = q.failures === '1' ? { recent: 'started_at', game: 'title' } : { recent: 'last_error', game: 'title', plays: 'plays', failed: 'failed' };
    return { ...list(db, q, { select: 'SELECT *', from: `FROM (${source})`, conditions: [], values: [from,to,...values], columns, defaultSort: 'recent' }), from, to };
  });
  app.get(`${base}/tasks`, read, async ({ query: q }) => {
    const f = filters(q);
    if (q.owner) f.add('t.owner_id=?', parseId(q.owner));
    if (q.status) f.add('t.status=?', q.status);
    if (q.code) f.add('t.error_code=?', parseText(q.code,1,64));
    if (q.game) { f.add('(t.id IN (SELECT source_task_id FROM game_version_details WHERE game_id=?) OR t.id IN (SELECT task_id FROM game_derivations WHERE source_game_id=?))', parseId(q.game)); f.values.push(q.game); }
    if (q.from || q.to) { const [from,to] = range(q); f.add('t.finished_at>=?',from); f.add('t.finished_at<?',to); }
    return list(db, q, { ...f, select: `SELECT t.id,t.status,coalesce(t.v2_run,t.attempt) AS attempt,t.error_code,t.created_at,t.finished_at,a.display_name AS author,
      (SELECT state FROM moderation_cases WHERE task_id=t.id AND kind='input') AS review_state`,
    from: 'FROM generation_tasks t JOIN users a ON a.id=t.owner_id', columns: { created: 't.created_at', status: 't.status', attempt: 'attempt' }, defaultSort: 'created' });
  });
  app.get(`${base}/moderation`, read, async ({ query: q }) => {
    const f = filters(q);
    if (q.state !== 'all') f.add('c.state=?', q.state || 'pending');
    return list(db,q,{ ...f, select: `SELECT c.id,c.task_id,c.version_id,c.kind,c.state,c.code,c.created_at,v.game_id`,
      from: 'FROM moderation_cases c LEFT JOIN game_versions v ON v.id=c.version_id', columns: { created:'c.created_at',state:'c.state' }, defaultSort:'created' });
  });
  app.get(`${base}/moderation/:caseId`, read, async ({ params }, reply) => {
    const row = db.prepare('SELECT * FROM moderation_cases WHERE id=?').get(params.caseId);
    if (!row) throw notFound();
    const input = row.kind === 'input' ? db.prepare('SELECT prompt,owner_id FROM generation_tasks WHERE id=?').get(row.task_id) : null;
    const files = (table) => db.prepare(`SELECT artifact_id,usage FROM ${table} WHERE task_id=? ORDER BY artifact_id`).all(row.task_id);
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox; frame-ancestors 'none'");
    return { ...row, input, assets: input ? files('task_assets') : [], references: input ? files('task_references') : [] };
  });
  app.get(`${base}/audit`, read, async ({ query: q }) => {
    const f = filters(q);
    if (q.target) f.add('a.target_id=?', parseText(q.target,1,36));
    return list(db,q,{ ...f, select: `SELECT a.*,u.display_name AS actor`, from: 'FROM admin_audit a LEFT JOIN users u ON u.id=a.actor_id',
      columns: { recent:'a.id', action:'a.action' }, defaultSort:'recent' });
  });

  function command(request, operation, names, execute, prepare = null) {
    fields(request.body, ['reason',...names]);
    const reason = parseText(request.body.reason, 3, 240);
    const key = idempotency(db, request, `admin-${operation}`, { target: request.params, body: request.body });
    const previous = key.replay();
    if (previous) return previous.body;
    const run = (prepared) => transaction(db, () => {
      const replay = key.replay();
      if (replay) return replay.body;
      // Async storage verification can outlive the request's initial authorization.
      if (!db.prepare('SELECT 1 FROM operators WHERE user_id=?').get(request.user.id)) throw new ApiError(403,'OPERATOR_REQUIRED','An operator account is required.');
      const change = execute(prepared);
      appendAudit(db,{ actor: request.user.id, action: operation, reason, ...change });
      if (change.gameId) {
        touch.run(change.gameId,iso());
        trace(db,{ phase:operation.replaceAll('-','_'),role:'operator',status:'succeeded',gameId:change.gameId,versionId:change.versionId,
          requestId:request.id,actorId:request.user.id,details:{ auditId:auditRevision(change.target) } });
      }
      return key.store(200,{ ok:true, ...change.response }).body;
    });
    return prepare ? prepare().then(run) : run();
  }
  for (const action of ['takedown','restore']) {
    app.post(`${base}/games/:gameId/${action}`, write, (req) => command(req, action, [], (checked) => {
      const { row } = scoped(req.params);
      const held = Boolean(db.prepare('SELECT 1 FROM admin_game_holds WHERE game_id=?').get(row.id));
      if (action === 'restore') {
        if (!held || !checked || row.current_version_id !== checked.id || auditRevision(row.id) !== checked.revision || row.status === 'archived' ||
          db.prepare('SELECT 1 FROM admin_restricted_versions WHERE version_id=?').get(checked.id)) throw conflict();
        db.prepare('DELETE FROM admin_game_holds WHERE game_id=?').run(row.id);
      } else {
        if (held || row.underlying_status !== 'published') throw conflict();
        db.prepare('INSERT INTO admin_game_holds VALUES (?,?)').run(row.id,iso());
      }
      return { target:row.id, gameId:row.id, versionId:row.current_version_id, before:{ held }, after:{ held:!held, versionId:row.current_version_id } };
    }, action === 'restore' ? async () => {
      const { row } = scoped(req.params);
      const id = row.current_version_id, revision = auditRevision(row.id);
      await verify(row,id ? version.get(row.id,id) : null);
      return { id, revision };
    } : null));
  }
  const versionRoute = `${base}/games/:gameId/versions/:versionId`;
  for (const action of ['quarantine','release','verify']) {
    app.post(`${versionRoute}/${action}`, write, (req) => command(req, action, [], (checked) => {
      const { row,target } = scoped(req.params);
      const id = target.version_id;
      const held = Boolean(holds.get(id));
      if (checked && checked.revision !== auditRevision(id)) throw conflict();
      if (action === 'release') {
        if (!held || !checked?.ok || db.prepare("SELECT 1 FROM moderation_cases WHERE version_id=? AND state<>'approved'").get(id)) throw conflict();
        db.prepare('DELETE FROM admin_version_holds WHERE version_id=?').run(id);
      }
      if (action === 'quarantine' || checked?.ok === false) {
        db.prepare('INSERT OR IGNORE INTO admin_version_holds VALUES (?,?)').run(id,iso());
        if (checked?.ok === false) db.prepare(`INSERT OR IGNORE INTO moderation_cases(task_id,version_id,kind,state,code,created_at)
          VALUES (?,?,'integrity','pending',?,?)`).run(target.source_task_id,id,checked.code,iso());
      }
      const result = { quarantined:Boolean(holds.get(id)), verified:checked?.ok ?? null, code:checked?.code ?? null };
      return { target:id,gameId:row.id,versionId:id,before:{ quarantined:held },after:result,response:result };
    }, action === 'quarantine' ? null : async () => {
      const { row,target } = scoped(req.params);
      const revision = auditRevision(target.version_id);
      try { await verify(row,target); return { revision,ok:true }; }
      catch (error) {
        if (action === 'release' || !['ARTIFACT_INTEGRITY','ARTIFACT_UNAVAILABLE'].includes(error.code)) throw error;
        return { revision,ok:false,code:error.code };
      }
    }));
  }
  for (const route of [`${base}/games/:gameId`,versionRoute]) {
    app.post(`${route}/metadata`, write, (req) => command(req,'metadata',['title','description','tags'],() => {
      const { row,target } = scoped(req.params);
      const from = target ?? row;
      const current = target ?? (row.current_version_id ? version.get(row.id,row.current_version_id) : null);
      const after = editMetadata(db,row,req.body,current);
      return { target:target?.version_id ?? row.id,gameId:row.id,versionId:current?.version_id,
        before:{ title:from.title,description:from.description,tags:JSON.parse(from.tags_json) },after };
    }));
  }
  app.post(`${base}/users/:id/policy`, write, (req) => command(req,'user-policy',['uploadBytes','dailyTasks','reviewRequired'],() => {
    const target = parseId(req.params.id);
    if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(target)) throw notFound();
    const { uploadBytes,dailyTasks,reviewRequired } = req.body;
    if (!integer(uploadBytes,104857600) || !integer(dailyTasks,100) || typeof reviewRequired !== 'boolean') throw invalid();
    const before = db.prepare('SELECT upload_bytes,daily_tasks,review_required FROM admin_user_policy WHERE user_id=?').get(target);
    db.prepare(`INSERT INTO admin_user_policy VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
      upload_bytes=excluded.upload_bytes,daily_tasks=excluded.daily_tasks,review_required=excluded.review_required`).run(target,uploadBytes,dailyTasks,Number(reviewRequired));
    return { target,before,after:{ uploadBytes,dailyTasks,reviewRequired } };
  }));
  app.post(`${base}/moderation/:caseId/resolve`, write, (req) => {
    const find = () => db.prepare('SELECT * FROM moderation_cases WHERE id=?').get(req.params.caseId);
    return command(req,'moderation-resolution',['decision'],() => {
      const row = find();
      if (!row) throw notFound();
      if (!['pending','rejected'].includes(row.state) || row.state === req.body.decision) throw conflict();
      const decision = req.body.decision;
      if (!['approved','rejected'].includes(decision)) throw invalid();
      const target = row.task_id ?? row.version_id;
      let gameId;
      if (row.kind === 'input') {
        const task = db.prepare('SELECT owner_id,status,error_code FROM generation_tasks WHERE id=?').get(row.task_id);
        if (task?.status !== 'failed' || !['MODERATION_PENDING','MODERATION_REJECTED'].includes(task.error_code)) throw conflict();
        if (decision === 'approved') {
          const active = db.prepare("SELECT owner_id FROM generation_tasks WHERE status IN ('pending','running') LIMIT 10").all();
          if (active.length >= 10 || active.some((item) => item.owner_id === task.owner_id)) throw quotaExceeded();
          const now = iso();
          db.prepare("UPDATE generation_tasks SET status='pending',created_at=?,updated_at=?,finished_at=NULL,error_code=NULL,error_message=NULL WHERE id=?").run(now,now,row.task_id);
        } else db.prepare("UPDATE generation_tasks SET error_code='MODERATION_REJECTED',error_message='Input did not pass review.',finished_at=?,updated_at=? WHERE id=?").run(iso(),iso(),row.task_id);
        trace(db,{ taskId:row.task_id,actorId:req.user.id,phase:'moderation_resolution',role:'operator',status:'succeeded',details:{ caseId:row.id,decision } });
      } else {
        gameId = db.prepare('SELECT game_id FROM game_versions WHERE id=?').get(row.version_id).game_id;
      }
      db.prepare('UPDATE moderation_cases SET state=? WHERE id=?').run(decision,row.id);
      return { target,gameId,versionId:row.version_id,before:{ state:row.state },after:{ state:decision,caseId:row.id } };
    }, req.body?.decision === 'approved' && find()?.version_id ? async () => {
      const item = find();
      const v = db.prepare('SELECT * FROM game_version_details WHERE version_id=?').get(item.version_id);
      await verify(game.get(v.game_id),v);
    } : null);
  });
}
