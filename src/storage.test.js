import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  CreateBucketCommand, DeleteBucketCommand, DeleteObjectCommand, GetBucketVersioningCommand,
  GetObjectCommand, HeadBucketCommand, ListBucketsCommand, ListObjectsV2Command, PutObjectCommand,
} from '@aws-sdk/client-s3';
import { openStorage } from './storage.js';

// Only emit recognized protocol and transport codes, never raw errors, headers or XML.
const s3Names = new Set([
  'AccessDenied', 'AuthorizationHeaderMalformed', 'BadDigest', 'BucketAlreadyExists',
  'BucketAlreadyOwnedByYou', 'BucketNotEmpty', 'ExpiredToken', 'IncompleteBody', 'InternalError',
  'InvalidAccessKeyId', 'InvalidArgument', 'InvalidBucketName', 'InvalidRequest', 'InvalidToken',
  'MalformedXML', 'MethodNotAllowed', 'NoSuchBucket', 'NoSuchKey', 'NoSuchVersion', 'NotImplemented',
  'OperationAborted', 'PermanentRedirect', 'PreconditionFailed', 'RequestTimeTooSkewed',
  'RequestTimeout', 'ServiceUnavailable', 'SignatureDoesNotMatch', 'SlowDown', 'TemporaryRedirect',
]);
const transportCodes = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT']);
const standardName = (name) => s3Names.has(name) ? name : undefined;
const transportCode = (error) => [error?.code, error?.cause?.code].find((code) => transportCodes.has(code));
const statusOf = (status) => Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
const sha256 = (body) => createHash('sha256').update(body).digest('hex');

function failure(operation, { outcome, status, name, transport }, expected) {
  const detail = outcome === 'no-http-response' && transport ? ` transport=${transport}` : '';
  return new Error(`${operation}: outcome=${outcome} HTTP=${status ?? 'none'} S3=${name ?? 'none'}${detail}; expected ${expected}`);
}

async function observe(send, command) {
  try {
    const value = await send(command);
    return { outcome: 'success', status: statusOf(value.$metadata?.httpStatusCode), value };
  } catch (error) {
    const status = statusOf(error?.$metadata?.httpStatusCode ?? error?.$response?.statusCode);
    const name = standardName(error?.Code) ?? standardName(error?.code) ?? standardName(error?.name);
    return { outcome: status ? 'http-error' : 'no-http-response', status, name, transport: status ? undefined : transportCode(error) };
  }
}

async function succeed(send, command, operation) {
  const result = await observe(send, command);
  if (result.outcome !== 'success' || result.status < 200 || result.status >= 300 || !result.status) {
    throw failure(operation, result, 'HTTP 2xx');
  }
  return result;
}

async function reject(send, command, operation, status = 403) {
  const result = await observe(send, command);
  // HEAD has no XML body. Require the exact HTTP status, and check any recognized code when present.
  const name = status === 404 ? 'NoSuchBucket' : 'AccessDenied';
  const bodylessHead = command instanceof HeadBucketCommand && !result.name;
  if (result.outcome !== 'http-error' || result.status !== status || (!bodylessHead && result.name !== name)) {
    throw failure(operation, result, `HTTP ${status} ${name}${command instanceof HeadBucketCommand ? ' (code optional for HEAD)' : ''}`);
  }
}

async function readObject(send, target, operation) {
  const result = await succeed(send, new GetObjectCommand(target), operation);
  try {
    const bytes = await result.value.Body.transformToByteArray();
    return { result, digest: sha256(bytes), etag: result.value.ETag };
  } catch {
    throw failure(operation, { ...result, outcome: 'unreadable-body' }, 'readable object');
  }
}

const sendWithTimeout = (storage) => (command) => storage.client.send(command, { abortSignal: AbortSignal.timeout(5000) });

const sendIsolated = (config) => async (command) => {
  // An early PUT rejection can leave its connection unusable for the next probe.
  const storage = openStorage(config);
  try {
    return await sendWithTimeout(storage)(command);
  } finally {
    storage.close();
  }
};

