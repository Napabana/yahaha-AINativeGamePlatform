import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { extractVideo, frameLimit, frameRecord } from './create-media.js';

const exec = promisify(execFile);

test('isolated media service decodes an MP4 into ordered, bounded and repeatable JPEG frames', { timeout: 100_000 }, async (t) => {
  const directory = await mkdtemp('/tmp/yahaha-media-test-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  async function sample(seconds) {
    const path = join(directory, `clip-${seconds}.mp4`);
    await exec('/usr/bin/ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10', '-t', String(seconds),
      '-an', '-threads', '1', '-c:v', 'mpeg4', path], { timeout: 8000 });
    return readFile(path);
  }
  const video = await sample(2);
  const bytes = await extractVideo(video);
  const { durationMs, frames } = frameRecord(bytes);
  assert.equal(durationMs, 2000);
  assert.deepEqual(frames.map(({ atMs }) => atMs), [0, 700, 1400]);
  assert.equal(new Set(frames.map(({ image }) => image.toString('base64'))).size, 3);
  assert.ok(frames.every(({ image }) => image.length <= frameLimit));
  assert.deepEqual(await extractVideo(video), bytes);
  await assert.rejects(extractVideo(await sample(11)), /INVALID_VIDEO/);
  await assert.rejects(extractVideo(Buffer.from('not an MP4')), /INVALID_VIDEO/);
});
