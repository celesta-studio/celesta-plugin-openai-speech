import assert from 'node:assert/strict';
import { test } from 'vitest';

import { chooseLipSyncText, timelineToKeyframes } from '../src/lipsync-text.ts';

test('lipSyncText comes first, then spokenText, then text', () => {
  assert.equal(chooseLipSyncText({ id: 'a', text: 't', spokenText: 's', lipSyncText: 'l' }).text, 'l');
  assert.equal(chooseLipSyncText({ id: 'a', text: 't', spokenText: 's' }).text, 's');
  assert.equal(chooseLipSyncText({ id: 'a', text: 't' }).text, 't');
  assert.equal(chooseLipSyncText({ id: 'a', text: { rich: true } }).text, '');
});

test('kanji anywhere in the chosen text is reported, lipSyncText included', () => {
  assert.equal(chooseLipSyncText({ id: 'a', text: '今日' }).hasKanji, true);
  assert.equal(chooseLipSyncText({ id: 'a', text: 'x', lipSyncText: '今日' }).hasKanji, true);
  assert.equal(chooseLipSyncText({ id: 'a', text: '今日', lipSyncText: 'きょう' }).hasKanji, false);
});

test("Irodori-TTS v5's tags are left out of the text the vowels come from", () => {
  const chosen = chooseLipSyncText({ id: 'a', text: 'x', spokenText: '[soft giggle]えへへ、<whisper>ないしょ</whisper>' });
  assert.equal(chosen.text, 'えへへ、ないしょ');
  assert.equal(chosen.hasKanji, false);
});

test('the timeline becomes a keyframe at each change', () => {
  assert.deepEqual(timelineToKeyframes(['closed', 'a', 'a', 'i'], 100), [
    { seconds: 0, mouth: 'closed' },
    { seconds: 0.01, mouth: 'a' },
    { seconds: 0.03, mouth: 'i' },
  ]);
  assert.deepEqual(timelineToKeyframes([], 100), []);
});
