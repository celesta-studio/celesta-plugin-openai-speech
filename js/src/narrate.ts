// Synthesizes a script's lines and caches them: everything prepareNarration()
// does except the lip sync, which needs Celesta's runtime.
//
// The whole script is checked before any request. Lines with one key share
// one synthesis. A cached line touches nothing but the disk, so a project
// whose lines are all cached opens and exports without the server or a key.
//
// Takes (Irodori): the plugin always sends a seed, so one number reproduces
// a whole take; the server would otherwise pick one per chunk. The seed is
// recorded in the entry but kept out of the key, so copying it into
// `irodori.seed` pins the cached take without synthesizing it again.

import { randomInt } from 'node:crypto';
import { stat } from 'node:fs/promises';
import * as path from 'node:path';

import { AdapterError, synthesize } from './adapters/index.ts';
import { ApiKeyError, resolveApiKey } from './api-key.ts';
import { readEntry, withKeyLock, writeEntry } from './cache.ts';
import type { CacheEntry } from './cache.ts';
import { resolveJob } from './config.ts';
import type { ResolvedJob } from './config.ts';
import { NarrationError } from './errors.ts';
import { HttpError } from './http.ts';
import type { NarrationAsset, NarrationLineBase, PrepareNarrationOptions } from './types.ts';
import { ensureVoice } from './voices.ts';
import { durationOf, encodeWav } from './wav.ts';

const DEFAULT_CACHE_DIR = './.celesta/voices';
const DEFAULT_CONCURRENCY = 1;
const DEFAULT_TIMEOUT_MS = 600_000;
/** A held lock is touched every few seconds, so one untouched this long belongs to a frozen process. */
const LOCK_STALE_MS = 30_000;

interface Job {
  resolved: ResolvedJob;
  /** The first line that asked for it; errors name it. */
  line: NarrationLineBase;
  /** Every line's pinned seed agrees, so there is at most one. */
  pinnedSeed: number | undefined;
  pinnedBy: string | undefined;
  refresh: boolean;
}

/** A seed below 2^53, so it stays exact as a JavaScript number. */
function randomSeed(): number {
  return randomInt(0, 2 ** 26) * 2 ** 27 + randomInt(0, 2 ** 27);
}

export async function narrate<L extends NarrationLineBase>(
  lines: readonly L[],
  options: PrepareNarrationOptions,
  entryDir: string,
): Promise<(NarrationAsset | undefined)[]> {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('prepareNarration(): `concurrency` must be a positive integer');
  }
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
  if (!(timeout > 0)) throw new Error('prepareNarration(): `timeout` must be a positive number of milliseconds');
  const cacheDir = path.resolve(entryDir, options.cacheDir ?? DEFAULT_CACHE_DIR);
  const refresh = options.refresh ?? false;
  const startedAt = Date.now();

  // The whole script, before any request.
  const ids = new Set<string>();
  const jobs = new Map<string, Job>();
  const keys: (string | undefined)[] = [];
  for (const line of lines) {
    if (typeof line.id !== 'string' || line.id === '') {
      throw new Error('prepareNarration(): every line needs a non-empty string `id`');
    }
    if (ids.has(line.id)) throw new NarrationError(line.id, line.speaker, 'config', 'the id is used more than once');
    ids.add(line.id);
    if (line.audio !== undefined) {
      keys.push(undefined);
      continue;
    }
    const resolved = await resolveJob(line, options, entryDir);
    const redo = refresh === true || (Array.isArray(refresh) && refresh.includes(line.id));
    const existing = jobs.get(resolved.key);
    if (!existing) {
      jobs.set(resolved.key, {
        resolved,
        line,
        pinnedSeed: resolved.pinnedSeed,
        pinnedBy: resolved.pinnedSeed === undefined ? undefined : line.id,
        refresh: redo,
      });
    } else {
      existing.refresh ||= redo;
      if (resolved.pinnedSeed !== undefined) {
        if (existing.pinnedSeed !== undefined && existing.pinnedSeed !== resolved.pinnedSeed) {
          throw new NarrationError(
            line.id,
            line.speaker,
            'config',
            `lines "${existing.pinnedBy}" and "${line.id}" say the same with different \`irodori.seed\`, and would overwrite each other's take; give one of them a \`revision\` to keep both`,
          );
        }
        existing.pinnedSeed = resolved.pinnedSeed;
        existing.pinnedBy = line.id;
      }
    }
    keys.push(resolved.key);
  }

  const limit = semaphore(concurrency);
  const voiceMemo = new Map<string, Promise<string>>();
  // A failure every other line would meet too (no key, no server, a refused
  // key) stops the lines still queued, instead of a key prompt per line or
  // a full timeout per line.
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  let fatal: NarrationError | undefined;
  // Called while the failed line still holds its slot, so no queued line starts first.
  const failed = (job: Job, error: unknown): void => {
    if (fatal || stop.signal.aborted || !stopsTheRest(error)) return;
    fatal = toNarrationError(job, error);
    stop.abort(fatal);
  };
  const results = new Map<string, Promise<NarrationAsset>>();
  for (const [key, job] of jobs) {
    results.set(
      key,
      runJob(job, { cacheDir, timeout, signal, startedAt, limit, voiceMemo, failed }).catch((error: unknown) => {
        throw toNarrationError(job, error);
      }),
    );
  }
  const settled = await Promise.allSettled(results.values());
  if (fatal) throw fatal;
  const rejected = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (rejected) throw rejected.reason;
  const assets = new Map<string, NarrationAsset>();
  [...results.keys()].forEach((key, index) => {
    assets.set(key, (settled[index] as PromiseFulfilledResult<NarrationAsset>).value);
  });
  return keys.map((key) => (key === undefined ? undefined : assets.get(key)));
}

