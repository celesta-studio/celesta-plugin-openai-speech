// Records the servers' answers the tests replay. Run it from js/ against a
// running Irodori-TTS-Server and Kokoro-FastAPI:
//
//   node scripts/record-fixtures.mts --irodori http://127.0.0.1:8088 --kokoro http://127.0.0.1:8880
//
// It writes test/fixtures/: the raw SSE stream of an Irodori line, an
// Irodori error, Kokoro's captioned answers in Japanese and English, a WAV
// of Kokoro's plain /v1/audio/speech (the generic adapter's), and
// fixtures.json, which says what was recorded against.

import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const { values } = parseArgs({ options: { irodori: { type: 'string' }, kokoro: { type: 'string' } } });
if (!values.irodori || !values.kokoro) {
  process.stderr.write('usage: node scripts/record-fixtures.mts --irodori <url> --kokoro <url>\n');
  process.exit(2);
}
const irodori = values.irodori.replace(/\/+$/, '');
const kokoro = values.kokoro.replace(/\/+$/, '');
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '../test/fixtures');
mkdirSync(out, { recursive: true });

async function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function json(url: string): Promise<unknown> {
  try {
    const response = await fetch(url);
    return response.ok ? await response.json() : { status: response.status };
  } catch (error) {
    return { error: String(error) };
  }
}

const irodoriLine = {
  model: 'irodori-tts',
  input: 'こんにちは、今日はいい天気ですね。散歩に行きましょう。',
  voice: 'none',
  response_format: 'wav',
  stream_format: 'sse',
  irodori: { voice_caption: '落ち着いた女性の声', chunk_min_chars: 10, seed: 42 },
};
const sse = await post(`${irodori}/v1/audio/speech`, irodoriLine);
if (!sse.ok) throw new Error(`Irodori answered ${sse.status}: ${await sse.text()}`);
writeFileSync(path.join(out, 'irodori-sse-seed42.txt'), await sse.text());

const bad = await post(`${irodori}/v1/audio/speech`, { ...irodoriLine, stream_format: undefined, irodori: { num_steps: -1 } });
writeFileSync(
  path.join(out, 'irodori-error.json'),
  `${JSON.stringify({ status: bad.status, body: await bad.text() }, null, 2)}\n`,
);

const captionedTimestamps: Record<string, number> = {};
for (const [name, voice, input] of [
  ['ja', 'jf_alpha', 'こんにちは。'],
  ['en', 'af_heart', 'Hello world.'],
] as const) {
  const response = await post(`${kokoro}/dev/captioned_speech`, {
    model: 'kokoro',
    input,
    voice,
    response_format: 'wav',
    stream: false,
    return_timestamps: true,
    return_download_link: false,
  });
  if (!response.ok) throw new Error(`Kokoro answered ${response.status}: ${await response.text()}`);
  const text = await response.text();
  captionedTimestamps[name] = ((JSON.parse(text) as { timestamps?: unknown[] }).timestamps ?? []).length;
  writeFileSync(path.join(out, `kokoro-captioned-${name}.json`), text);
}

const plain = await post(`${kokoro}/v1/audio/speech`, {
  model: 'kokoro',
  input: 'Hello.',
  voice: 'af_heart',
  response_format: 'wav',
});
if (!plain.ok) throw new Error(`Kokoro answered ${plain.status}: ${await plain.text()}`);
writeFileSync(path.join(out, 'generic-speech.wav'), new Uint8Array(await plain.arrayBuffer()));

writeFileSync(
  path.join(out, 'fixtures.json'),
  `${JSON.stringify(
    {
      recorded: new Date().toISOString().slice(0, 10),
      irodori: { health: await json(`${irodori}/health`) },
      kokoro: { models: await json(`${kokoro}/v1/models`) },
      kokoroWordTimestamps: captionedTimestamps,
    },
    null,
    2,
  )}\n`,
);
process.stderr.write(`recorded into ${out}\n`);
