import assert from 'node:assert/strict';
import { test } from 'vitest';

import { concatWavs, durationOf, encodeWav, parseWav } from '../src/wav.ts';
import type { PcmWav } from '../src/wav.ts';

function silence(seconds: number, sampleRate = 48000, channels = 1, bitsPerSample = 16): PcmWav {
  const frames = Math.round(seconds * sampleRate);
  const data = new Uint8Array(frames * channels * (bitsPerSample / 8));
  for (let i = 0; i < data.length; i += 1) data[i] = i % 251;
  return { sampleRate, channels, format: 1, bitsPerSample, data };
}

/** A WAV whose data chunk declares `declared` bytes but holds the samples of `wav`. */
function withDeclaredSize(wav: PcmWav, declared: number): Uint8Array {
  const bytes = encodeWav(wav);
  new DataView(bytes.buffer).setUint32(40, declared, true);
  return bytes;
}

test('an encoded WAV parses back to the same samples', () => {
  const wav = silence(0.1);
  const parsed = parseWav(encodeWav(wav));
  assert.deepEqual({ ...parsed, data: undefined }, { ...wav, data: undefined });
  assert.deepEqual(parsed.data, wav.data);
  assert.equal(durationOf(parsed), 0.1);
});

test('a data size of 0xFFFFFFFF runs to the end of the file', () => {
  const wav = silence(0.05);
  const parsed = parseWav(withDeclaredSize(wav, 0xffffffff));
  assert.equal(parsed.data.length, wav.data.length);
});

test('a data size of 0 with samples after it runs to the end of the file', () => {
  const wav = silence(0.05);
  const parsed = parseWav(withDeclaredSize(wav, 0));
  assert.equal(parsed.data.length, wav.data.length);
});

test('a trailing partial frame is dropped', () => {
  const wav = silence(0.01);
  const bytes = encodeWav(wav);
  const longer = new Uint8Array(bytes.length + 1);
  longer.set(bytes);
  const parsed = parseWav(withDeclaredSizeBytes(longer, 0xffffffff));
  assert.equal(parsed.data.length, wav.data.length);
});

function withDeclaredSizeBytes(bytes: Uint8Array, declared: number): Uint8Array {
  new DataView(bytes.buffer).setUint32(40, declared, true);
  return bytes;
}

test('a format that is not PCM is refused', () => {
  const bytes = encodeWav(silence(0.01));
  new DataView(bytes.buffer).setUint16(20, 2, true);
  assert.throws(() => parseWav(bytes), /not PCM/);
});

test('bytes that are not a WAV are refused', () => {
  assert.throws(() => parseWav(new TextEncoder().encode('ID3 an mp3')), /not a WAV/);
});

test('concatWavs joins the samples and gives each part its span', () => {
  const { wav, spans } = concatWavs([silence(0.5), silence(1), silence(0.25)]);
  assert.deepEqual(spans, [
    { start: 0, end: 0.5 },
    { start: 0.5, end: 1.5 },
    { start: 1.5, end: 1.75 },
  ]);
  assert.equal(durationOf(wav), 1.75);
});

test('concatWavs refuses parts that differ in sample rate, channels, format, or bits', () => {
  assert.throws(() => concatWavs([silence(0.1), silence(0.1, 24000)]), /sample rate/);
  assert.throws(() => concatWavs([silence(0.1), silence(0.1, 48000, 2)]), /channels/);
  assert.throws(() => concatWavs([silence(0.1), { ...silence(0.1, 48000, 1, 32), format: 3 }]), /format|bits/);
  assert.throws(() => concatWavs([silence(0.1), silence(0.1, 48000, 1, 24)]), /bits/);
});

test('concatWavs of nothing is refused', () => {
  assert.throws(() => concatWavs([]), /no audio/);
});