interface RunContext {
  cacheDir: string;
  timeout: number;
  signal: AbortSignal | undefined;
  startedAt: number;
  limit: <T>(task: () => Promise<T>) => Promise<T>;
  voiceMemo: Map<string, Promise<string>>;
  /** Told of a synthesis's failure before its slot is given up. */
  failed: (job: Job, error: unknown) => void;
}

async function runJob(job: Job, context: RunContext): Promise<NarrationAsset> {
  const { resolved } = job;
  const asset = (entry: CacheEntry, cached: boolean): NarrationAsset => ({
    audio: entry.wavPath,
    metadata: entry.jsonPath,
    duration: entry.meta.duration,
    spokenText: resolved.text,
    key: resolved.key,
    cached,
    server: resolved.server,
    ...(entry.meta.seed !== undefined ? { seed: entry.meta.seed } : {}),
    spans: entry.meta.spans,
  });
  const fits = (entry: CacheEntry | undefined): entry is CacheEntry =>
    entry !== undefined && (job.pinnedSeed === undefined || entry.meta.seed === job.pinnedSeed);
  /** An entry this call may use: any fitting one, or under refresh only one written since the call began. */
  const usable = async (): Promise<CacheEntry | undefined> => {
    const entry = await readEntry(context.cacheDir, resolved.key);
    if (!fits(entry)) return undefined;
    if (!job.refresh) return entry;
    const written = await stat(entry.jsonPath).then((info) => info.mtimeMs, () => 0);
    return written >= context.startedAt ? entry : undefined;
  };

  if (!job.refresh) {
    const hit = await usable();
    if (hit) return asset(hit, true);
  }
  return withKeyLock(
    context.cacheDir,
    resolved.key,
    { staleMs: LOCK_STALE_MS, signal: context.signal },
    async (heartbeat) => {
      // Another runtime may have written it while this one waited. Under
      // refresh, only what that runtime wrote while this one waited counts,
      // and onWait sees it; a lock this call took means synthesizing again.
      const hit = job.refresh ? undefined : await usable();
      if (hit) return asset(hit, true);
      return context.limit(async () => {
        if (context.signal?.aborted) throw new HttpError('cancelled', resolved.baseUrl, 'cancelled', context.signal.reason);
        let result: Awaited<ReturnType<typeof synthesize>>;
        try {
          const key = await resolveApiKey(resolved.apiKey, context.signal);
          const http = {
            timeoutMs: context.timeout,
            signal: context.signal,
            onProgress: heartbeat,
            ...(key ? { authorization: `Bearer ${key}` } : {}),
          };
          const voiceId = resolved.clip ? await ensureVoice(resolved.baseUrl, resolved.clip, http, context.voiceMemo) : undefined;
          const seed = resolved.server === 'irodori' ? job.pinnedSeed ?? randomSeed() : undefined;
          result = await synthesize(resolved, { http, text: resolved.text, voiceId, seed });
        } catch (error) {
          context.failed(job, error);
          throw error;
        }
        // Do not commit an entry for work the caller gave up on.
        if (context.signal?.aborted) throw new HttpError('cancelled', resolved.baseUrl, 'cancelled', context.signal.reason);
        const wav = encodeWav(result.wav);
        let entry: CacheEntry;
        try {
          entry = await writeEntry(context.cacheDir, resolved.key, wav, {
            input: resolved.keyInput,
            server: resolved.server,
            engine: { baseUrl: resolved.baseUrl },
            duration: durationOf(result.wav),
            spans: result.spans,
            ...(result.seed !== undefined ? { seed: result.seed } : {}),
          });
        } catch (error) {
          throw new NarrationError(
            job.line.id,
            job.line.speaker,
            'write',
            `could not write the cache entry in ${context.cacheDir}: ${error instanceof Error ? error.message : String(error)}`,
            error,
          );
        }
        return asset(entry, false);
      });
    },
    async () => {
      const hit = await usable();
      return hit ? asset(hit, true) : undefined;
    },
  );
}

/** A failure the remaining lines would meet too. */
function stopsTheRest(error: unknown): boolean {
  if (error instanceof ApiKeyError) return true;
  if (error instanceof HttpError) return error.kind === 'unreachable' || error.kind === 'timeout';
  if (error instanceof AdapterError) return error.status === 401 || error.status === 403;
  return false;
}

function toNarrationError(job: Job, error: unknown): NarrationError {
  const { id, speaker } = job.line;
  if (error instanceof NarrationError) return error;
  if (error instanceof AdapterError) {
    const busy = error.code === 'synthesis_queue_timeout'
      ? '; the server is busy: wait, or raise IRODORI_SYNTHESIS_WAIT_TIMEOUT on the server'
      : '';
    return new NarrationError(id, speaker, error.stage, `${error.message}${busy}`, error);
  }
  if (error instanceof HttpError) {
    const hint = error.kind === 'unreachable' ? "; start it or fix the speaker's baseUrl" : '';
    const message = error.kind === 'cancelled' ? 'cancelled' : `${error.message}${hint}`;
    return new NarrationError(id, speaker, 'request', message, error);
  }
  if (error instanceof ApiKeyError) return new NarrationError(id, speaker, 'request', error.message, error);
  if (error instanceof Error && /cancelled/.test(error.message)) {
    return new NarrationError(id, speaker, 'request', 'cancelled', error);
  }
  return new NarrationError(id, speaker, 'write', error instanceof Error ? error.message : String(error), error);
}

function semaphore(size: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (active < size) {
      active += 1;
    } else {
      // The finishing task hands its slot over without releasing it.
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}
