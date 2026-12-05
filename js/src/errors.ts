/** Where a line failed: its settings, the server, the audio it sent, or the cache. */
export type NarrationStage = 'config' | 'request' | 'decode' | 'write';

/** Thrown by `prepareNarration()`; names the line, its speaker, and the stage. */
export class NarrationError extends Error {
  readonly lineId: string;
  readonly speaker: string | undefined;
  readonly stage: NarrationStage;

  constructor(lineId: string, speaker: string | undefined, stage: NarrationStage, message: string, cause?: unknown) {
    const who = speaker === undefined ? `line "${lineId}"` : `line "${lineId}" (speaker "${speaker}")`;
    super(`prepareNarration(): ${who} failed at ${stage}: ${message}`, cause === undefined ? undefined : { cause });
    this.name = 'NarrationError';
    this.lineId = lineId;
    this.speaker = speaker;
    this.stage = stage;
  }
}
