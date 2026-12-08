import { openDatabase, migrate } from '../../src/db.js';
import { iso, transaction } from '../../src/http.js';
import { revokeOperator } from '../../src/operator-accounts.js';

const [action,email,...words] = process.argv.slice(2);
const reason = words.join(' ').trim();
if (!['bootstrap','grant','revoke'].includes(action) || !email || reason.length < 3 || reason.length > 240 || !process.env.SQLITE_PATH) {
  console.error('Usage: node scripts/product/operator.mjs bootstrap|grant|revoke existing-account-email "reason" (SQLITE_PATH required)');
  process.exit(2);
}
const db = openDatabase(process.env.SQLITE_PATH);
try {
  migrate(db);
  const changed = transaction(db, () => {
    const user = db.prepare('SELECT id FROM users WHERE email=?').get(email.trim().toLowerCase());
    if (!user) throw new Error('Register the local account before changing its operator access.');
    if (action === 'bootstrap' && (db.prepare('SELECT 1 FROM operators LIMIT 1').get() ||
        db.prepare("SELECT 1 FROM admin_audit WHERE action IN ('local-cli-bootstrap','local-cli-grant') LIMIT 1").get())) {
      throw new Error('Initial operator setup has already been completed.');
    }
    const now = iso();
    const enabled = action !== 'revoke';
    const changed = enabled ? Boolean(db.prepare('INSERT OR IGNORE INTO operators VALUES (?,?)').run(user.id,now).changes) : revokeOperator(db, user.id);
    if (changed) db.prepare(`INSERT INTO admin_audit(actor_id,action,target_id,reason,before_json,after_json,created_at)
      VALUES (NULL,?,?,?,?,?,?)`).run(`local-cli-${action}`,user.id,reason,JSON.stringify({operator:!enabled}),JSON.stringify({operator:enabled,result:'ok'}),now);
    return changed;
  });
  console.log(changed ? action === 'revoke' ? 'Operator access revoked.' : 'Operator access granted.' : 'Operator access already matches the request.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally { db.close(); }
