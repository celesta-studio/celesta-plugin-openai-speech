// PCM WAV files: read the servers' answers, join Irodori's chunks, and write
// the cache's WAV with a header Celesta's own reader accepts.
//
// A server that streams its WAV writes the header before it knows the
// length, so the RIFF and data sizes may be 0 or 0xFFFFFFFF. The data then
// runs to the end of the file. The cached WAV always gets the real sizes:
// `@celesta.studio/character` rejects placeholder ones.

export interface PcmWav {
  sampleRate: number;
  channels: number;
  /** 1: integer PCM; 3: IEEE float. */
  format: 1 | 3;
  bitsPerSample: number;
  /** The interleaved samples, whole frames only. */
  data: Uint8Array;
}

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

export function parseWav(bytes: Uint8Array): PcmWav {
  if (bytes.length < 12 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') {
    throw new Error('the audio is not a WAV file');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let format: Omit<PcmWav, 'data'> | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = ascii(bytes, offset, 4);
    const declared = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (declared < 16 || body + 16 > bytes.length) throw new Error('the WAV has a truncated fmt chunk');
      let code = view.getUint16(body, true);
      if (code === FORMAT_EXTENSIBLE && declared >= 40) code = view.getUint16(body + 24, true);
      if (code !== FORMAT_PCM && code !== FORMAT_FLOAT) {
        throw new Error(`the WAV is not PCM (format ${code})`);
      }
      format = {
        format: code,
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
      if (format.channels === 0 || format.sampleRate === 0 || format.bitsPerSample % 8 !== 0 || format.bitsPerSample === 0) {
        throw new Error('the WAV has an invalid fmt chunk');
      }
    } else if (id === 'data') {
      if (!format) throw new Error('the WAV has its data before its fmt chunk');
      const rest = bytes.length - body;
      const length = declared === 0 || declared === 0xffffffff || declared > rest ? rest : declared;
      const frameBytes = format.channels * (format.bitsPerSample / 8);
      const whole = length - (length % frameBytes);
      return { ...format, data: bytes.slice(body, body + whole) };
    }
    offset = body + declared + (declared % 2);
  }
  throw new Error('the WAV has no data chunk');
}

export function encodeWav(wav: PcmWav): Uint8Array {
  const bytes = new Uint8Array(44 + wav.data.length);
  const view = new DataView(bytes.buffer);
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
  };
  const blockAlign = wav.channels * (wav.bitsPerSample / 8);
  write(0, 'RIFF');
  view.setUint32(4, 36 + wav.data.length, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, wav.format, true);
  view.setUint16(22, wav.channels, true);
  view.setUint32(24, wav.sampleRate, true);
  view.setUint32(28, wav.sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, wav.bitsPerSample, true);
  write(36, 'data');
  view.setUint32(40, wav.data.length, true);
  bytes.set(wav.data, 44);
  return bytes;
}

export function durationOf(wav: PcmWav): number {
  return wav.data.length / (wav.channels * (wav.bitsPerSample / 8)) / wav.sampleRate;
}

/** Joins the parts' samples, which must share their format, and returns each part's span in seconds. */
export function concatWavs(parts: readonly PcmWav[]): { wav: PcmWav; spans: { start: number; end: number }[] } {
  const [first] = parts;
  if (!first) throw new Error('there is no audio to join');
  for (const part of parts) {
    if (part.sampleRate !== first.sampleRate) {
      throw new Error(`the chunks differ in sample rate (${first.sampleRate} and ${part.sampleRate} Hz)`);
    }
    if (part.channels !== first.channels) {
      throw new Error(`the chunks differ in channels (${first.channels} and ${part.channels})`);
    }
    if (part.format !== first.format) throw new Error('the chunks differ in sample format');
    if (part.bitsPerSample !== first.bitsPerSample) {
      throw new Error(`the chunks differ in bits per sample (${first.bitsPerSample} and ${part.bitsPerSample})`);
    }
  }
  const data = new Uint8Array(parts.reduce((total, part) => total + part.data.length, 0));
  const spans: { start: number; end: number }[] = [];
  let bytes = 0;
  for (const part of parts) {
    const start = durationOf({ ...first, data: data.subarray(0, bytes) });
    data.set(part.data, bytes);
    bytes += part.data.length;
    spans.push({ start, end: durationOf({ ...first, data: data.subarray(0, bytes) }) });
  }
  return { wav: { ...first, data }, spans };
}
