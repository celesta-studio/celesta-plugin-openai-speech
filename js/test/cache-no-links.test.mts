// Filesystems without hard links (exFAT, FAT, some network shares) refuse
// link(); a lock must still be taken there.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, test, vi } from 'vitest';

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    link: async () => {
      throw Object.assign(new Error('operation not permitted, link'), { code: 'EPERM' });
    },
  };
});

const { withKeyLock } = await import('../src/cache.ts');

const dir = mkdtempSync(path.join(tmpdir(), 'openai-speech-nolink-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('a lock is taken where hard links are refused', async () => {
  const result = await withKeyLock(dir, 'k', { staleMs: 30_000 }, async () => {
    assert.ok(existsSync(path.join(dir, 'k.lock')));
    return 'ran';
  });
  assert.equal(result, 'ran');
  assert.equal(existsSync(path.join(dir, 'k.lock')), false);
});

test('two holders still take turns there', async () => {
  const log: string[] = [];
  const work = (name: string) =>
    withKeyLock(dir, 'k2', { staleMs: 30_000, pollMs: 20 }, async () => {
      log.push(`${name} in`);
      await new Promise((resolve) => setTimeout(resolve, 80));
      log.push(`${name} out`);
    });
  await Promise.all([work('a'), work('b')]);
  assert.equal(log[0].split(' ')[0], log[1].split(' ')[0]);
});
