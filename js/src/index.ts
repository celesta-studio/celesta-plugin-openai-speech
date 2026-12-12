// The plugin's module: prepareNarration() narrates a script through an
// OpenAI-compatible speech server (Irodori-TTS-Server, Kokoro-FastAPI, or
// any server of POST /v1/audio/speech) during an entry's prepare(), caches
// every line on disk, and gives each line a waveform lip sync, for
// planDialogue(). Frame rendering never touches a server.
//
// Nothing here writes to stdout, which carries the bridge protocol;
// warnings go through console.warn, which Celesta's CLI sends to stderr.

import { readFile } from 'node:fs/promises';

import { buildEnvelope, decodeWav, lipSyncFromKeyframes, lipSyncTimeline, vowelShapes } from '@celesta.studio/character';
import type { DialogueLine, LipSyncTrack } from '@celesta.studio/character';

import { chooseLipSyncText, timelineToKeyframes } from './lipsync-text.ts';
import { narrate } from './narrate.ts';
import type { NarrationAsset, NarrationLineBase, PrepareNarrationOptions } from './types.ts';

export { NarrationError } from './errors.ts';
export type { NarrationStage } from './errors.ts';
export type * from './types.ts';

/** The rate the waveform is analysed at: `buildEnvelope()`'s default. */
const HOP_HZ = 100;

/** One script line for `prepareNarration()`; every other field is passed through. */
export type SpeechNarrationLine = DialogueLine & NarrationLineBase;

/** A line as `prepareNarration()` returns it: ready for `planDialogue()`. */
export type NarratedLine<L extends SpeechNarrationLine = SpeechNarrationLine> = L & {
  audio: string;
  /** Absent on lines that brought their own `audio`, which keep their own `lipSync`. */
  narration?: NarrationAsset;
};

/**
 * Synthesizes every line without `audio` with its speaker's voice and returns
 * the lines with `audio`, `lipSync`, and `narration` set, in the same order,
 * for `planDialogue()`. Call it from `prepare()`.
 *
 * ```ts
 * const lines = await prepareNarration([
 *   { id: 'intro', speaker: 'narrator', text: '今日はいい天気ですね。', lipSyncText: 'きょうはいいてんきですね' },
 * ], {
 *   speakers: {
 *     narrator: { server: 'irodori', baseUrl: 'http://127.0.0.1:8088', voice: 'none', irodori: { voice_caption: '落ち着いた女性の声' } },
 *   },
 * });
 * plan = await planDialogue(lines, { fps: 30 });
 * ```
 *
 * A line with `audio` is passed through as it is. Lines with the same key
 * share one synthesis. When a line fails the call rejects with a
 * `NarrationError` once the lines in flight settle; lines that succeeded
 * stay cached, so running again redoes only the failed ones.
 */
export async function prepareNarration<L extends SpeechNarrationLine>(
  lines: readonly L[],
  options: PrepareNarrationOptions,
): Promise<NarratedLine<L>[]> {
  const entryDir = process.env.CELESTA_REACT_ENTRY_DIR ?? process.cwd();
  const assets = await narrate(lines, options, entryDir);
  const withoutVowels: string[] = [];
  const narrated = await Promise.all(
    lines.map(async (line, index): Promise<NarratedLine<L>> => {
      const asset = assets[index];
      if (!asset) return line as NarratedLine<L>;
      let lipSync = line.lipSync;
      if (lipSync === undefined && options.lipSync !== false) {
        const { text, hasKanji } = chooseLipSyncText(line);
        const noVowels = !hasKanji && vowelShapes(text).length === 0;
        if (hasKanji) withoutVowels.push(`"${line.id}" (kanji; give it a kana lipSyncText)`);
        else if (noVowels) withoutVowels.push(`"${line.id}" (no kana or romaji vowels)`);
        lipSync = await waveformLipSync(asset, hasKanji || noVowels ? '' : text);
      }
      return { ...line, audio: asset.audio, ...(lipSync ? { lipSync } : {}), narration: asset };
    }),
  );
  if (withoutVowels.length > 0) {
    console.warn(`prepareNarration(): these lines' mouths only open and close: ${withoutVowels.join(', ')}`);
  }
  return narrated;
}

/** The mouth for a cached WAV, built on every run so that `lipSyncText` edits need no synthesis. */
async function waveformLipSync(asset: NarrationAsset, vowels: string): Promise<LipSyncTrack> {
  const timeline = lipSyncTimeline(buildEnvelope(decodeWav(await readFile(asset.audio)), HOP_HZ), vowels);
  return lipSyncFromKeyframes(timelineToKeyframes(timeline, HOP_HZ), asset.duration);
}
