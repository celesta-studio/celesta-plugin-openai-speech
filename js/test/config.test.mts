import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, test } from 'vitest';

import { resolveJob } from '../src/config.ts';
import { NarrationError } from '../src/errors.ts';
import { canonicalJson } from '../src/json.ts';
import type { NarrationLineBase, PrepareNarrationOptions, SpeechVoice } from '../src/types.ts';

const entryDir = mkdtempSync(path.join(tmpdir(), 'openai-speech-config-'));
afterAll(() => rmSync(entryDir, { recursive: true, force: true }));

const irodori: SpeechVoice = { server: 'irodori', baseUrl: 'http://127.0.0.1:8088' };

function resolve(voice: SpeechVoice, line: Partial<NarrationLineBase> = {}, options: Partial<PrepareNarrationOptions> = {}) {
  return resolveJob({ id: 'a', speaker: 's', text: 'こんにちは。', ...line }, { speakers: { s: voice }, ...options }, entryDir);
}

async function configError(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof NarrationError, `expected a NarrationError, got ${String(error)}`);
    assert.equal(error.stage, 'config');
    assert.equal(error.lineId, 'a');
    assert.match(error.message, pattern);
    return;
  }
  assert.fail(`expected a config error matching ${pattern}`);
}

test('an Irodori speaker becomes a speech request with its seed held apart', async () => {
  const job = await resolve({ ...irodori, irodori: { voice_caption: 'x', seed: 42, num_steps: 8 } });
  assert.equal(job.server, 'irodori');
  assert.equal(job.path, '/v1/audio/speech');
  assert.equal(job.baseUrl, 'http://127.0.0.1:8088');
  assert.equal(job.text, 'こんにちは。');
  assert.equal(job.body.model, 'irodori-tts');
  assert.deepEqual(job.body.irodori, { voice_caption: 'x', num_steps: 8 });
  assert.equal(job.pinnedSeed, 42);
});

test('the seed is not part of the key, the other settings are', async () => {
  const a = await resolve({ ...irodori, irodori: { voice_caption: 'x', seed: 1 } });
  const b = await resolve({ ...irodori, irodori: { voice_caption: 'x', seed: 2 } });
  const c = await resolve({ ...irodori, irodori: { voice_caption: 'y', seed: 1 } });
  assert.equal(a.key, b.key);
  assert.notEqual(a.key, c.key);
  assert.match(a.key, /^[0-9a-f]{32}$/);
});

test('the order settings are written in does not change the key', async () => {
  const a = await resolve({ ...irodori, irodori: { voice_caption: 'x', num_steps: 8 }, speed: 1.2 });
  const b = await resolve({ speed: 1.2, irodori: { num_steps: 8, voice_caption: 'x' }, baseUrl: irodori.baseUrl, server: 'irodori' });
  assert.equal(a.key, b.key);
});

test('the key holds neither the API key source nor the base URL', async () => {
  const a = await resolve({ ...irodori, apiKey: { env: 'SECRET_SOURCE' } });
  const b = await resolve({ ...irodori, baseUrl: 'https://gpu.example/irodori' });
  assert.equal(a.key, b.key);
  assert.doesNotMatch(canonicalJson(a.keyInput), /SECRET_SOURCE|8088/);
});

test('the revisions of the voice, the line, and the script change the key', async () => {
  const plain = await resolve(irodori);
  const voice = await resolve({ ...irodori, revision: '1' });
  const line = await resolve(irodori, { voice: { revision: '1' } });
  const script = await resolve(irodori, {}, { revision: '1' });
  assert.equal(new Set([plain.key, voice.key, line.key, script.key]).size, 4);
});

test('an unknown Irodori field fails and points at extraBody', async () => {
  await configError(resolve({ ...irodori, irodori: { cfg_scale_txt: 1 } as never }), /unknown field `irodori\.cfg_scale_txt`.*extraBody/);
});

