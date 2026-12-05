// A `voice: { file }` reference clip lives in the project. Irodori-TTS-Server
// reads reference audio only from its own disk, so the plugin uploads the
// clip under an id made from its content: a server stores one clip once,
// however many projects or runs use it, and a local and a remote server
// need nothing different. Uploaded voices are never deleted by the plugin.

import { readFile } from 'node:fs/promises';

import { AdapterError, isOk, statusError } from './adapters/common.ts';
import type { ReferenceClip } from './config.ts';
import { getUrl, postMultipart } from './http.ts';
import type { HttpOptions } from './http.ts';

/** The server allows only [A-Za-z0-9_-] in ids, so the id has no extension. */
export function voiceIdFor(sha256: string): string {
  return `celesta-${sha256.slice(0, 16)}`;
}

/**
 * Makes sure `baseUrl` has the clip and returns its voice id. Asks first and
 * uploads only when the server lacks it; once per `(baseUrl, id)` in `memo`.
 */
export function ensureVoice(
  baseUrl: string,
  clip: ReferenceClip,
  http: HttpOptions,
  memo: Map<string, Promise<string>>,
): Promise<string> {
  const id = voiceIdFor(clip.sha256);
  const memoKey = `${baseUrl}\u0000${id}`;
  let pending = memo.get(memoKey);
  if (!pending) {
    pending = upload(baseUrl, id, clip, http);
    memo.set(memoKey, pending);
    pending.catch(() => memo.delete(memoKey));
  }
  return pending;
}

async function upload(baseUrl: string, id: string, clip: ReferenceClip, http: HttpOptions): Promise<string> {
  const voiceUrl = `${baseUrl}/v1/audio/voices/${id}`;
  const known = await getUrl(voiceUrl, http);
  if (isOk(known.status)) return id;
  if (known.status !== 404) throw statusError(voiceUrl, known.status, known.body);
  let bytes: Uint8Array;
  try {
    bytes = await readFile(clip.path);
  } catch (error) {
    throw new AdapterError('request', `could not read the reference clip ${clip.path}`, { cause: error });
  }
  const uploadUrl = `${baseUrl}/v1/audio/voices`;
  const response = await postMultipart(uploadUrl, { voice_id: id }, { field: 'file', name: clip.fileName, bytes }, http);
  // 409: another runtime uploaded the same clip a moment ago.
  if (isOk(response.status) || response.status === 409) return id;
  throw statusError(uploadUrl, response.status, response.body);
}
