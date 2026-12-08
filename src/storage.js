import { GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export function openStorage({ endpoint, region, bucket, accessKeyId, secretAccessKey }) {
  const client = new S3Client({
    endpoint, region, credentials: { accessKeyId, secretAccessKey }, forcePathStyle: true, maxAttempts: 1,
  });
  return {
    client,
    bucket,
    async check() {
      await client.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal: AbortSignal.timeout(2500) });
    },
    async readImage(key, maxBytes) {
      const signal = AbortSignal.timeout(8000);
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
        if (ContentType !== 'image/png' || !Number.isSafeInteger(ContentLength) ||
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
    },
    async putImage(key, bytes) {
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentLength: bytes.length,
          ContentType: 'image/png', IfNoneMatch: '*' }), { abortSignal: AbortSignal.timeout(8000) });
        return true;
      } catch (error) {
        if (error.$metadata?.httpStatusCode === 412) return false;
        throw error;
      }
    },
    close() { client.destroy(); },
  };
}
