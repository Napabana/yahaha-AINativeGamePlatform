import { randomBytes, randomUUID } from 'node:crypto';
import { appendAudit } from './admin-console.js';
import { hashPassword, normalizeEmail, validateNewCredentials } from './auth.js';
import { ApiError, fields, invalid, iso, sha256, transaction } from './http.js';
import { uuid } from './web/scene-contract.js';

const base = '/api/v1/admin/operators';
const minute = 60_000;
const unavailable = () => new ApiError(410, 'OPERATOR_INVITE_INVALID', 'This activation link is invalid, expired, or already used. Ask an administrator for a new link.');
const emailExists = () => new ApiError(409, 'EMAIL_EXISTS', 'This email is already registered. Use the existing account grant flow.');

// Call inside a write transaction. The CLI and web console share this invariant.
export function revokeOperator(db, userId) {
  if (!db.prepare('SELECT 1 FROM operators WHERE user_id=?').get(userId)) return false;
  if (!db.prepare('SELECT 1 FROM operators WHERE user_id<>? LIMIT 1').get(userId)) {
    throw new ApiError(409, 'LAST_OPERATOR', 'Add another active administrator before revoking the last one.');
  }
  db.prepare('DELETE FROM operators WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM operator_invites WHERE actor_id=?').run(userId);
  return true;
}

export function registerOperatorAccounts(app, { db, origin, operatorRead, limit }) {
  const byEmail = db.prepare('SELECT id FROM users WHERE email=?');
  const isOperator = db.prepare('SELECT 1 FROM operators WHERE user_id=?');
  const grant = db.prepare('INSERT INTO operators VALUES (?,?)');
  const findInvite = db.prepare('SELECT id,email,actor_id,expires_at FROM operator_invites WHERE token_hash=?');
  const deleteInvite = db.prepare('DELETE FROM operator_invites WHERE id=?');
  const roster = db.prepare(`SELECT u.id, u.email, u.display_name AS displayName
    FROM operators o JOIN users u ON u.id=o.user_id ORDER BY u.email,u.id`);
  const write = { onRequest: [origin, ...operatorRead], bodyLimit: 8192 };
  const audit = (actor, action, target, result, after) => appendAudit(db, {
    actor, action, target, reason: 'Administrator access', after: { ...after, result },
  });

  app.get(base, { onRequest: operatorRead }, async (request) => {
    if (!isOperator.get(request.user.id)) throw new ApiError(403, 'OPERATOR_REQUIRED', 'An operator account is required.');
    return { items: roster.all() };
  });

  function change(action, request, reply, target, details, apply) {
    const actor = request.user.id;
    const outcome = transaction(db, () => {
      let result;
      try {
        if (!isOperator.get(actor)) throw new ApiError(403, 'OPERATOR_REQUIRED', 'An operator account is required.');
        result = apply();
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        audit(actor, action, target.id, error.code, details);
        return { error };
      }
      audit(actor, action, target.id, 'ok', details);
      return { result };
    });
    if (outcome.error) throw outcome.error;
    return reply.code(action === 'operator-invite' ? 201 : 200).send(outcome.result);
  }

  function confirm(request, reply, field) {
    fields(request.body, [field, 'confirmed']);
    if (request.body.confirmed !== true) throw invalid();
    limit(reply, 'operator-accounts', request.user.id, 40, 10 * minute);
    return request.body[field];
  }

  app.post(`${base}/grant`, write, async (request, reply) => {
    const email = normalizeEmail(confirm(request, reply, 'email'));
    const target = { id: request.id };
    return change('operator-grant', request, reply, target, { email, operator: true }, () => {
      const user = byEmail.get(email);
      if (!user) throw new ApiError(404, 'OPERATOR_ACCOUNT_NOT_FOUND', 'No account matches that email. Use an invitation for a new account.');
      target.id = user.id;
      if (isOperator.get(user.id)) throw new ApiError(409, 'ALREADY_OPERATOR', 'This account is already an administrator.');
      grant.run(user.id, iso());
      return { ok: true };
    });
  });

  app.post(`${base}/revoke`, write, async (request, reply) => {
    const id = confirm(request, reply, 'userId');
    if (typeof id !== 'string' || !uuid.test(id)) throw invalid();
    return change('operator-revoke', request, reply, { id }, { operator: false }, () => {
      if (!revokeOperator(db, id)) throw new ApiError(409, 'OPERATOR_STATE_CHANGED', 'This account is no longer an active administrator.');
      return { ok: true, self: id === request.user.id };
    });
  });

  app.post(`${base}/invite`, write, async (request, reply) => {
    const email = normalizeEmail(confirm(request, reply, 'email'));
    const target = { id: randomUUID() };
    return change('operator-invite', request, reply, target, { email }, () => {
      const existing = byEmail.get(email);
      if (existing) {
        target.id = existing.id;
        throw emailExists();
      }
      const token = randomBytes(32).toString('base64url');
      const now = Date.now();
      const expiresAt = iso(now + 24 * 60 * minute);
      db.prepare('DELETE FROM operator_invites WHERE expires_at<=?').run(iso(now));
      db.prepare(`INSERT INTO operator_invites VALUES (?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET
        id=excluded.id,actor_id=excluded.actor_id,token_hash=excluded.token_hash,expires_at=excluded.expires_at`)
        .run(target.id, email, request.user.id, sha256(token), expiresAt);
      return { activationPath: `/auth/activate#${token}`, expiresAt };
    });
  });

  const activation = '/api/v1/auth/operator-activation';
  const activationWrite = { onRequest: origin, bodyLimit: 8192 };
  function lookup(request, reply) {
    limit(reply, 'operator-activation-ip', request.ip, 40, 10 * minute);
    const { token } = request.body;
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw unavailable();
    return sha256(token);
  }
  const live = (row) => row && row.expires_at > iso() && isOperator.get(row.actor_id);
  app.post(`${activation}/inspect`, activationWrite, async (request, reply) => {
    fields(request.body, ['token']);
    const row = findInvite.get(lookup(request, reply));
    if (!live(row)) throw unavailable();
    if (byEmail.get(row.email)) throw emailExists();
    return { email: row.email };
  });
  app.post(activation, activationWrite, async (request, reply) => {
    fields(request.body, ['token', 'password', 'displayName']);
    const hash = lookup(request, reply);
    const { password } = request.body;
    const displayName = validateNewCredentials(password, request.body.displayName);
    const finish = (passwordHash) => transaction(db, () => {
      const row = findInvite.get(hash);
      if (!row) return unavailable();
      const actor = row.actor_id;
      const reject = (error) => {
        deleteInvite.run(row.id);
        audit(actor, 'operator-activate', row.id, error.code, { email: row.email });
        return error;
      };
      if (!live(row)) return reject(unavailable());
      if (byEmail.get(row.email)) return reject(emailExists());
      if (!passwordHash) return null;
      const id = randomUUID();
      const now = iso();
      db.prepare('INSERT INTO users (id,email,display_name,password_hash,created_at) VALUES (?,?,?,?,?)')
        .run(id, row.email, displayName, passwordHash, now);
      grant.run(id, now);
      deleteInvite.run(row.id);
      audit(actor, 'operator-activate', id, 'ok', { invitationId: row.id, operator: true });
      return null;
    });
    // Check eligibility before deriving the password hash. Recheck inside the creation transaction.
    const rejection = finish(null);
    if (rejection) throw rejection;
    const result = finish(await hashPassword(password));
    if (result) throw result;
    return reply.code(201).send({ ok: true });
  });
}
