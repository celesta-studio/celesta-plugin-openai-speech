// Any other server of OpenAI's POST /v1/audio/speech: standard fields plus
// `extraBody`, the audio as a WAV body, no timing.

import { postJson } from '../http.ts';
import type { ResolvedJob } from '../config.ts';
import { decodeWav, endpoint, isOk, statusError } from './common.ts';
import type { AdapterContext, SynthesisResult } from './common.ts';

export async function synthesizeGeneric(job: ResolvedJob, context: AdapterContext): Promise<SynthesisResult> {
  const { url, where } = endpoint(job);
  const response = await postJson(url, { ...job.body, input: context.text, response_format: 'wav' }, context.http);
  if (!isOk(response.status)) throw statusError(url, response.status, response.body);
  return { wav: decodeWav(response.body, `the answer of ${where}`), spans: [] };
}