test('Irodori fields are checked against their types', async () => {
  await configError(resolve({ ...irodori, irodori: { num_steps: 1.5 } }), /`irodori\.num_steps`.*integer/);
  await configError(resolve({ ...irodori, irodori: { style_caption: 3 as never } }), /`irodori\.style_caption`.*string/);
  await configError(resolve({ ...irodori, irodori: { t_schedule_mode: 'fast' as never } }), /linear.*sway/);
  await configError(resolve({ ...irodori, irodori: { ref_wavs: ['a', 1] as never } }), /`irodori\.ref_wavs`/);
  await configError(resolve({ ...irodori, irodori: { cfg_scale_text: Number.NaN } }), /`irodori\.cfg_scale_text`.*number/);
});

test("Irodori-TTS v4's options are refused, naming v5's", async () => {
  await configError(resolve({ ...irodori, irodori: { caption: 'x' } as never }), /`irodori\.caption`.*v4.*voice_caption.*style_caption/);
  await configError(resolve({ ...irodori, irodori: { cfg_scale_caption: 3 } as never }), /cfg_scale_voice/);
  await configError(resolve({ ...irodori, irodori: { cfg_guidance_mode: 'joint' } as never }), /independent.*alternating/);
});

test("a v4 server's caption can still be sent through extraBody", async () => {
  const job = await resolve({ ...irodori, extraBody: { irodori: { caption: 'x' } } });
  assert.deepEqual(job.body.irodori, { caption: 'x' });
});

test('v5 options are typed', async () => {
  const job = await resolve({
    ...irodori,
    irodori: { voice_caption: 'v', style_caption: 's', cfg_scale_tag: 5, speaker_uncond_mode: 'noise', max_style_len: 64 },
  });
  assert.deepEqual(job.body.irodori, { voice_caption: 'v', style_caption: 's', cfg_scale_tag: 5, speaker_uncond_mode: 'noise', max_style_len: 64 });
  await configError(resolve({ ...irodori, irodori: { speaker_uncond_mode: 'zero' as never } }), /mask.*noise/);
});

test('a seed must be a safe integer', async () => {
  await configError(resolve({ ...irodori, irodori: { seed: 2 ** 53 } }), /safe integer/);
});

test('extraBody may not set what a typed field covers', async () => {
  await configError(resolve({ ...irodori, extraBody: { model: 'x' } }), /use `model`/);
  await configError(resolve({ ...irodori, extraBody: { irodori: { voice_caption: 'x' } } }), /use `irodori\.voice_caption`/);
  await configError(resolve({ ...irodori, extraBody: { speed: 2 } }), /use `speed`/);
});

test('extraBody carries fields the plugin does not know', async () => {
  const job = await resolve({ ...irodori, irodori: { voice_caption: 'x' }, extraBody: { foo: { bar: 1 }, irodori: { new_option: true } } });
  assert.deepEqual(job.body.foo, { bar: 1 });
  assert.deepEqual(job.body.irodori, { voice_caption: 'x', new_option: true });
});

test('fields the plugin owns are refused', async () => {
  await configError(resolve({ ...irodori, extraBody: { response_format: 'mp3' } }), /`response_format` is owned by the plugin/);
  await configError(resolve({ ...irodori, extraBody: { input: 'x' } }), /`input` is owned by the plugin/);
  const kokoro: SpeechVoice = { server: 'kokoro', baseUrl: 'http://127.0.0.1:8880', voice: 'jf_alpha' };
  await configError(resolve({ ...kokoro, extraBody: { stream: true } }), /`stream` is owned by the plugin/);
  await configError(resolve({ ...kokoro, extraBody: { return_timestamps: false } }), /`return_timestamps` is owned by the plugin/);
});

test('unknown voice fields fail and name the known ones', async () => {
  await configError(resolve({ ...irodori, captions: 'x' } as never), /unknown field `captions`.*`irodori`/);
});

test('trailing slashes of the base URL are trimmed and its path kept', async () => {
  const job = await resolve({ ...irodori, baseUrl: 'https://h.example/irodori/' });
  assert.equal(job.baseUrl, 'https://h.example/irodori');
});

test('a base URL may not carry credentials', async () => {
  await configError(resolve({ ...irodori, baseUrl: 'https://user:hunter2@h.example' }), /credentials.*apiKey/);
  try {
    await resolve({ ...irodori, baseUrl: 'https://user:hunter2@h.example' });
  } catch (error) {
    assert.doesNotMatch((error as Error).message, /hunter2/);
  }
});

