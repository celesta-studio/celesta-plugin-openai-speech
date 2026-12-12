import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, test } from 'vitest';

import { AdapterError } from '../src/adapters/index.ts';
import { sha256Hex } from '../src/json.ts';
import { ensureVoice, voiceIdFor } from '../src/voices.ts';
import { startReplayServer } from './helpers/replay-server.mts';
import type { ReplayServer, Route } from './helpers/replay-server.mts';

const dir = mkdtempSync(path.join(tmpdir(), 'openai-speech-voices-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const clipPath = path.join(dir, 'clip.wav');
writeFileSync(clipPath, 'RIFF clip bytes');
const clip = { path: clipPath, sha256: sha256Hex('RIFF clip bytes'), fileName: 'clip.wav' };
const id = voiceIdFor(clip.sha256);

let server: ReplayServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function serve(routes: Route[]): Promise<string> {
  server = await startReplayServer(routes);
  return server.url;
}

const http = { timeoutMs: 5000 };

test('the id is the hash, in the characters the server allows', () => {
  assert.equal(id, `celesta-${clip.sha256.slice(0, 16)}`);
  assert.match(id, /^[A-Za-z0-9_-]+$/);
});

const sameSize = JSON.stringify({ id, bytes: 'RIFF clip bytes'.length });

test('a voice the server holds under another file is refused', async () => {
  const url = await serve([{ method: 'GET', path: `/v1/audio/voices/${id}`, body: JSON.stringify({ id, bytes: 99999 }) }]);
  await assert.rejects(ensureVoice(url, clip, http, new Map()), /different file.*celesta-/);
});

test('an upload refused as existing is checked the same way', async () => {
  const url = await serve([
    { method: 'GET', path: `/v1/audio/voices/${id}`, status: 404, body: '{}', times: 1 },
    { method: 'POST', path: '/v1/audio/voices', status: 409, body: '{}' },
    { method: 'GET', path: `/v1/audio/voices/${id}`, body: JSON.stringify({ id, bytes: 1 }) },
  ]);
  await assert.rejects(ensureVoice(url, clip, http, new Map()), /different file/);
});

test('a voice the server has is not uploaded', async () => {
  const url = await serve([{ method: 'GET', path: `/v1/audio/voices/${id}`, body: sameSize }]);
  assert.equal(await ensureVoice(url, clip, http, new Map()), id);
  assert.deepEqual(server!.requests.map((request) => request.method), ['GET']);
});

test('a voice the server lacks is uploaded with its file name', async () => {
  const url = await serve([
    { method: 'GET', path: `/v1/audio/voices/${id}`, status: 404, body: '{}' },
    { method: 'POST', path: '/v1/audio/voices', status: 201, body: '{}' },
  ]);
  assert.equal(await ensureVoice(url, clip, http, new Map()), id);
  const upload = server!.requests[1].body.toString('latin1');
  assert.match(upload, new RegExp(`name="voice_id"\\r\\n\\r\\n${id}\\r\\n`));
  assert.match(upload, /name="file"; filename="clip.wav"/);
  assert.ok(upload.includes('RIFF clip bytes'));
});

test('an upload another client made first counts', async () => {
  const url = await serve([
    { method: 'GET', path: `/v1/audio/voices/${id}`, status: 404, body: '{}', times: 1 },
    { method: 'POST', path: '/v1/audio/voices', status: 409, body: '{"detail":"exists"}' },
    { method: 'GET', path: `/v1/audio/voices/${id}`, body: sameSize },
  ]);
  assert.equal(await ensureVoice(url, clip, http, new Map()), id);
});

test('a refused upload fails with its answer', async () => {
  const url = await serve([
    { method: 'GET', path: `/v1/audio/voices/${id}`, status: 404, body: '{}' },
    { method: 'POST', path: '/v1/audio/voices', status: 400, body: '{"detail":"Unsupported voice file extension"}' },
  ]);
  await assert.rejects(ensureVoice(url, clip, http, new Map()), (error: unknown) => {
    assert.ok(error instanceof AdapterError);
    assert.equal(error.status, 400);
    assert.match(error.message, /Unsupported voice file extension/);
    return true;
  });
});

test('one memo checks a server once', async () => {
  const url = await serve([{ method: 'GET', path: `/v1/audio/voices/${id}`, body: sameSize }]);
  const memo = new Map<string, Promise<string>>();
  await Promise.all([ensureVoice(url, clip, http, memo), ensureVoice(url, clip, http, memo)]);
  await ensureVoice(url, clip, http, memo);
  assert.equal(server!.requests.length, 1);
});
