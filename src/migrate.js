import { migrate, openDatabase } from './db.js';

try {
  if (!process.env.SQLITE_PATH) throw new Error('SQLITE_PATH required');
  const db = openDatabase(process.env.SQLITE_PATH);
  try {
    console.log(`Migrations applied: ${migrate(db)}`);
  } finally {
    db.close();
  }
} catch {
  console.error('Database migration failed. Check the SQLite volume and migration history.');
  process.exitCode = 1;
}