test('a base URL may not carry a query or a fragment', async () => {
  await configError(resolve({ ...irodori, baseUrl: 'https://h.example/irodori?token=abc' }), /query/);
  await configError(resolve({ ...irodori, baseUrl: 'https://h.example/#x' }), /query|fragment/);
});

test("a base URL ending in /v1 is refused, since the plugin adds /v1 itself", async () => {
  await configError(resolve({ ...irodori, baseUrl: 'https://api.example.com/v1/' }), /without `\/v1`/);
});

test('a base URL must be http or https', async () => {
  await configError(resolve({ ...irodori, baseUrl: 'ftp://h.example' }), /baseUrl/);
  await configError(resolve({ ...irodori, baseUrl: 'not a url' }), /baseUrl/);
});

test("a line's voice is merged over its speaker's", async () => {
  const job = await resolve(
    { ...irodori, irodori: { voice_caption: 'a', num_steps: 8 } },
    { voice: { irodori: { voice_caption: 'b' } } },
  );
  assert.deepEqual(job.body.irodori, { voice_caption: 'b', num_steps: 8 });
});

test("a line's voice may not change the server", async () => {
  await configError(resolve(irodori, { voice: { server: 'kokoro' } as never }), /server/);
});

test('a reference clip is hashed from the entry directory', async () => {
  writeFileSync(path.join(entryDir, 'clip.wav'), 'one');
  const one = await resolve({ ...irodori, voice: { file: 'clip.wav' } });
  assert.equal(one.clip?.fileName, 'clip.wav');
  assert.equal(one.clip?.path, path.join(entryDir, 'clip.wav'));
  assert.match(one.clip?.sha256 ?? '', /^[0-9a-f]{64}$/);
  assert.equal(one.body.voice, undefined);
  writeFileSync(path.join(entryDir, 'clip.wav'), 'two');
  const two = await resolve({ ...irodori, voice: { file: 'clip.wav' } });
  assert.notEqual(one.key, two.key);
});

test('a missing reference clip fails', async () => {
  await configError(resolve({ ...irodori, voice: { file: 'missing.wav' } }), /missing\.wav/);
});

test('a Kokoro speaker uses the captioned endpoint', async () => {
  const job = await resolve({ server: 'kokoro', baseUrl: 'http://127.0.0.1:8880', voice: 'jf_alpha', lang_code: 'j' });
  assert.equal(job.path, '/dev/captioned_speech');
  assert.equal(job.body.model, 'kokoro');
  assert.equal(job.body.voice, 'jf_alpha');
  assert.equal(job.body.lang_code, 'j');
});

test('Kokoro normalization options are booleans by name', async () => {
  const kokoro: SpeechVoice = { server: 'kokoro', baseUrl: 'http://127.0.0.1:8880', voice: 'jf_alpha' };
  await configError(resolve({ ...kokoro, normalization_options: { normalise: true } as never }), /normalization_options\.normalise/);
  await configError(resolve({ ...kokoro, normalization_options: { normalize: 'yes' as never } }), /boolean/);
});

test('a generic speaker needs a model and a voice', async () => {
  await configError(resolve({ server: 'generic', baseUrl: 'http://h', voice: 'v' } as never), /`model`/);
  await configError(resolve({ server: 'generic', baseUrl: 'http://h', model: 'm' } as never), /`voice`/);
  const job = await resolve({ server: 'generic', baseUrl: 'http://h', model: 'm', voice: 'v', instructions: 'calm' });
  assert.equal(job.path, '/v1/audio/speech');
  assert.deepEqual(job.body, { model: 'm', voice: 'v', instructions: 'calm' });
});

test('speed is between 0.25 and 4', async () => {
  await configError(resolve({ ...irodori, speed: 5 }), /0\.25.*4/);
});

test('the spoken text is the spokenText, else the text, and must not be empty', async () => {
  assert.equal((await resolve(irodori, { text: 'shown', spokenText: 'said' })).text, 'said');
  await configError(resolve(irodori, { text: '  ' }), /empty/);
  await configError(resolve(irodori, { text: { span: true } }), /spokenText/);
});

test('a line needs a speaker that is in speakers', async () => {
  await configError(resolve(irodori, { speaker: 'nobody' }), /not in `speakers`.*"s"/);
  await configError(resolve(irodori, { speaker: undefined }), /needs a `speaker`/);
});
