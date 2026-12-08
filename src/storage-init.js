import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const policyName = 'yahaha-app';

async function waitForMinio(endpoint) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${endpoint}/minio/health/cluster`, { signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      // The server may still be starting.
    }
    await sleep(1000);
  }
  throw new Error('MinIO startup timeout');
}

let scratch;
let stage = 'configuration';
try {
  const {
    S3_ENDPOINT: endpoint, S3_BUCKET: bucket, MINIO_ROOT_USER: root,
    MINIO_ROOT_PASSWORD: password, S3_ACCESS_KEY_ID: appUser,
    S3_SECRET_ACCESS_KEY: appPassword,
  } = process.env;
  if (![endpoint, bucket, root, password, appUser, appPassword].every(Boolean) || root === appUser) {
    throw new Error('Invalid storage configuration');
  }
  const alias = new URL(endpoint);
  alias.username = root;
  alias.password = password;
  scratch = await mkdtemp(join(tmpdir(), 'yahaha-mc-'));
  const mc = (...args) => run('/usr/local/bin/mc', ['--config-dir', scratch, '--json', ...args], {
    env: { MC_HOST_yahaha: alias.href, MC_QUIET: '1', HOME: scratch },
    timeout: 10_000,
    killSignal: 'SIGKILL',
  });

  stage = 'waiting_for_minio';
  await waitForMinio(endpoint);
  stage = 'private_bucket';
  await mc('mb', '--ignore-existing', `yahaha/${bucket}`);
  await mc('anonymous', 'set', 'none', `yahaha/${bucket}`);

  stage = 'app_policy';
  const policyFile = join(scratch, 'policy.json');
  const bucketArn = `arn:aws:s3:::${bucket}`;
  await writeFile(policyFile, JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      { Effect: 'Allow', Action: ['s3:ListBucket'], Resource: [bucketArn] },
      {
        Effect: 'Allow',
        Action: ['s3:GetObject', 's3:PutObject'],
        Resource: [`${bucketArn}/uploads/*`, `${bucketArn}/bundles/*`],
      },
      {
        Effect: 'Deny',
        Action: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
        Resource: ['arn:aws:s3:::*/*'],
      },
    ],
  }), { mode: 0o600 });
  await mc('admin', 'policy', 'create', 'yahaha', policyName, policyFile);
  await mc('admin', 'user', 'add', 'yahaha', appUser, appPassword);

  stage = 'app_policy_attachment';
  async function hasOnlyAppPolicy() {
    const { stdout } = await mc('admin', 'user', 'info', 'yahaha', appUser);
    const { status, policyName: attached = '', memberOf } = JSON.parse(stdout);
    if (status !== 'success' || typeof attached !== 'string' || (memberOf != null && !Array.isArray(memberOf))) {
      throw new Error('Invalid app user info');
    }
    if (memberOf?.length || (attached !== '' && attached !== policyName)) {
      throw new Error('Unexpected app user grants');
    }
    return attached === policyName;
  }
  if (!(await hasOnlyAppPolicy())) {
    await mc('admin', 'policy', 'attach', 'yahaha', policyName, '--user', appUser);
    if (!(await hasOnlyAppPolicy())) throw new Error('App policy not attached');
  }
  console.log('Private storage initialized.');
} catch {
  console.error(JSON.stringify({ service: 'storage-init', event: 'startup_failed', stage }));
  process.exitCode = 1;
} finally {
  if (scratch) await rm(scratch, { recursive: true, force: true });
}
