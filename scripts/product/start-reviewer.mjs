import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

export function startReviewer({ execute = spawnSync, log = console.log } = {}) {
  // Compose handles project .env interpolation, project selection and the key mount.
  const compose = ['compose', '--project-directory', root, '-f', 'compose.yaml'];
  function run(stage, command, args, quiet = false) {
    log(`[reviewer] ${stage}`);
    const result = execute(command, args, { cwd: root, stdio: quiet ? 'ignore' : 'inherit' });
    if (result.status !== 0) {
      const outcome = result.error?.code ?? (result.signal || `exit ${result.status}`);
      throw new Error(`${stage} failed (${outcome}).`);
    }
  }

  run('Initialize local storage and signing secrets', process.execPath, ['src/dev-secrets.js']);
  run('Validate Compose configuration', 'docker', [...compose, 'config', '--quiet'], true);
  run('Compose startup and health checks', 'docker', [...compose, 'up', '--build', '--wait', '--wait-timeout', '150']);
  run('Check app model configuration (local probe)', 'docker', [...compose, 'exec', '-T', 'app', 'node', 'src/probe.js', '8080', '/health/generation']);
  run('Install and verify three published games', 'docker', [...compose, 'exec', '-T', 'app', 'node', 'scripts/product/seed-reviewer.mjs']);
  log('[reviewer] Reviewer stack ready. Default Home http://localhost:8080/ · Runtime http://127.0.0.1:8081/');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { startReviewer(); }
  catch (error) {
    console.error(`[reviewer] ${error.message} Check Docker Compose, the project .env, and service health with docker compose ps --all.`);
    process.exitCode = 1;
  }
}

