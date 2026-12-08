import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export function openStorage({ endpoint, region, bucket, accessKeyId, secretAccessKey }) {
  const client = new S3Client({
    endpoint, region, credentials: { accessKeyId, secretAccessKey }, forcePathStyle: true, maxAttempts: 1,
  });
  const signalFor = (parent) => parent ? AbortSignal.any([parent, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000);
  async function readObject(key, mimeType, maxBytes, parent) {
    const signal = signalFor(parent);
    let object;
    try {
      object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
    } catch (error) {
      if (error.$metadata?.httpStatusCode === 404 && error.name === 'NoSuchKey') return null;
      throw error;
    }
    const { Body, ContentType, ContentLength } = object;
    const abort = () => Body?.destroy(signal.reason);
    try {
      if (ContentType !== mimeType || !Number.isSafeInteger(ContentLength) ||
          ContentLength < 1 || ContentLength > maxBytes) return { corrupt: true };
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      const chunks = [];
      let length = 0;
      for await (const chunk of Body) {
        length += chunk.length;
        if (length > ContentLength) return { corrupt: true };
        chunks.push(chunk);
      }
      return length === ContentLength ? { bytes: Buffer.concat(chunks, length) } : { corrupt: true };
    } finally {
      signal.removeEventListener('abort', abort);
      Body?.destroy();
    }
  }
  async function putObject(key, mimeType, bytes, parent) {
    try {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentLength: bytes.length,
        ContentType: mimeType, IfNoneMatch: '*' }), { abortSignal: signalFor(parent) });
      return true;
    } catch (error) {
      if (error.$metadata?.httpStatusCode === 412) return false;
      throw error;
    }
  }
  return {
    client, bucket, readObject, putObject,
    async deleteObject(key, parent) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signalFor(parent) });
    },
    async check() {
      await client.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal: AbortSignal.timeout(2500) });
    },
    readImage: (key, maxBytes) => readObject(key, 'image/png', maxBytes),
    putImage: (key, bytes) => putObject(key, 'image/png', bytes),
    close() { client.destroy(); },
  };
}
