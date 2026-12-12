import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'vitest';

import { AdapterError, synthesize } from '../src/adapters/index.ts';
import type { ResolvedJob } from '../src/config.ts';
import { durationOf } from '../src/wav.ts';
import { sseEvent, startReplayServer } from './helpers/replay-server.mts';
import type { ReplayServer, Route } from './helpers/replay-server.mts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const irodoriSse = fixture('irodori-sse-seed42.txt').toString();
const irodoriError = JSON.parse(fixture('irodori-error.json').toString()) as { status: number; body: string };
const kokoroJa = fixture('kokoro-captioned-ja.json');
const kokoroEn = fixture('kokoro-captioned-en.json');
const genericWav = fixture('generic-speech.wav');
const recordedChunks = irodoriSse
  .split('\n\n')
  .filter((block) => block.includes('event: audio_chunk'))
  .map((block) => JSON.parse(block.slice(block.indexOf('data: ') + 6)) as Record<string, unknown>);

let server: ReplayServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function serve(routes: Route[]): Promise<string> {
  server = await startReplayServer(routes);
  return server.url;
}

function job(server: ResolvedJob['server'], baseUrl: string, body: ResolvedJob['body'] = {}): ResolvedJob {
  const path = server === 'kokoro' ? '/dev/captioned_speech' : '/v1/audio/speech';
  return { server, baseUrl, path, text: 'こんにちは。', body, keyInput: null, key: 'k' };
}

const http = { timeoutMs: 5000 };
const sseRoute = (chunks: string): Route => ({
  method: 'POST',
  path: '/v1/audio/speech',
  headers: { 'content-type': 'text/event-stream' },
  body: chunks,
});

async function rejects(promise: Promise<unknown>, check: (error: AdapterError) => void): Promise<void> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AdapterError, `expected an AdapterError, got ${String(error)}`);
    check(error);
    return;
  }
  assert.fail('expected a rejection');
}

test('Irodori: the chunks are joined, with a span and the seed', async () => {
  const url = await serve([sseRoute(irodoriSse)]);
  const result = await synthesize(job('irodori', url, { model: 'irodori-tts', irodori: { voice_caption: 'x' } }), {
    http,
    text: 'こんにちは、今日はいい天気ですね。散歩に行きましょう。',
    seed: 42,
    voiceId: 'celesta-abc',
  });
  assert.deepEqual(
    result.spans.map((span) => [span.kind, span.text]),
    [
      ['chunk', 'こんにちは、今日はいい天気ですね。'],
      ['chunk', '散歩に行きましょう。'],
    ],
  );
  assert.equal(result.seed, 42);
  assert.equal(result.wav.sampleRate, 48000);
  assert.equal(result.wav.channels, 1);
  assert.equal(result.wav.bitsPerSample, 16);
  assert.equal(durationOf(result.wav), result.spans.at(-1)?.end);
  const sent = JSON.parse(server!.requests[0].body.toString());
  assert.equal(sent.input, 'こんにちは、今日はいい天気ですね。散歩に行きましょう。');
  assert.equal(sent.stream_format, 'sse');
  assert.equal(sent.response_format, 'wav');
  assert.equal(sent.voice, 'celesta-abc');
  assert.deepEqual(sent.irodori, { voice_caption: 'x', seed: 42 });
});

test('Irodori: an error event fails the request with its code', async () => {
  const url = await serve([
    sseRoute(sseEvent('error', { error: { message: 'busy', type: 'server_error', code: 'synthesis_queue_timeout' } })),
  ]);
  await rejects(synthesize(job('irodori', url), { http, text: 'x', seed: 1 }), (error) => {
    assert.equal(error.stage, 'request');
    assert.equal(error.code, 'synthesis_queue_timeout');
    assert.match(error.message, /busy/);
  });
});

test('Irodori: a stream that ends without done fails', async () => {
  const url = await serve([sseRoute(sseEvent('audio_chunk', recordedChunks[0]))]);
  await rejects(synthesize(job('irodori', url), { http, text: 'x', seed: 1 }), (error) => {
    assert.equal(error.stage, 'request');
    assert.match(error.message, /done/);
  });
});

test('Irodori: done after no chunk fails', async () => {
  const url = await serve([sseRoute(sseEvent('done', { chunks: 0 }))]);
  await rejects(synthesize(job('irodori', url), { http, text: 'x', seed: 1 }), (error) => {
    assert.match(error.message, /no audio/);
  });
});

