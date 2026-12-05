import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, test } from 'vitest';

import { readEntry, withKeyLock, writeEntry } from '../src/cache.ts';
import { encodeWav } from '../src/wav.ts';

const root = mkdtempSync(path.join(tmpdir(), 'openai-speech-cache-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
const freshDir = () => path.join(root, `dir-${(count += 1)}`);

const wav = encodeWav({ sampleRate: 8000, channels: 1, format: 1, bitsPerSample: 16, data: new Uint8Array(1600) });
const meta = {
  input: { text: 'x' },
  server: 'irodori',
  engine: { baseUrl: 'http://127.0.0.1:8088' },
  duration: 0.1,
  spans: [{ kind: 'chunk' as const, text: 'x', start: 0, end: 0.1 }],
  seed: 7,
};

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

function holdLock(dir: string, key: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [new URL('./helpers/lock-holder.mts', import.meta.url).pathname, dir, key], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    child.stdout!.once('data', () => resolve(child));
    child.once('exit', (code) => reject(new Error(`the lock holder exited with ${code}`)));
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a written entry reads back', async () => {
  const dir = freshDir();
  const written = await writeEntry(dir, 'k1', wav, meta);
  const read = await readEntry(dir, 'k1');
  assert.ok(read);
  assert.equal(read.wavPath, written.wavPath);
  assert.equal(read.meta.seed, 7);
  assert.deepEqual(read.meta.spans, meta.spans);
  assert.equal(read.meta.wav.bytes, wav.length);
  assert.deepEqual(new Uint8Array(readFileSync(read.wavPath)), wav);
});

test('a missing, truncated, or foreign entry reads as missing', async () => {
  const dir = freshDir();
  assert.equal(await readEntry(dir, 'nope'), undefined);
  const { wavPath, jsonPath } = await writeEntry(dir, 'k2', wav, meta);
  writeFileSync(wavPath, wav.subarray(0, 100));
  assert.equal(await readEntry(dir, 'k2'), undefined);
  await writeEntry(dir, 'k2', wav, meta);
  const entry = JSON.parse(readFileSync(jsonPath, 'utf8'));
  writeFileSync(jsonPath, JSON.stringify({ ...entry, key: 'other' }));
  assert.equal(await readEntry(dir, 'k2'), undefined);
  writeFileSync(jsonPath, JSON.stringify({ ...entry, format: 2 }));
  assert.equal(await readEntry(dir, 'k2'), undefined);
  rmSync(wavPath);
  writeFileSync(jsonPath, JSON.stringify(entry));
  assert.equal(await readEntry(dir, 'k2'), undefined);
});

test('two holders of one key in a process take turns', async () => {
  const dir = freshDir();
  const log: string[] = [];
  const work = (name: string) =>
    withKeyLock(dir, 'k', { staleMs: 60_000, pollMs: 20 }, async () => {
      log.push(`${name} in`);
      await sleep(100);
      log.push(`${name} out`);
      return name;
    });
  assert.deepEqual(await Promise.all([work('a'), work('b')]), ['a', 'b']);
  // Either may go first; they never overlap.
  assert.equal(log.length, 4);
  assert.equal(log[0].split(' ')[0], log[1].split(' ')[0]);
  assert.deepEqual([log[0].split(' ')[1], log[1].split(' ')[1]], ['in', 'out']);
  assert.equal(existsSync(path.join(dir, 'k.lock')), false);
});

test('a waiter returns what onWait finds instead of running', async () => {
  const dir = freshDir();
  await holdLock(dir, 'k');
  const marker = path.join(dir, 'done');
  setTimeout(() => writeFileSync(marker, 'ok'), 200);
  let ran = false;
  const result = await withKeyLock(
    dir,
    'k',
    { staleMs: 60_000, pollMs: 20 },
    async () => {
      ran = true;
      return 'ran';
    },
    async () => (existsSync(marker) ? 'found' : undefined),
  );
  assert.equal(result, 'found');
  assert.equal(ran, false);
});

test("a dead holder's lock is taken over", async () => {
  const dir = freshDir();
  const holder = await holdLock(dir, 'k');
  holder.kill('SIGKILL');
  await new Promise((resolve) => holder.once('exit', resolve));
  const result = await withKeyLock(dir, 'k', { staleMs: 60_000, pollMs: 20 }, async () => 'ran');
  assert.equal(result, 'ran');
});

test('a lock untouched for longer than staleMs is taken over', async () => {
  const dir = freshDir();
  await holdLock(dir, 'k');
  const old = new Date(Date.now() - 10_000);
  utimesSync(path.join(dir, 'k.lock'), old, old);
  const result = await withKeyLock(dir, 'k', { staleMs: 5_000, pollMs: 20 }, async () => 'ran');
  assert.equal(result, 'ran');
});

test('a live holder within staleMs is waited for', async () => {
  const dir = freshDir();
  await holdLock(dir, 'k');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(
    withKeyLock(dir, 'k', { staleMs: 60_000, pollMs: 20, signal: controller.signal }, async () => 'ran'),
    /cancel/,
  );
});

test("a lock naming an unsignalable process (EPERM) counts as alive", async () => {
  const dir = freshDir();
  mkdirSync(dir, { recursive: true });
  // pid 1 exists on every Unix system and cannot be signalled by a user.
  writeFileSync(path.join(dir, 'k.lock'), JSON.stringify({ pid: 1, startedAt: Date.now(), token: 't' }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(
    withKeyLock(dir, 'k', { staleMs: 60_000, pollMs: 20, signal: controller.signal }, async () => 'ran'),
    /cancel/,
  );
});

test('heartbeat keeps a long holder from looking stale', async () => {
  const dir = freshDir();
  let beat: (() => void) | undefined;
  let finish: (() => void) | undefined;
  const holding = withKeyLock(dir, 'k', { staleMs: 60_000 }, async (heartbeat) => {
    beat = heartbeat;
    await new Promise<void>((resolve) => (finish = resolve));
  });
  await sleep(50);
  const old = new Date(Date.now() - 10_000);
  utimesSync(path.join(dir, 'k.lock'), old, old);
  // Beats closer than a second apart are skipped.
  await sleep(1100);
  beat!();
  await sleep(50);
  assert.ok(Date.now() - statSync(path.join(dir, 'k.lock')).mtimeMs < 5_000);
  finish!();
  await holding;
});
