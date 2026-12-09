import { readFile } from 'node:fs/promises';
import { hashPassword } from '../../src/auth.js';
import { openDatabase } from '../../src/db.js';
import { iso, transaction } from '../../src/http.js';
import { reviewerGames } from './seed-coastal-post.mjs';

// Public credentials for the explicitly enabled local interview installation.
const accounts = [
  ['16cadb4a-ccab-4142-baf9-d18570d65c7a', 'creator@example.test', '演示创作者', 'Creator-Local-2026!'],
  ['302ac370-8e54-44f7-9557-b34f46735f2f', 'player@example.test', '演示玩家', 'Player-Local-2026!'],
  ['51b9b26a-1943-4862-9734-50b419f8a472', 'admin@example.test', '演示管理员', 'Admin-Local-2026!'],
];
const fixtureOwner = '597b7ee6-8e13-4dea-a7a5-029168c898ae';
const db = openDatabase(process.env.SQLITE_PATH);
try {
  const games = await Promise.all(reviewerGames.map(async slug =>
    JSON.parse(await readFile(new URL('./fixtures/' + slug + '/public-version.json', import.meta.url), 'utf8'))));
  const passwords = await Promise.all(accounts.map(account => hashPassword(account[3])));
  transaction(db, () => {
    const otherAdmin = db.prepare('SELECT 1 FROM operators WHERE user_id <> ?').get(accounts[2][0]);
    if (otherAdmin) throw new Error('Use a dedicated local reviewer installation');
    for (const game of games) {
      const row = db.prepare('SELECT owner_id, current_version_id FROM games WHERE id=?').get(game.gameId);
      if (![fixtureOwner, accounts[0][0]].includes(row?.owner_id) || row.current_version_id !== game.versionId)
        throw new Error('Expected the three unchanged reviewer fixtures');
    }
    for (const [i, [id,email,name]] of accounts.entries()) {
      const matches = db.prepare('SELECT id,email FROM users WHERE id=? OR email=?').all(id,email);
      if (matches.length && (matches.length !== 1 || matches[0].id !== id || matches[0].email !== email))
        throw new Error('Demo account collision');
      if (!matches.length) db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run(id,email,name,passwords[i],iso());
    }
    db.prepare('INSERT OR IGNORE INTO operators VALUES (?,?)').run(accounts[2][0],iso());
    for (const game of games) {
      db.prepare('UPDATE games SET owner_id=? WHERE id=? AND owner_id=?').run(accounts[0][0],game.gameId,fixtureOwner);
    }
  });
  console.log('Local reviewer creator, player and administrator are ready.');
} finally {
  db.close();
}