test('Irodori: chunks of different sample rates fail', async () => {
  const other = { ...recordedChunks[1], audio_base64: genericWav.toString('base64') };
  const url = await serve([
    sseRoute(sseEvent('audio_chunk', recordedChunks[0]) + sseEvent('audio_chunk', other) + sseEvent('done', { chunks: 2 })),
  ]);
  await rejects(synthesize(job('irodori', url), { http, text: 'x', seed: 1 }), (error) => {
    assert.equal(error.stage, 'request');
    assert.match(error.message, /sample rate/);
  });
});

test('Irodori: a chunk that is not a WAV fails at decode', async () => {
  const broken = { ...recordedChunks[0], audio_base64: Buffer.from('not audio').toString('base64') };
  const url = await serve([sseRoute(sseEvent('audio_chunk', broken) + sseEvent('done', { chunks: 1 }))]);
  await rejects(synthesize(job('irodori', url), { http, text: 'x', seed: 1 }), (error) => {
    assert.equal(error.stage, 'decode');
  });
});

test('Irodori: an error status fails with the status and the body', async () => {
  const url = await serve([{ method: 'POST', path: '/v1/audio/speech', status: irodoriError.status, body: irodoriError.body }]);
  await rejects(synthesize(job('irodori', url), { http, text: 'x', seed: 1 }), (error) => {
    assert.equal(error.stage, 'request');
    assert.equal(error.status, 400);
    assert.match(error.message, /answered 400.*num_steps must be > 0/);
  });
});

test('Kokoro: Japanese gives the WAV and no spans', async () => {
  const url = await serve([{ method: 'POST', path: '/dev/captioned_speech', body: kokoroJa }]);
  const result = await synthesize(job('kokoro', url, { model: 'kokoro', voice: 'jf_alpha' }), { http, text: 'こんにちは。' });
  assert.deepEqual(result.spans, []);
  assert.ok(durationOf(result.wav) > 0);
  assert.equal(result.seed, undefined);
  const sent = JSON.parse(server!.requests[0].body.toString());
  assert.deepEqual(
    { stream: sent.stream, return_timestamps: sent.return_timestamps, return_download_link: sent.return_download_link },
    { stream: false, return_timestamps: true, return_download_link: false },
  );
  assert.equal(sent.response_format, 'wav');
  assert.equal(sent.voice, 'jf_alpha');
});

test('Kokoro: English gives a span per word', async () => {
  const url = await serve([{ method: 'POST', path: '/dev/captioned_speech', body: kokoroEn }]);
  const result = await synthesize(job('kokoro', url, { voice: 'af_heart' }), { http, text: 'Hello world.' });
  assert.deepEqual(
    result.spans.map((span) => [span.kind, span.text]),
    [
      ['word', 'Hello'],
      ['word', 'world'],
      ['word', '.'],
    ],
  );
  assert.ok(result.spans[0].start > 0 && result.spans[0].end > result.spans[0].start);
});

test('Kokoro: audio that is not a WAV fails at decode', async () => {
  const body = JSON.stringify({ audio: Buffer.from('ID3 mp3').toString('base64'), audio_format: 'audio/mpeg', timestamps: [] });
  const url = await serve([{ method: 'POST', path: '/dev/captioned_speech', body }]);
  await rejects(synthesize(job('kokoro', url, { voice: 'af_heart' }), { http, text: 'x' }), (error) => {
    assert.equal(error.stage, 'decode');
  });
});

test('generic: the WAV body is the audio, with no spans', async () => {
  const url = await serve([{ method: 'POST', path: '/v1/audio/speech', body: genericWav }]);
  const result = await synthesize(job('generic', url, { model: 'kokoro', voice: 'af_heart' }), { http, text: 'Hello.' });
  assert.deepEqual(result.spans, []);
  assert.equal(result.wav.sampleRate, 24000);
  const sent = JSON.parse(server!.requests[0].body.toString());
  assert.equal(sent.response_format, 'wav');
  assert.equal(sent.stream_format, undefined);
  assert.equal(sent.input, 'Hello.');
});

test('error messages name the origin and path only', async () => {
  const url = await serve([sseRoute(sseEvent('error', { error: { message: 'busy', code: 'x' } }))]);
  const withQuery = { ...job('irodori', url), path: '/v1/audio/speech?token=secret' };
  await rejects(synthesize(withQuery, { http, text: 'x', seed: 1 }), (error) => {
    assert.doesNotMatch(error.message, /secret/);
    assert.match(error.message, /\/v1\/audio\/speech reported an error: busy/);
  });
});

test('the authorization is sent', async () => {
  const url = await serve([{ method: 'POST', path: '/v1/audio/speech', body: genericWav }]);
  await synthesize(job('generic', url, { model: 'm', voice: 'v' }), { http: { ...http, authorization: 'Bearer k' }, text: 'x' });
  assert.equal(server!.requests[0].headers.authorization, 'Bearer k');
});
