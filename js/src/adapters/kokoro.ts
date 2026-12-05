// Kokoro-FastAPI: /dev/captioned_speech, not streamed, which returns the
// audio with a timestamp per word. Japanese voices return no timestamps; the
// line then has waveform lip sync only.

import { postJson } from '../http.ts';
import type { ResolvedJob } from '../config.ts';
import type { SpeechSpan } from '../types.ts';
import { AdapterError, decodeWav, endpoint, isOk, statusError } from './common.ts';
import type { AdapterContext, SynthesisResult } from './common.ts';

export async function synthesizeKokoro(job: ResolvedJob, context: AdapterContext): Promise<SynthesisResult> {
  const { url, where } = endpoint(job);
  const response = await postJson(
    url,
    {
      ...job.body,
      input: context.text,
      response_format: 'wav',
      stream: false,
      return_timestamps: true,
      return_download_link: false,
    },
    context.http,
  );
  if (!isOk(response.status)) throw statusError(url, response.status, response.body);
  let answer: { audio?: unknown; timestamps?: unknown };
  try {
    answer = JSON.parse(new TextDecoder().decode(response.body));
  } catch (error) {
    throw new AdapterError('request', `${where} answered with something that is not JSON`, { cause: error });
  }
  if (typeof answer?.audio !== 'string') throw new AdapterError('request', `${where} answered without \`audio\``);
  const wav = decodeWav(Buffer.from(answer.audio, 'base64'), `the audio of ${where}`);
  const spans: SpeechSpan[] = [];
  if (Array.isArray(answer.timestamps)) {
    for (const stamp of answer.timestamps as { word?: unknown; start_time?: unknown; end_time?: unknown }[]) {
      if (typeof stamp?.word === 'string' && typeof stamp.start_time === 'number' && typeof stamp.end_time === 'number') {
        spans.push({ kind: 'word', text: stamp.word, start: stamp.start_time, end: stamp.end_time });
      }
    }
  }
  return { wav, spans };
}
