import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, test } from 'vitest';

import { resetApiKeyMemo } from '../src/api-key.ts';
import { NarrationError } from '../src/errors.ts';
import { narrate } from '../src/narrate.ts';
import type { NarrationLineBase, PrepareNarrationOptions, SpeechVoice } from '../src/types.ts';
import { startReplayServer } from './helpers/replay-server.mts';
import type { RecordedRequest, ReplayServer, Route } from './helpers/replay-server.mts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const irodoriSse = fixture('irodori-sse-seed42.txt').toString();
const genericWav = fixture('generic-speech.wav');

const root = mkdtempSync(path.join(tmpdir(), 'openai-speech-narrate-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
let entryDir = '';
beforeEach(() => {
  entryDir = path.join(root, `entry-${(count += 1)}`);
  resetApiKeyMemo();
});

let server: ReplayServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  delete process.env.OPENAI_SPEECH_NARRATE_KEY;
});

const speechRoute = (extra: Partial<Route> = {}): Route => ({
  method: 'POST',
  path: '/v1/audio/speech',
  headers: { 'content-type': 'text/event-stream' },
  body: irodoriSse,
  ...extra,
});
const genericRoute = (extra: Partial<Route> = {}): Route => ({ method: 'POST', path: '/v1/audio/speech', body: genericWav, ...extra });

async function serve(routes: Route[]): Promise<string> {
  server = await startReplayServer(routes);
  return server.url;
}

const speechRequests = () => server!.requests.filter((request) => request.path === '/v1/audio/speech');
const sentBody = (request: RecordedRequest) => JSON.parse(request.body.toString()) as Record<string, any>;

function run(lines: NarrationLineBase[], speakers: Record<string, SpeechVoice>, options: Partial<PrepareNarrationOptions> = {}) {
  return narrate(lines, { speakers, timeout: 5000, ...options }, entryDir);
}

async function failsAt(promise: Promise<unknown>, stage: string, pattern: RegExp): Promise<NarrationError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof NarrationError, `expected a NarrationError, got ${String(error)}`);
    assert.equal(error.stage, stage);
    assert.match(error.message, pattern);
    return error;
  }
  assert.fail(`expected a failure at ${stage}`);
}

test('the first run synthesizes, the second reads the cache', async () => {
  const url = await serve([speechRoute()]);
  const speakers = { a: { server: 'irodori', baseUrl: url } as SpeechVoice };
  const [first] = await run([{ id: 'l', speaker: 'a', text: 'こんにちは。' }], speakers);
  assert.equal(first?.cached, false);
  assert.equal(first?.server, 'irodori');
  assert.equal(first?.spans.length, 2);
  assert.ok(first!.duration > 0);
  assert.equal(path.dirname(first!.audio), path.join(entryDir, '.celesta/voices'));
  const [second] = await run([{ id: 'l', speaker: 'a', text: 'こんにちは。' }], speakers);
  assert.equal(second?.cached, true);
  assert.deepEqual(readFileSync(second!.audio), readFileSync(first!.audio));
  assert.equal(speechRequests().length, 1);
});

test('an unpinned Irodori take records the seed it was sent; pinning it reuses the take', async () => {
  const url = await serve([speechRoute()]);
  const line = { id: 'l', speaker: 'a', text: 'こんにちは。' };
  const [take] = await run([line], { a: { server: 'irodori', baseUrl: url } });
  const sent = sentBody(speechRequests()[0]).irodori.seed;
  assert.ok(Number.isSafeInteger(sent));
  assert.equal(take?.seed, sent);
  const [pinned] = await run([line], { a: { server: 'irodori', baseUrl: url, irodori: { seed: sent } } });
  assert.equal(pinned?.cached, true);
  assert.equal(speechRequests().length, 1);
  const [other] = await run([line], { a: { server: 'irodori', baseUrl: url, irodori: { seed: sent + 1 } } });
  assert.equal(other?.cached, false);
  assert.equal(sentBody(speechRequests()[1]).irodori.seed, sent + 1);
});

test('two lines with one key but different seeds fail, naming both', async () => {
  const url = await serve([speechRoute()]);
  const error = await failsAt(
    run(
      [
        { id: 'one', speaker: 'a', text: 'x', voice: { irodori: { seed: 1 } } },
        { id: 'two', speaker: 'a', text: 'x', voice: { irodori: { seed: 2 } } },
      ],
      { a: { server: 'irodori', baseUrl: url } },
    ),
    'config',
    /"one".*"two"|"two".*"one"/,
  );
  assert.match(error.message, /revision/);
  assert.equal(speechRequests().length, 0);
});

