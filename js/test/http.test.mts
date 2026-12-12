import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'vitest';

import { HttpError, getUrl, postJson, postMultipart, postSse } from '../src/http.ts';
import { sseEvent, startReplayServer } from './helpers/replay-server.mts';
import type { ReplayServer } from './helpers/replay-server.mts';

let server: ReplayServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function rejectsWith(promise: Promise<unknown>, kind: HttpError['kind']): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected an HttpError, got ${String(error)}`);
    assert.equal(error.kind, kind);
    return error;
  }
  assert.fail(`expected a rejection of kind ${kind}`);
}

test('postJson sends JSON and the authorization it is given', async () => {
  server = await startReplayServer([{ method: 'POST', path: '/v1/x', status: 201, body: 'ok' }]);
  const response = await postJson(`${server.url}/v1/x`, { a: 1 }, { timeoutMs: 2000, authorization: 'Bearer k' });
  assert.equal(response.status, 201);
  assert.equal(new TextDecoder().decode(response.body), 'ok');
  const [request] = server.requests;
  assert.equal(request.headers['content-type'], 'application/json');
  assert.equal(request.headers.authorization, 'Bearer k');
  assert.deepEqual(JSON.parse(request.body.toString()), { a: 1 });
});

test('postJson sends no authorization when none is given', async () => {
  server = await startReplayServer([{ method: 'POST', path: '/v1/x', body: '' }]);
  await postJson(`${server.url}/v1/x`, {}, { timeoutMs: 2000 });
  assert.equal(server.requests[0].headers.authorization, undefined);
});

test('postSse delivers the events in order', async () => {
  server = await startReplayServer([
    {
      method: 'POST',
      path: '/v1/s',
      headers: { 'content-type': 'text/event-stream' },
      chunks: [
        { delayMs: 0, data: sseEvent('audio_chunk', { index: 0 }) },
        { delayMs: 0, data: sseEvent('audio_chunk', { index: 1 }).slice(0, 10) },
        { delayMs: 0, data: sseEvent('audio_chunk', { index: 1 }).slice(10) },
        { delayMs: 0, data: sseEvent('done', { chunks: 2 }) },
      ],
    },
  ]);
  const events: { event: string; data: string }[] = [];
  const result = await postSse(`${server.url}/v1/s`, {}, { timeoutMs: 2000 }, (event) => events.push(event));
  assert.equal(result.status, 200);
  assert.deepEqual(
    events.map((event) => event.event),
    ['audio_chunk', 'audio_chunk', 'done'],
  );
  assert.deepEqual(JSON.parse(events[1].data), { index: 1 });
});

test('postSse returns the body of a non-2xx answer without parsing events', async () => {
  server = await startReplayServer([{ method: 'POST', path: '/v1/s', status: 422, body: '{"detail":"bad"}' }]);
  const events: unknown[] = [];
  const result = await postSse(`${server.url}/v1/s`, {}, { timeoutMs: 2000 }, (event) => events.push(event));
  assert.equal(result.status, 422);
  assert.equal(new TextDecoder().decode(result.body), '{"detail":"bad"}');
  assert.equal(events.length, 0);
});

test('a stream with pauses shorter than the timeout completes', async () => {
  server = await startReplayServer([
    {
      method: 'POST',
      path: '/v1/s',
      headers: { 'content-type': 'text/event-stream' },
      chunks: [
        { delayMs: 1500, data: sseEvent('audio_chunk', {}) },
        { delayMs: 1500, data: sseEvent('done', {}) },
      ],
    },
  ]);
  const events: unknown[] = [];
  await postSse(`${server.url}/v1/s`, {}, { timeoutMs: 2000 }, (event) => events.push(event));
  assert.equal(events.length, 2);
});

test('progress is reported for every body chunk', async () => {
  server = await startReplayServer([
    {
      method: 'POST',
      path: '/v1/s',
      chunks: [
        { delayMs: 50, data: sseEvent('audio_chunk', {}) },
        { delayMs: 50, data: sseEvent('done', {}) },
      ],
    },
  ]);
  let progress = 0;
  await postSse(`${server.url}/v1/s`, {}, { timeoutMs: 2000, onProgress: () => (progress += 1) }, () => {});
  assert.ok(progress >= 2, `progress was reported ${progress} times`);
});

test('a stream silent for longer than the timeout times out', async () => {
  server = await startReplayServer([
    {
      method: 'POST',
      path: '/v1/s',
      chunks: [
        { delayMs: 0, data: sseEvent('audio_chunk', {}) },
        { delayMs: 2500, data: sseEvent('done', {}) },
      ],
    },
  ]);
  await rejectsWith(postSse(`${server.url}/v1/s`, {}, { timeoutMs: 2000 }, () => {}), 'timeout');
});

test('a response that sends nothing for longer than the timeout times out', async () => {
  server = await startReplayServer([{ method: 'POST', path: '/v1/x', delayMs: 2500, body: 'late' }]);
  const error = await rejectsWith(postJson(`${server.url}/v1/x`, {}, { timeoutMs: 2000 }), 'timeout');
  assert.equal(error.url, `${server.url}/v1/x`);
});

test('an aborted signal cancels the request', async () => {
  server = await startReplayServer([{ method: 'POST', path: '/v1/x', delayMs: 1000, body: '' }]);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await rejectsWith(postJson(`${server.url}/v1/x`, {}, { timeoutMs: 5000, signal: controller.signal }), 'cancelled');
});

test('a closed port is unreachable', async () => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  await rejectsWith(getUrl(`http://127.0.0.1:${port}/health`, { timeoutMs: 2000 }), 'unreachable');
});

test('the error names the origin and path, never the query', async () => {
  server = await startReplayServer([{ method: 'GET', path: '/v1/x', delayMs: 2500, body: '' }]);
  const error = await rejectsWith(getUrl(`${server.url}/v1/x?token=secret`, { timeoutMs: 2000 }), 'timeout');
  assert.equal(error.url, `${server.url}/v1/x`);
  assert.doesNotMatch(error.message, /secret/);
});

test('postMultipart sends the fields and the file under its name', async () => {
  server = await startReplayServer([{ method: 'POST', path: '/v1/audio/voices', status: 201, body: '{}' }]);
  const response = await postMultipart(
    `${server.url}/v1/audio/voices`,
    { voice_id: 'celesta-0123' },
    { field: 'file', name: 'clip.wav', bytes: new Uint8Array([1, 2, 3]) },
    { timeoutMs: 2000 },
  );
  assert.equal(response.status, 201);
  const [request] = server.requests;
  assert.match(String(request.headers['content-type']), /^multipart\/form-data; boundary=/);
  const body = request.body.toString('latin1');
  assert.match(body, /name="voice_id"\r\n\r\ncelesta-0123\r\n/);
  assert.match(body, /name="file"; filename="clip.wav"/);
  assert.ok(body.includes('\u0001\u0002\u0003'));
});
