// Where a speaker's API key comes from. The desktop app, started from the
// Dock or Finder, has no login shell's environment, so a file or a password
// manager's CLI is the way that works everywhere.
//
// A key is read only when a line needs the server, never written anywhere,
// and never put in an error: a failing command's stdout (which may be the
// key) is left out of the message.

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';

import { canonicalJson } from './json.ts';
import type { ApiKeySource } from './types.ts';

const COMMAND_TIMEOUT_MS = 120_000;

export class ApiKeyError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ApiKeyError';
  }
}

/** Keys commands gave, by source: a command runs once per process. Failures are not kept. */
const memo = new Map<string, Promise<string>>();

export function resetApiKeyMemo(): void {
  memo.clear();
}

function expandHome(file: string): string {
  if (file === '~') return homedir();
  if (file.startsWith('~/')) return path.join(process.env.HOME || homedir(), file.slice(2));
  return file;
}

export async function resolveApiKey(source: ApiKeySource | undefined, signal?: AbortSignal): Promise<string | undefined> {
  if (source === undefined) return undefined;
  // A file or a variable is cheap to read and may change; only a command,
  // which may ask for Touch ID, is remembered.
  if (!('command' in source)) return read(source, signal);
  const id = canonicalJson(source as never);
  let pending = memo.get(id);
  if (!pending) {
    pending = read(source, signal);
    memo.set(id, pending);
    pending.catch(() => memo.delete(id));
  }
  return pending;
}

async function read(source: ApiKeySource, signal: AbortSignal | undefined): Promise<string> {
  if ('file' in source) {
    const file = expandHome(source.file);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      throw new ApiKeyError(`could not read the API key file ${source.file} (${messageOf(error)})`, error);
    }
    return nonEmpty(text, `the API key file ${source.file}`);
  }
  if ('env' in source) {
    const value = process.env[source.env];
    if (value === undefined || value.trim() === '') {
      throw new ApiKeyError(
        `the environment variable ${source.env} is not set; the desktop app does not see a shell's variables, so prefer apiKey: { file }`,
      );
    }
    return value.trim();
  }
  const [command, ...args] = source.command;
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      command,
      args,
      { shell: false, timeout: COMMAND_TIMEOUT_MS, signal, encoding: 'utf8', windowsHide: true },
      (error, out, stderr) => {
        if (!error) {
          resolve(out);
          return;
        }
        if (signal?.aborted) {
          reject(new ApiKeyError(`the API key command ${command} was cancelled`, signal.reason));
          return;
        }
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(
            new ApiKeyError(
              `the API key command ${command} was not found; give its full path (such as /opt/homebrew/bin/op): the desktop app, started from the Dock or Finder, has only /usr/bin:/bin:/usr/sbin:/sbin on its PATH`,
            ),
          );
          return;
        }
        const detail = String(stderr).trim().slice(0, 500);
        const how = (error as { killed?: boolean }).killed
          ? `was stopped after ${COMMAND_TIMEOUT_MS} ms`
          : typeof (error as { code?: unknown }).code === 'number'
            ? `failed with exit status ${(error as { code: number }).code}`
            : `could not run (${(error as NodeJS.ErrnoException).code ?? 'error'})`;
        // `error.message` repeats the command line and may hold stdout; build our own.
        reject(new ApiKeyError(`the API key command ${command} ${how}${detail ? `: ${detail}` : ''}`));
      },
    );
  });
  return nonEmpty(stdout, `the API key command ${command}`);
}

function nonEmpty(text: string, what: string): string {
  const key = text.trim();
  if (key === '') throw new ApiKeyError(`${what} gave an empty key`);
  return key;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
