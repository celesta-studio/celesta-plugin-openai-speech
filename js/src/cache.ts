// The on-disk cache: `<key>.wav` committed by `<key>.json`, and a lock per
// key so that runtimes running prepare() at once synthesize a line once.
//
// An entry's JSON is written last, after the WAV it describes, and both go
// through a temporary file and a rename, so a crash never leaves an entry
// that reads as valid. Reading checks the format, the key, the WAV's size
// and hash, and that the WAV parses.
//
// The editor runs an entry in several processes at a time (the preview, the
// audio pass, schema and refresh runs, an export, MCP). A synthesis takes
// `<key>.lock` first; another process that wants the key waits for its entry
// instead of asking a slow, one-at-a-time server for the same line again.

import { randomBytes } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import { CACHE_FORMAT } from './config.ts';
import { sha256Hex } from './json.ts';
import type { JsonValue } from './json.ts';
import type { SpeechSpan } from './types.ts';
import { parseWav } from './wav.ts';

export interface EntryMeta {
  format: typeof CACHE_FORMAT;
  key: string;
  /** What the key was made from, for people reading the cache. */
  input: JsonValue;
  server: string;
  engine: { baseUrl: string };
  wav: { bytes: number; sha256: string };
  /** Seconds. */
  duration: number;
  spans: SpeechSpan[];
  /** Irodori: the take's seed. */
  seed?: number;
}

export interface CacheEntry {
  meta: EntryMeta;
  wavPath: string;
  jsonPath: string;
}

const paths = (dir: string, key: string) => ({
  wavPath: path.join(dir, `${key}.wav`),
  jsonPath: path.join(dir, `${key}.json`),
  lockPath: path.join(dir, `${key}.lock`),
});

/** The entry for `key`, or undefined when it is missing or does not check out. */
export async function readEntry(dir: string, key: string): Promise<CacheEntry | undefined> {
  const { wavPath, jsonPath } = paths(dir, key);
  let meta: EntryMeta;
  let wav: Uint8Array;
  try {
    meta = JSON.parse(await readFile(jsonPath, 'utf8')) as EntryMeta;
    wav = await readFile(wavPath);
  } catch {
    return undefined;
  }
  if (
    meta?.format !== CACHE_FORMAT
    || meta.key !== key
    || !Array.isArray(meta.spans)
    || meta.wav?.bytes !== wav.byteLength
    || meta.wav.sha256 !== sha256Hex(wav)
  ) {
    return undefined;
  }
  try {
    parseWav(wav);
  } catch {
    return undefined;
  }
  return { meta, wavPath, jsonPath };
}

async function writeAtomic(file: string, data: Uint8Array | string): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, data);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function writeEntry(
  dir: string,
  key: string,
  wav: Uint8Array,
  meta: Omit<EntryMeta, 'wav' | 'format' | 'key'>,
): Promise<CacheEntry> {
  const { wavPath, jsonPath } = paths(dir, key);
  const entry: EntryMeta = {
    format: CACHE_FORMAT,
    key,
    ...meta,
    wav: { bytes: wav.byteLength, sha256: sha256Hex(wav) },
  };
  await mkdir(dir, { recursive: true });
  // The JSON is the commit marker: removed first, written last.
  await rm(jsonPath, { force: true });
  await writeAtomic(wavPath, wav);
  await writeAtomic(jsonPath, `${JSON.stringify(entry, null, 2)}\n`);
  return { meta: entry, wavPath, jsonPath };
}

export interface LockOptions {
  /**
   * A lock untouched for this long is taken over even if its process lives.
   * The holder touches it on a timer for as long as it holds it, so this
   * only has to outlast a frozen process, not a slow server.
   */
  staleMs: number;
  /** How often a waiter looks again. Defaults to 500 ms. */
  pollMs?: number;
  signal?: AbortSignal;
}