test('real MinIO enforces the G1 storage policy', async (t) => {
  const {
    S3_ENDPOINT: endpoint, S3_REGION: region, S3_BUCKET: bucket,
    S3_ACCESS_KEY_ID: accessKeyId, S3_SECRET_ACCESS_KEY: secretAccessKey,
    MINIO_ROOT_USER: adminKeyId, MINIO_ROOT_PASSWORD: adminSecret,
  } = process.env;
  assert.ok([endpoint, region, bucket, accessKeyId, secretAccessKey, adminKeyId, adminSecret].every(Boolean),
    'run via docker compose run --rm --no-deps storage-test');
  assert.ok(accessKeyId !== adminKeyId, 'the fixture and app must use different identities');
  const appConfig = { endpoint, region, bucket, accessKeyId, secretAccessKey };
  const adminConfig = { endpoint, region, bucket, accessKeyId: adminKeyId, secretAccessKey: adminSecret };
  const app = openStorage(appConfig);
  const admin = openStorage(adminConfig);
  const send = sendWithTimeout(app);
  const adminSend = sendWithTimeout(admin);
  const probeSend = sendIsolated(appConfig);
  const id = randomUUID();
  const otherBucket = `g1-fixture-${id}`;
  const missingBucket = `g1-absent-${id}`;
  const upload = { Bucket: bucket, Key: `uploads/_g1/${id}/probe.txt` };
  const bundle = { Bucket: bucket, Key: `bundles/_g1/${id}/probe.txt` };
  const outside = { Bucket: bucket, Key: `outside-g1/${id}/probe.txt` };
  const other = { Bucket: otherBucket, Key: upload.Key };
  const allowed = [[upload, 'uploads'], [bundle, 'bundles']];
  const protectedObjects = [[outside, 'outside-prefix'], [other, 'other-bucket']];
  const original = (scope) => `G1 original ${id} ${scope}`;
  const overwrite = 'G1 attempted replacement';
  const put = (target, body) => new PutObjectCommand({ ...target, Body: body, ContentType: 'text/plain' });
  const cleanup = [];
  let createdBucket = false;

  async function verifyOriginal(target, scope, phase, etag) {
    const operation = `admin GetObject (${scope}, ${phase})`;
    const snapshot = await readObject(adminSend, target, operation);
    if (snapshot.digest !== sha256(original(scope)) || !snapshot.etag || (etag && snapshot.etag !== etag)) {
      throw failure(operation, snapshot.result, 'intact original content and matching ETag');
    }
    return snapshot.etag;
  }

  async function denyMutation(command, operation, target, scope) {
    const etag = await verifyOriginal(target, scope, `before ${operation}`);
    const errors = [];
    try {
      await reject(probeSend, command, `app ${operation} (${scope})`);
    } catch (error) {
      errors.push(error);
    }
    try {
      await verifyOriginal(target, scope, `after ${operation}`, etag);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'G1 permission and object integrity checks failed');
  }

  t.after(async () => {
    try {
      const results = await Promise.allSettled(cleanup.map(([target, scope]) =>
        succeed(adminSend, new DeleteObjectCommand(target), `admin DeleteObject (${scope}, cleanup)`)));
      if (createdBucket) {
        results.push(...await Promise.allSettled([
          succeed(adminSend, new DeleteBucketCommand({ Bucket: otherBucket }), 'admin DeleteBucket (other-bucket, cleanup)'),
        ]));
      }
      const errors = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
      if (errors.length) throw new AggregateError(errors, 'G1 storage fixture cleanup failed');
    } finally {
      app.close();
      admin.close();
    }
  });

  await succeed(adminSend, new HeadBucketCommand({ Bucket: bucket }), 'admin HeadBucket (app-bucket)');
  cleanup.push(...allowed, [outside, 'outside-prefix']);
  await succeed(adminSend, new CreateBucketCommand({ Bucket: otherBucket }), 'admin CreateBucket (other-bucket)');
  createdBucket = true;
  cleanup.push([other, 'other-bucket']);
  for (const [target, scope] of protectedObjects) {
    await succeed(adminSend, put(target, original(scope)), `admin PutObject (${scope}, setup)`);
  }
  await succeed(adminSend, new HeadBucketCommand({ Bucket: otherBucket }), 'admin HeadBucket (other-bucket)');
  await reject(sendIsolated(adminConfig), new HeadBucketCommand({ Bucket: missingBucket }), 'admin HeadBucket (missing-bucket)', 404);

  await t.test('the app can check its bucket and read, write and list both allowed prefixes', async () => {
    await succeed(send, new HeadBucketCommand({ Bucket: bucket }), 'app HeadBucket (app-bucket)');
    for (const [target, scope] of allowed) {
      await succeed(send, put(target, original(scope)), `app PutObject (${scope})`);
      const operation = `app GetObject (${scope})`;
      const read = await readObject(send, target, operation);
      if (read.digest !== sha256(original(scope))) throw failure(operation, read.result, 'original content');
      const listOperation = `app ListObjectsV2 (${scope})`;
      const listed = await succeed(send, new ListObjectsV2Command({ Bucket: bucket, Prefix: target.Key }), listOperation);
      const contents = listed.value.Contents ?? [];
      if (contents.length !== 1 || contents[0].Key !== target.Key || listed.value.IsTruncated) {
        throw failure(listOperation, listed, 'complete listing with exactly the fixture object');
      }
    }
  });

  await t.test('ListBuckets returns exactly the app bucket and hides the existing fixture bucket', async () => {
    const operation = 'app ListBuckets';
    const listed = await succeed(send, new ListBucketsCommand({}), operation);
    const buckets = listed.value.Buckets ?? [];
    if (buckets.length !== 1 || buckets[0].Name !== bucket || listed.value.ContinuationToken) {
      throw failure(operation, listed, 'complete listing with exactly the app bucket');
    }
    for (const [Bucket, scope] of [[otherBucket, 'other-bucket'], [missingBucket, 'missing-bucket']]) {
      await reject(probeSend, new HeadBucketCommand({ Bucket }), `app HeadBucket (${scope})`);
      await reject(probeSend, new ListObjectsV2Command({ Bucket }), `app ListObjectsV2 (${scope})`);
    }
  });

  await t.test('existing objects outside the app grant cannot be read, written or deleted', async () => {
    for (const [target, scope] of protectedObjects) {
      await reject(probeSend, new GetObjectCommand(target), `app GetObject (${scope})`);
      await denyMutation(put(target, overwrite), 'PutObject overwrite', target, scope);
      await denyMutation(new DeleteObjectCommand(target), 'DeleteObject', target, scope);
    }
  });

  await t.test('the app cannot manage the private bucket', async () => {
    await reject(probeSend, new GetBucketVersioningCommand({ Bucket: bucket }), 'app GetBucketVersioning (app-bucket)');
    // The fixture outside the allowed prefixes keeps the bucket nonempty during this check.
    await reject(probeSend, new DeleteBucketCommand({ Bucket: bucket }), 'app DeleteBucket (app-bucket)');
  });

  await t.test('anonymous requests cannot read a known existing app object', async () => {
    await verifyOriginal(upload, 'uploads', 'before anonymous GetObject');
    const operation = 'anonymous GetObject (uploads)';
    let response;
    try {
      response = await fetch(`${endpoint}/${bucket}/${upload.Key}`, {
        redirect: 'manual', signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      throw failure(operation, { outcome: 'no-http-response', transport: transportCode(error) }, 'HTTP 403 AccessDenied');
    }
    const status = response.status;
    const outcome = response.ok ? 'success' : 'http-error';
    let name;
    try {
      if (response.ok) await response.body?.cancel();
      else name = standardName(/<Code>([^<]+)<\/Code>/.exec(await response.text())?.[1]);
    } catch {
      throw failure(operation, { outcome: 'unreadable-body', status }, 'HTTP 403 AccessDenied');
    }
    if (status !== 403 || name !== 'AccessDenied') {
      throw failure(operation, { outcome, status, name }, 'HTTP 403 AccessDenied');
    }
  });

  await t.test('the app cannot delete fixtures in either writable prefix', async () => {
    for (const [target, scope] of allowed) {
      await denyMutation(new DeleteObjectCommand(target), 'DeleteObject', target, scope);
    }
  });
});
