// Irodori-TTS-Server: the speech request with its `irodori` options,
// streamed as server-sent events so each chunk (a sentence or so) arrives
// with its text. The chunks' samples are joined as the server itself joins
// them, with nothing between, and each chunk's text and span is kept.
//
// Once the stream has begun the status is 200, so the server reports a
// failure as an `error` event instead.

import { postSse } from '../http.ts';
import type { ResolvedJob } from '../config.ts';
import type { JsonValue } from '../json.ts';
import { concatWavs } from '../wav.ts';
import type { PcmWav } from '../wav.ts';
import { AdapterError, decodeWav, endpoint, isOk, statusError } from './common.ts';
import type { AdapterContext, SynthesisResult } from './common.ts';

export async function synthesizeIrodori(job: ResolvedJob, context: AdapterContext): Promise<SynthesisResult> {
  const { url, where } = endpoint(job);
  const irodori: Record<string, JsonValue> = { ...(job.body.irodori as Record<string, JsonValue> | undefined) };
  if (context.seed !== undefined) irodori.seed = context.seed;
  const body = {
    ...job.body,
    input: context.text,
    ...(context.voiceId !== undefined ? { voice: context.voiceId } : {}),
    response_format: 'wav',
    stream_format: 'sse',
    irodori,
  };
  const chunks: { wav: PcmWav; text: string }[] = [];
  let done = false;
  const result = await postSse(url, body, context.http, ({ event, data }) => {
    if (event === 'audio_chunk') {
      // The chunk's own `seed` is not read: the plugin always sends one, and
      // a seed the server picked (up to 2^63) would lose digits as a number.
      const chunk = JSON.parse(data) as { text?: unknown; audio_base64?: unknown };
      if (typeof chunk.audio_base64 !== 'string') throw new AdapterError('request', `${where} sent a chunk without audio`);
      chunks.push({
        wav: decodeWav(Buffer.from(chunk.audio_base64, 'base64'), `chunk ${chunks.length + 1} of ${where}`),
        text: typeof chunk.text === 'string' ? chunk.text : '',
      });
    } else if (event === 'error') {
      const { error } = JSON.parse(data) as { error?: { message?: unknown; code?: unknown } };
      const message = typeof error?.message === 'string' ? error.message : data;
      throw new AdapterError('request', `${where} reported an error: ${message}`, {
        code: typeof error?.code === 'string' ? error.code : undefined,
      });
    } else if (event === 'done') {
      done = true;
    }
  });
  if (!isOk(result.status)) throw statusError(url, result.status, result.body);
  if (!done) throw new AdapterError('request', `${where} ended its stream without \`done\``);
  if (chunks.length === 0) throw new AdapterError('request', `${where} sent no audio`);
  let joined: ReturnType<typeof concatWavs>;
  try {
    joined = concatWavs(chunks.map((chunk) => chunk.wav));
  } catch (error) {
    throw new AdapterError('request', `${where} sent chunks that cannot be joined: ${(error as Error).message}`, { cause: error });
  }
  return {
    wav: joined.wav,
    spans: joined.spans.map((span, index) => ({ kind: 'chunk' as const, text: chunks[index].text, ...span })),
    seed: context.seed,
  };
}
