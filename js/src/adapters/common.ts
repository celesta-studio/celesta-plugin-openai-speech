// What every adapter shares: its result, its errors, and reading an error answer.

import type { ResolvedJob } from '../config.ts';
import type { HttpOptions } from '../http.ts';
import { displayUrl } from '../http.ts';
import type { SpeechSpan } from '../types.ts';
import { parseWav } from '../wav.ts';
import type { PcmWav } from '../wav.ts';

export interface SynthesisResult {
  wav: PcmWav;
  spans: SpeechSpan[];
  /** The seed the take was made with (Irodori). */
  seed?: number;
}

export interface AdapterContext {
  /** Its `onProgress` is called for every chunk the server sends. */
  http: HttpOptions;
  /** What the server reads. */
  text: string;
  /** The uploaded reference clip's voice id, for a `voice: { file }` job. */
  voiceId?: string;
  /** Irodori's seed for the whole take. */
  seed?: number;
}

/** A server answered, but not with usable audio. */
export class AdapterError extends Error {
  readonly stage: 'request' | 'decode';
  readonly status?: number;
  /** The server's own error code, e.g. Irodori's 'synthesis_queue_timeout'. */
  readonly code?: string;

  constructor(stage: 'request' | 'decode', message: string, options: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AdapterError';
    this.stage = stage;
    this.status = options.status;
    this.code = options.code;
  }
}

/** Where the job's request goes, and how messages name it (origin and path only). */
export function endpoint(job: ResolvedJob): { url: string; where: string } {
  const url = `${job.baseUrl}${job.path}`;
  return { url, where: displayUrl(url) };
}

/** The error for a non-2xx answer: its status, its first 500 bytes, and an OpenAI-style error code if it has one. */
export function statusError(url: string, status: number, body: Uint8Array | undefined): AdapterError {
  const text = body ? new TextDecoder().decode(body.subarray(0, 500)).trim() : '';
  let code: string | undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { error?: { code?: unknown } };
    if (typeof parsed?.error?.code === 'string') code = parsed.error.code;
  } catch {
    // Not JSON: the text is the detail.
  }
  return new AdapterError('request', `${displayUrl(url)} answered ${status}${text ? `: ${text}` : ''}`, { status, code });
}

export function decodeWav(bytes: Uint8Array, what: string): PcmWav {
  try {
    return parseWav(bytes);
  } catch (error) {
    throw new AdapterError('decode', `${what} is not usable audio (${error instanceof Error ? error.message : String(error)})`, {
      cause: error,
    });
  }
}

export function isOk(status: number): boolean {
  return status >= 200 && status < 300;
}
