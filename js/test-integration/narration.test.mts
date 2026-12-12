// prepareNarration() as Celesta runs it: the plugin built by a checkout's
// build.mts, an entry's prepare() in that checkout's CLI, the lines planned
// with @celesta.studio/character. This also proves the bundled undici runs
// there. The servers are local replays of recorded answers, unless LIVE=1,
// which uses IRODORI_URL and KOKORO_URL instead.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, test } from 'vitest';

import { startReplayServer } from '../test/helpers/replay-server.mts';
import type { ReplayServer } from '../test/helpers/replay-server.mts';
import { buildPlugin, celestaCheckout, removeWorkDir, runEntry, workDir } from './harness.mts';

const live = process.env.LIVE === '1';
const fixture = (name: string) => readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url));
const dir = workDir('narration');
let server: ReplayServer | undefined;
let irodoriUrl = process.env.IRODORI_URL ?? 'http://127.0.0.1:8088';
let kokoroUrl = process.env.KOKORO_URL ?? 'http://127.0.0.1:8880';

beforeAll(async () => {
  if (live) return;
  server = await startReplayServer([
    {
      method: 'POST',
      path: '/v1/audio/speech',
      headers: { 'content-type': 'text/event-stream' },
      body: fixture('irodori-sse-seed42.txt'),
    },
    { method: 'POST', path: '/dev/captioned_speech', body: fixture('kokoro-captioned-ja.json') },
  ]);
  irodoriUrl = server.url;
  kokoroUrl = server.url;
});
afterAll(async () => {
  await server?.close();
  removeWorkDir(dir);
});

const entry = `import * as React from 'react';
import { writeFileSync } from 'node:fs';
import { Composition } from '@celesta.studio/react';
import { planDialogue } from '@celesta.studio/character';
import { prepareNarration } from '@celesta-plugin/celesta-studio.openai-speech';

let frames = 1;

export async function prepare(): Promise<void> {
  const lines = await prepareNarration(
    [
      { id: 'weather', speaker: 'irodori', text: '今日はいい天気ですね。', lipSyncText: 'きょうはいいてんきですね' },
      { id: 'kokoro', speaker: 'kokoro', text: 'こんにちは。' },
      { id: 'kanji', speaker: 'irodori', text: '散歩に行きましょう。' },
    ],
    {
      speakers: {
        irodori: { server: 'irodori', baseUrl: process.env.IRODORI_URL!, voice: 'none', irodori: { voice_caption: '落ち着いた女性の声' } },
        kokoro: { server: 'kokoro', baseUrl: process.env.KOKORO_URL!, voice: 'jf_alpha' },
      },
    },
  );
  const plan = await planDialogue(lines, { fps: 30 });
  frames = plan.durationInFrames;
  const mouths = (index: number) => {
    const track = lines[index].lipSync!;
    const shapes = new Set<string>();
    for (let t = 0; t < track.durationInSeconds; t += 0.02) shapes.add(track.mouthAtSeconds(t));
    return [...shapes].sort();
  };
  writeFileSync(
    process.env.OUT_FILE!,
    JSON.stringify({
      frames,
      cached: lines.map((line) => line.narration?.cached),
      seeds: lines.map((line) => line.narration?.seed ?? null),
      mouths: [mouths(0), mouths(1), mouths(2)],
    }),
  );
}

export default function Root() {
  return <Composition width={16} height={16} fps={30} durationInFrames={frames} />;
}
`;

interface Out {
  frames: number;
  cached: boolean[];
  seeds: (number | null)[];
  mouths: string[][];
}

async function runOnce(): Promise<{ out: Out; stderr: string }> {
  const checkout = celestaCheckout();
  const plugins = await buildPlugin(checkout);
  const entryPath = path.join(dir, 'entry.tsx');
  const outFile = path.join(dir, 'out.json');
  writeFileSync(entryPath, entry);
  const { firstLine, stderr } = await runEntry(checkout, plugins, entryPath, {
    OUT_FILE: outFile,
    IRODORI_URL: irodoriUrl,
    KOKORO_URL: kokoroUrl,
  });
  assert.equal((firstLine as { error?: unknown }).error, undefined, `${JSON.stringify(firstLine)}\n${stderr}`);
  return { out: JSON.parse(readFileSync(outFile, 'utf8')) as Out, stderr };
}

test('lines are narrated, planned, and lip-synced in prepare(), then read from the cache', async () => {
  const first = await runOnce();
  assert.ok(first.out.frames > 30, `frames: ${first.out.frames}`);
  assert.deepEqual(first.out.cached, [false, false, false]);
  assert.ok(Number.isSafeInteger(first.out.seeds[0]));
  assert.equal(first.out.seeds[1], null);
  // lipSyncText gives vowel shapes; kanji without it only opens and closes.
  assert.ok(first.out.mouths[0].filter((shape) => 'aiueo'.includes(shape)).length >= 2, `mouths: ${first.out.mouths[0]}`);
  assert.deepEqual(
    first.out.mouths[2].filter((shape) => shape !== 'closed'),
    first.out.mouths[2].includes('a') ? ['a'] : [],
  );
  const warnings = first.stderr.split('\n').filter((line) => line.includes('open and close'));
  assert.equal(warnings.length, 1, first.stderr);
  assert.match(warnings[0], /"kanji"/);
  assert.doesNotMatch(warnings[0], /"weather"/);

  const requests = server?.requests.length ?? 0;
  const second = await runOnce();
  assert.deepEqual(second.out.cached, [true, true, true]);
  if (!live) assert.equal(server!.requests.length, requests);
});
