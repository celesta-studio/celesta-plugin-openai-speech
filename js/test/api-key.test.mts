import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, test } from 'vitest';

import { ApiKeyError, resetApiKeyMemo, resolveApiKey } from '../src/api-key.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'openai-speech-key-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => resetApiKeyMemo());

const home = process.env.HOME;
afterEach(() => {
  process.env.HOME = home;
  delete process.env.OPENAI_SPEECH_TEST_KEY;
});

/** A node command that appends a line to `counter` each time it runs, then does `script`. */
function counted(counter: string, script: string): string[] {
  return [process.execPath, '-e', `require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'x\\n'); ${script}`];
}
const runs = (counter: string) => readFileSync(counter, 'utf8').split('\n').filter(Boolean).length;

test('no source gives no key', async () => {
  assert.equal(await resolveApiKey(undefined), undefined);
});

test('a key file under ~ is read and trimmed', async () => {
  process.env.HOME = dir;
  writeFileSync(path.join(dir, 'key'), 'key\n');
  assert.equal(await resolveApiKey({ file: '~/key' }), 'key');
});

test('a missing key file fails naming it', async () => {
  await assert.rejects(resolveApiKey({ file: path.join(dir, 'nope') }), (error: unknown) => {
    assert.ok(error instanceof ApiKeyError);
    assert.match(error.message, /file.*nope/);
    return true;
  });
});

test('an environment variable is read, and an unset one fails naming it', async () => {
  process.env.OPENAI_SPEECH_TEST_KEY = 'from-env';
  assert.equal(await resolveApiKey({ env: 'OPENAI_SPEECH_TEST_KEY' }), 'from-env');
  delete process.env.OPENAI_SPEECH_TEST_KEY;
  await assert.rejects(resolveApiKey({ env: 'OPENAI_SPEECH_TEST_KEY' }), /OPENAI_SPEECH_TEST_KEY/);
});

test("a command's trimmed stdout is the key, and it runs once", async () => {
  const counter = path.join(dir, 'once');
  const source = { command: counted(counter, 'process.stdout.write(" k ")') };
  assert.equal(await resolveApiKey(source), 'k');
  assert.equal(await resolveApiKey(source), 'k');
  assert.equal(runs(counter), 1);
});

test('a failing command reports its exit status and stderr, and runs again next time', async () => {
  const counter = path.join(dir, 'failing');
  const source = { command: counted(counter, 'process.stderr.write("nope"); process.exit(3)') };
  await assert.rejects(resolveApiKey(source), /exit.*3.*nope/);
  await assert.rejects(resolveApiKey(source), /nope/);
  assert.equal(runs(counter), 2);
});

test("a failing command's stdout never reaches the error", async () => {
  await assert.rejects(
    resolveApiKey({ command: [process.execPath, '-e', 'process.stdout.write("secret"); process.exit(1)'] }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    },
  );
});

test('a command that cannot be found asks for its full path', async () => {
  await assert.rejects(resolveApiKey({ command: ['openai-speech-no-such-command'] }), /full path.*PATH/);
});

test('a command that prints nothing fails', async () => {
  await assert.rejects(resolveApiKey({ command: [process.execPath, '-e', ''] }), /empty/);
});

test('an aborted signal stops the command', async () => {
  const controller = new AbortController();
  const pending = resolveApiKey({ command: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'] }, controller.signal);
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(pending, /cancel/);
});
