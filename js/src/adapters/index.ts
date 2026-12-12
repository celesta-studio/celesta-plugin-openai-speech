import type { ResolvedJob } from '../config.ts';
import type { AdapterContext, SynthesisResult } from './common.ts';
import { synthesizeGeneric } from './generic.ts';
import { synthesizeIrodori } from './irodori.ts';
import { synthesizeKokoro } from './kokoro.ts';

export { AdapterError } from './common.ts';
export type { AdapterContext, SynthesisResult } from './common.ts';

export function synthesize(job: ResolvedJob, context: AdapterContext): Promise<SynthesisResult> {
  switch (job.server) {
    case 'irodori':
      return synthesizeIrodori(job, context);
    case 'kokoro':
      return synthesizeKokoro(job, context);
    case 'generic':
      return synthesizeGeneric(job, context);
  }
}
