import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runPiRole } from './pi-role-session.js';
import { sseFramer } from './sse-framer.js';

const payload = JSON.stringify({ arguments: JSON.stringify({ code: '引擎\r\n\t\\n"🚲' }) });
for (const delimiter of ['\r', '\n', '\r\n']) {
  test(`SSE ${JSON.stringify(delimiter)} survives every split`, () => {
    const bytes = Buffer.from([': comment', 'event: message', 'data: {', `data: ${payload.slice(1)}`, '', ''].join(delimiter));
    for (let i = 0; i <= bytes.length; i++) {
      const frames = [];
      const parser = sseFramer(4096, (text, eof) => { frames.push([JSON.parse(text), eof]); }, assert.fail);
      parser.push(bytes.subarray(0, i));
      parser.push(bytes.subarray(i));
      parser.end();
      assert.deepEqual(frames, [[JSON.parse(payload), false]]);
    }
  });
}

test('SSE distinguishes a broken delimited event from a broken tail', () => {
  for (const [tail, expected] of [['\n\n', false], ['', true]]) {
    const parser = sseFramer(4096, (text, eof) => {
      assert.equal(eof, expected);
      JSON.parse(text);
    }, assert.fail);
    assert.throws(() => { parser.push(Buffer.from('data: {"type":' + tail)); parser.end(); }, SyntaxError);
  }
});

test('gateway framing failure records counters without payload or a second request', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'yahaha-sse-'));
  const invalid = 'data: {"type":"synthetic-private-mark"\r\r';
  let requests = 0;
  const server = createServer((request, response) => {
    requests++;
    request.resume();
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(invalid);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.close(); server.closeAllConnections(); await rm(dir, { recursive: true, force: true }); });
  await assert.rejects(runPiRole({ companyModel: { endpoint: `http://127.0.0.1:${server.address().port}/v1/responses`,
    name: 'synthetic-model', getKey: () => 'synthetic-secret' }, taskDir: dir, role: 'code_0', input: {}, systemPrompt: 'Test',
    timeoutMs: 5000, tool: { name: 'submit_result', description: 'Submit', parameters: {}, validate: () => true } }), (error) => {
    assert.equal(error.code, 'ROLE_WIRE_JSON');
    assert.equal(error.metrics.httpStatus, 200);
    assert.equal(error.metrics.responseBytes, Buffer.byteLength(invalid));
    assert.equal(error.metrics.upstreamTerminal, 0);
    assert.equal(error.metrics.toolExecutions, 0);
    assert.equal(error.metrics.wireFailure.malformedJSON, 1);
    assert.equal(error.metrics.wireFailure.wireFrameAtEOF, 0);
    assert.doesNotMatch(JSON.stringify(error.metrics), /synthetic-private-mark|synthetic-secret/);
    return true;
  });
  assert.equal(requests, 1);
});
