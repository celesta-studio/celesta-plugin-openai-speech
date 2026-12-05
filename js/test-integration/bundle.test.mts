// The plugin bundles undici, a CommonJS package that `require`s Node's
// modules. This checks that the bundle runs where Celesta runs it: built by
// build.mts (an ESM bundle) and loaded by the CLI for an entry.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, test } from 'vitest';

import { startReplayServer } from '../test/helpers/replay-server.mts';
import { buildPlugin, celestaCheckout, removeWorkDir, runEntry, workDir } from './harness.mts';

const dir = workDir('bundle');
afterAll(() => removeWorkDir(dir));

const entry = `import * as React from 'react';
import { writeFileSync } from 'node:fs';
import { Composition } from '@celesta.studio/react';
import { probe } from '@celesta-plugin/celesta-studio.openai-speech';

export async function prepare(): Promise<void> {
  writeFileSync(process.env.OUT_FILE!, String(await probe(process.env.PROBE_URL!)));
}

export default function Root() {
  return <Composition width={16} height={16} fps={30} durationInFrames={1} />;
}
`;

test('a request through the bundled undici succeeds in prepare()', async () => {
  const checkout = celestaCheckout();
  const server = await startReplayServer([{ method: 'GET', path: '/ping', status: 204 }]);
  try {
    const plugins = await buildPlugin(checkout);
    const entryPath = path.join(dir, 'entry.tsx');
    const outFile = path.join(dir, 'out.txt');
    writeFileSync(entryPath, entry);
    const { firstLine, stderr } = await runEntry(checkout, plugins, entryPath, {
      OUT_FILE: outFile,
      PROBE_URL: `${server.url}/ping`,
    });
    assert.equal((firstLine as { error?: unknown }).error, undefined, `${JSON.stringify(firstLine)}\n${stderr}`);
    assert.equal(readFileSync(outFile, 'utf8'), '204');
  } finally {
    await server.close();
  }
});
