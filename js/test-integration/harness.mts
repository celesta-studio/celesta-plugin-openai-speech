// Runs the plugin as Celesta runs it: built by scripts/package.mts against a
// Celesta checkout's project types, and loaded by that checkout's CLI (the
// process the editor and the exporter start) for an entry whose prepare()
// uses it.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { durationOf, parseWav } from '../src/wav.ts';

/** The repository root: plugin.json is here. */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workRoot = path.join(repoRoot, 'js/test-integration/.work');

/** The Celesta checkout from CELESTA_CHECKOUT. */
export function celestaCheckout(): string {
  const checkout = process.env.CELESTA_CHECKOUT;
  if (!checkout) {
    throw new Error(
      'set CELESTA_CHECKOUT to a Celesta checkout, after `pnpm install && pnpm run build:runtime` in it',
    );
  }
  return path.resolve(checkout);
}

/** A fresh directory under js/test-integration/.work for one test. */
export function workDir(name: string): string {
  mkdirSync(workRoot, { recursive: true });
  return mkdtempSync(path.join(workRoot, `${name}-`));
}

export function removeWorkDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${command} ${args.join(' ')} exited with ${code}:\n${output}`));
    });
  });
}

let built: Promise<string> | undefined;

/** Builds the plugin with scripts/package.mts, once per test run; returns the directory for CELESTA_PLUGIN_PATH. */
export function buildPlugin(checkout: string): Promise<string> {
  built ??= (async () => {
    const out = path.join(workRoot, 'dist');
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    await run(process.execPath, [path.join(repoRoot, 'scripts/package.mts'), '--celesta', checkout, '--out', out], {
      cwd: repoRoot,
    });
    return path.join(out, 'plugin');
  })();
  return built;
}

export interface EntryRun {
  /** The CLI's first protocol line: the composition's manifest, or `{ error }`. */
  firstLine: unknown;
  stderr: string;
}

/**
 * Answers a `probeMedia` request as the Rust bridge would for a WAV:
 * planDialogue() asks it for each line's length.
 */
function probeAnswer(file: string): string {
  try {
    const seconds = durationOf(parseWav(readFileSync(file)));
    return JSON.stringify({ media: { durationSeconds: seconds, audio: [{ durationSeconds: seconds }] } });
  } catch (error) {
    return JSON.stringify({ error: `cannot probe ${file}: ${error instanceof Error ? error.message : String(error)}` });
  }
}

/**
 * Starts the checkout's CLI on `entry`, answers its media probes, reads its
 * first other stdout line (written after prepare() and the mount: the
 * manifest or an error), then closes stdin so it exits.
 */
export function runEntry(
  checkout: string,
  pluginPath: string,
  entry: string,
  env: Record<string, string> = {},
): Promise<EntryRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(checkout, 'packages/cli/dist/cli.js'), entry], {
      cwd: path.dirname(entry),
      env: { ...process.env, CELESTA_PLUGIN_PATH: pluginPath, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    let firstLine: unknown;
    let settled = false;
    child.stderr.on('data', (data) => (stderr += data));
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (firstLine !== undefined) return;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        message = line;
      }
      const probe = (message as { probeMedia?: { path?: string } } | null)?.probeMedia;
      if (probe?.path !== undefined) {
        child.stdin.write(`${probeAnswer(probe.path)}\n`);
        return;
      }
      firstLine = message;
      child.stdin.end();
    });
    child.on('error', (error) => {
      settled = true;
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (firstLine === undefined) {
        reject(new Error(`the CLI exited with ${code} before writing a line:\n${stderr}`));
      } else {
        resolve({ firstLine, stderr });
      }
    });
  });
}
