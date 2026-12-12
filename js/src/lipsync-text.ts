// What the waveform lip sync takes its vowels from, and how its per-hop
// mouth shapes become keyframes. Celesta's character package does the
// waveform analysis; this part needs none of it.

import type { NarrationLineBase } from './types.ts';

/**
 * The text the mouth's vowels come from: `lipSyncText`, else `spokenText`,
 * else `text` (or '' when that is not a string), and whether it has kanji,
 * whose vowels cannot be told.
 */
export function chooseLipSyncText(line: NarrationLineBase): { text: string; hasKanji: boolean } {
  const chosen = line.lipSyncText ?? line.spokenText ?? line.text;
  // Irodori-TTS v5's tags, `[soft giggle]` and `<whisper>…</whisper>`, are
  // not spoken; their romaji would read as vowels.
  const text = typeof chosen === 'string' ? chosen.replace(/\[[^[\]]*\]|<\/?[A-Za-z][A-Za-z_-]*>/g, '') : '';
  return { text, hasKanji: /\p{Script=Han}/u.test(text) };
}

/** One keyframe at each change of the per-hop mouth shapes, from hop 0. */
export function timelineToKeyframes<M extends string>(
  timeline: readonly M[],
  hopHz: number,
): { seconds: number; mouth: M }[] {
  const keyframes: { seconds: number; mouth: M }[] = [];
  timeline.forEach((mouth, index) => {
    if (index === 0 || mouth !== timeline[index - 1]) keyframes.push({ seconds: index / hopHz, mouth });
  });
  return keyframes;
}