test('lines with one key share one synthesis', async () => {
  const url = await serve([speechRoute()]);
  const assets = await run(
    [
      { id: 'one', speaker: 'a', text: 'x' },
      { id: 'two', speaker: 'a', text: 'x' },
    ],
    { a: { server: 'irodori', baseUrl: url } },
  );
  assert.equal(assets[0]?.audio, assets[1]?.audio);
  assert.equal(speechRequests().length, 1);
});

test('refresh synthesizes only the named lines again', async () => {
  const url = await serve([genericRoute()]);
  const speakers = { a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v' } as SpeechVoice };
  const lines = [
    { id: 'a', speaker: 'a', text: 'one' },
    { id: 'b', speaker: 'a', text: 'two' },
  ];
  await run(lines, speakers);
  const assets = await run(lines, speakers, { refresh: ['a'] });
  assert.deepEqual(assets.map((asset) => asset?.cached), [false, true]);
  assert.equal(speechRequests().length, 3);
});

test('concurrency 1 never sends two requests at once', async () => {
  const url = await serve([genericRoute({ delayMs: 100 })]);
  await run(
    ['one', 'two', 'three'].map((text) => ({ id: text, speaker: 'a', text })),
    { a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v' } },
    { concurrency: 1 },
  );
  const requests = speechRequests().sort((a, b) => a.startedAt - b.startedAt);
  assert.equal(requests.length, 3);
  for (let i = 1; i < requests.length; i += 1) {
    assert.ok(requests[i].startedAt >= requests[i - 1].endedAt!, 'two requests overlapped');
  }
});

test("a server's error fails its line and keeps the lines that succeeded", async () => {
  const url = await serve([
    genericRoute({ handle: async (request, response) => {
      const body = JSON.parse(request.body.toString());
      if (body.input === 'bad') response.writeHead(400).end('{"detail":"nope"}');
      else response.writeHead(200).end(genericWav);
    } }),
  ]);
  const speakers = { a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v' } as SpeechVoice };
  await failsAt(
    run([{ id: 'good', speaker: 'a', text: 'good' }, { id: 'bad', speaker: 'a', text: 'bad' }], speakers),
    'request',
    /"bad".*answered 400.*nope/,
  );
  const [good] = await run([{ id: 'good', speaker: 'a', text: 'good' }], speakers);
  assert.equal(good?.cached, true);
});

test('an unreachable server says how to fix it', async () => {
  await failsAt(
    run([{ id: 'l', speaker: 'a', text: 'x' }], { a: { server: 'generic', baseUrl: 'http://127.0.0.1:9', model: 'm', voice: 'v' } }),
    'request',
    /start it or fix the speaker's baseUrl/,
  );
});

test("Irodori's queue timeout says the server is busy", async () => {
  const url = await serve([
    speechRoute({ body: 'event: error\ndata: {"error":{"message":"timed out","code":"synthesis_queue_timeout"}}\n\n' }),
  ]);
  await failsAt(
    run([{ id: 'l', speaker: 'a', text: 'x' }], { a: { server: 'irodori', baseUrl: url } }),
    'request',
    /busy.*IRODORI_SYNTHESIS_WAIT_TIMEOUT/,
  );
});

test('a cancelled call keeps no entry', async () => {
  const url = await serve([genericRoute({ delayMs: 1000 })]);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await failsAt(
    run([{ id: 'l', speaker: 'a', text: 'x' }], { a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v' } }, {
      signal: controller.signal,
    }),
    'request',
    /cancel/,
  );
  const dir = path.join(entryDir, '.celesta/voices');
  assert.deepEqual(existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')) : [], []);
});

test('two calls racing on one key synthesize it once', async () => {
  const url = await serve([genericRoute({ delayMs: 300 })]);
  const speakers = { a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v' } as SpeechVoice };
  const line = { id: 'l', speaker: 'a', text: 'x' };
  const [[a], [b]] = await Promise.all([run([line], speakers), run([line], speakers)]);
  assert.equal(speechRequests().length, 1);
  assert.equal(a?.audio, b?.audio);
  assert.deepEqual(new Set([a?.cached, b?.cached]), new Set([false, true]));
});

test('two calls synthesize each line once even when the queue outlasts the timeout', async () => {
  const url = await serve([genericRoute({ delayMs: 250 })]);
  const speakers = { a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v' } as SpeechVoice };
  const lines = ['one', 'two', 'three', 'four'].map((text) => ({ id: text, speaker: 'a', text }));
  // Each line takes 250 ms, so the last one waits 750 ms in the queue: longer than `timeout`.
  await Promise.all([run(lines, speakers, { timeout: 400 }), run(lines, speakers, { timeout: 400 })]);
  assert.equal(speechRequests().length, 4);
});

test('a failing key command stops the queued lines instead of asking again for each', async () => {
  const counter = path.join(root, `key-runs-${count}`);
  const command = [process.execPath, '-e', `require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'x\\n'); process.exit(1)`];
  const url = await serve([genericRoute()]);
  await failsAt(
    run(
      ['one', 'two', 'three'].map((text) => ({ id: text, speaker: 'a', text })),
      { a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v', apiKey: { command } } },
    ),
    'request',
    /API key command/,
  );
  assert.equal(readFileSync(counter, 'utf8').split('\n').filter(Boolean).length, 1);
});

test('a refused key stops the queued lines', async () => {
  const url = await serve([genericRoute({ status: 401, body: '{"error":{"message":"bad key"}}' })]);
  await failsAt(
    run(['one', 'two', 'three'].map((text) => ({ id: text, speaker: 'a', text })), {
      a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v' },
    }),
    'request',
    /answered 401/,
  );
  assert.equal(speechRequests().length, 1);
});

test('a line with its own audio is passed over', async () => {
  const url = await serve([genericRoute()]);
  const assets = await run([{ id: 'l', speaker: 'a', text: 'x', audio: './mine.wav' }], {
    a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v' },
  });
  assert.deepEqual(assets, [undefined]);
  assert.equal(speechRequests().length, 0);
});

test('ids must be unique and non-empty', async () => {
  const speakers = { a: { server: 'generic', baseUrl: 'http://h', model: 'm', voice: 'v' } as SpeechVoice };
  await failsAt(run([{ id: 'l', speaker: 'a', text: 'x' }, { id: 'l', speaker: 'a', text: 'y' }], speakers), 'config', /more than once/);
  await assert.rejects(run([{ id: '', speaker: 'a', text: 'x' }], speakers), /`id`/);
});

test('a cached line needs no key; an uncached one fails naming the variable', async () => {
  const url = await serve([genericRoute()]);
  const speakers = { a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v', apiKey: { env: 'OPENAI_SPEECH_NARRATE_KEY' } } as SpeechVoice };
  process.env.OPENAI_SPEECH_NARRATE_KEY = 'sk-secret';
  await run([{ id: 'l', speaker: 'a', text: 'x' }], speakers);
  assert.equal(speechRequests()[0].headers.authorization, 'Bearer sk-secret');
  delete process.env.OPENAI_SPEECH_NARRATE_KEY;
  const [cached] = await run([{ id: 'l', speaker: 'a', text: 'x' }], speakers);
  assert.equal(cached?.cached, true);
  await failsAt(run([{ id: 'm', speaker: 'a', text: 'other' }], speakers), 'request', /OPENAI_SPEECH_NARRATE_KEY/);
  for (const name of readdirSync(path.join(entryDir, '.celesta/voices'))) {
    assert.doesNotMatch(readFileSync(path.join(entryDir, '.celesta/voices', name)).toString('latin1'), /sk-secret/);
  }
});

test('a reference clip is uploaded and used as the voice', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(entryDir, { recursive: true });
  writeFileSync(path.join(entryDir, 'clip.wav'), 'clip bytes');
  const url = await serve([
    { method: 'GET', path: (p) => p.startsWith('/v1/audio/voices/'), status: 404, body: '{}' },
    { method: 'POST', path: '/v1/audio/voices', status: 201, body: '{}' },
    speechRoute(),
  ]);
  await run([{ id: 'l', speaker: 'a', text: 'x' }], { a: { server: 'irodori', baseUrl: url, voice: { file: 'clip.wav' } } });
  assert.match(sentBody(speechRequests()[0]).voice, /^celesta-[0-9a-f]{16}$/);
});

test('cacheDir is resolved from the entry directory', async () => {
  const url = await serve([genericRoute()]);
  const [asset] = await run([{ id: 'l', speaker: 'a', text: 'x' }], { a: { server: 'generic', baseUrl: url, model: 'm', voice: 'v' } }, {
    cacheDir: 'voices',
  });
  assert.equal(path.dirname(asset!.audio), path.join(entryDir, 'voices'));
});
