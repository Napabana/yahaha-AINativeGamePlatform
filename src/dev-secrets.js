import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const local = join(project, '.local');
const target = join(local, 'g1-secrets');
const names = ['s3-root.env', 's3-app.env', 'manifest.env'];
const hex = (bytes) => randomBytes(bytes).toString('hex');

function assertIgnored(path) {
  const checkout = project.replaceAll('\\', '/').replace(/\/$/, '');
  const result = spawnSync('git', ['-c', `safe.directory=${checkout}`, 'check-ignore', '-q', '--', path], { cwd: project, stdio: 'ignore' });
  if (result.status !== 0) throw new Error('Git must ignore the local configuration files');
}

function alreadyInitialized() {
  let directory;
  try {
    directory = statSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (!directory.isDirectory()) throw new Error('Invalid configuration directory');
  for (const name of names) {
    const path = join(target, name);
    assertIgnored(path);
    const file = statSync(path);
    if (!file.isFile() || file.size === 0) throw new Error('Incomplete configuration');
  }
  return true;
}

function initialize() {
  if (alreadyInitialized()) return;
  mkdirSync(local, { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(join(local, 'g1-secrets-tmp-'));
  try {
    writeFileSync(join(temporary, '.gitignore'), '/*\n', { flag: 'wx', mode: 0o600 });
    const settings = [
      `MINIO_ROOT_USER=yhroot${hex(6)}\nMINIO_ROOT_PASSWORD=${hex(32)}\n`,
      `S3_ACCESS_KEY_ID=yhapp${hex(6)}\nS3_SECRET_ACCESS_KEY=${hex(20)}\n`,
      `MANIFEST_HMAC_KEY=${hex(32)}\n`,
    ];
    for (const [index, name] of names.entries()) {
      const path = join(temporary, name);
      assertIgnored(path);
      writeFileSync(path, settings[index], { flag: 'wx', mode: 0o600 });
    }
    try {
      renameSync(temporary, target);
    } catch (error) {
      if (!alreadyInitialized()) throw error;
    }
    alreadyInitialized();
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

try {
  initialize();
  console.log('Local development configuration is available in .local/g1-secrets.');
} catch {
  console.error('Cannot initialize .local/g1-secrets. Check directory permissions, Git ignore rules and configuration completeness.');
  process.exitCode = 1;
}