interface LockContent {
  pid: number;
  startedAt: number;
  token: string;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readLock(file: string): Promise<{ content: LockContent | undefined; mtimeMs: number } | undefined> {
  try {
    const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
    let content: LockContent | undefined;
    try {
      content = JSON.parse(text) as LockContent;
    } catch {
      content = undefined;
    }
    return { content, mtimeMs: info.mtimeMs };
  } catch {
    return undefined;
  }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelled(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelled(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function cancelled(signal: AbortSignal): Error {
  return new Error('cancelled while waiting for another runtime', { cause: signal.reason });
}

/**
 * Runs `run` holding `<key>.lock`. While another process (or another call in
 * this one) holds it, polls: `onWait`'s defined result is returned without
 * taking the lock, and a stale lock is taken over. `run` gets a heartbeat to
 * call while it works, which keeps the lock fresh.
 */
export async function withKeyLock<T>(
  dir: string,
  key: string,
  options: LockOptions,
  run: (heartbeat: () => void) => Promise<T>,
  onWait?: () => Promise<T | undefined>,
): Promise<T> {
  const { lockPath } = paths(dir, key);
  const pollMs = options.pollMs ?? 500;
  await mkdir(dir, { recursive: true });
  for (;;) {
    if (options.signal?.aborted) throw cancelled(options.signal);
    const token = randomBytes(8).toString('hex');
    if (await tryAcquire(lockPath, token)) {
      let lastBeat = Date.now();
      const heartbeat = () => {
        const now = Date.now();
        if (now - lastBeat < 1000) return;
        lastBeat = now;
        utimes(lockPath, new Date(now), new Date(now)).catch(() => {});
      };
      // Whatever the holder waits for (a queue, a key prompt, a silent
      // server), the lock stays fresh while it is held.
      const timer = setInterval(heartbeat, Math.max(1000, Math.min(HEARTBEAT_MS, options.staleMs / 3)));
      timer.unref();
      try {
        return await run(heartbeat);
      } finally {
        clearInterval(timer);
        await release(lockPath, token);
      }
    }
    if (onWait) {
      const found = await onWait();
      if (found !== undefined) return found;
    }
    if (await takeOverIfStale(lockPath, options.staleMs)) continue;
    await sleep(pollMs, options.signal);
  }
}

const HEARTBEAT_MS = 5000;
/** Codes of a filesystem that has no hard links (exFAT, FAT, some shares). */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/**
 * Writes the lock whole, then links it into place: no one ever sees it
 * empty. Without hard links it is created exclusively and written in place;
 * a waiter may then see it empty for a moment, which reads as a live lock
 * (it is judged stale only by age).
 */
async function tryAcquire(lockPath: string, token: string): Promise<boolean> {
  const content = JSON.stringify({ pid: process.pid, startedAt: Date.now(), token } satisfies LockContent);
  const temporary = `${lockPath}.${token}.tmp`;
  await writeFile(temporary, content);
  try {
    await link(temporary, lockPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return false;
    if (!NO_LINKS.has(code)) throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  try {
    await writeFile(lockPath, content, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

async function release(lockPath: string, token: string): Promise<void> {
  const current = await readLock(lockPath);
  if (current?.content?.token === token) await rm(lockPath, { force: true });
}

/**
 * Moves a stale lock aside and confirms the moved file is the one judged
 * stale, so two waiters cannot remove each other's fresh lock. Returns true
 * when the lock is gone and acquiring can be tried again.
 */
async function takeOverIfStale(lockPath: string, staleMs: number): Promise<boolean> {
  const current = await readLock(lockPath);
  if (!current) return true;
  const { content, mtimeMs } = current;
  const dead = content !== undefined && !isAlive(content.pid);
  const old = Date.now() - mtimeMs > staleMs;
  if (!dead && !old) return false;
  const aside = `${lockPath}.stale.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    await rename(lockPath, aside);
  } catch {
    return true;
  }
  const moved = await readLock(aside);
  if (moved && moved.content?.token === content?.token && moved.mtimeMs === mtimeMs) {
    await unlink(aside).catch(() => {});
    return true;
  }
  // Someone else's fresh lock: put it back unless yet another took its place.
  try {
    await link(aside, lockPath);
  } catch (error) {
    // Without hard links, put it back by renaming, unless a lock is there now.
    if (NO_LINKS.has((error as NodeJS.ErrnoException).code ?? '') && !(await readLock(lockPath))) {
      await rename(aside, lockPath).catch(() => {});
      return false;
    }
  }
  await unlink(aside).catch(() => {});
  return false;
}
