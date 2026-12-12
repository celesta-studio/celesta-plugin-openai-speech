// Turns a line and its speaker into a checked request: the body the server
// gets (without the text), where it goes, and the cache key.
//
// Everything is checked before any request, so a typo fails at once with
// `config`. The servers' own fields keep their names and are checked
// against the servers' types; a field the plugin does not know goes through
// `extraBody`, which in turn may not set what a typed field covers.

import { readFile } from 'node:fs/promises';
import * as path from 'node:path';

import { NarrationError } from './errors.ts';
import { canonicalJson, isPlainObject, mergeJson, sha256Hex } from './json.ts';
import type { JsonValue } from './json.ts';
import {
  COMMON_FIELDS,
  DEFAULT_MODELS,
  IRODORI_FIELDS,
  IRODORI_V4_FIELDS,
  KOKORO_NORMALIZATION_FIELDS,
  OWNED_FIELDS,
  SERVER_FIELDS,
  SERVER_PATHS,
  typeProblem,
} from './schema.ts';
import type { FieldType } from './schema.ts';
import type { ApiKeySource, NarrationLineBase, PrepareNarrationOptions, SpeechServer } from './types.ts';

/** Bumped when the key or the entry layout changes; old entries then miss. */
export const CACHE_FORMAT = 1;

export interface ReferenceClip {
  /** Absolute path. */
  path: string;
  sha256: string;
  /** The file's name, extension included, for the upload. */
  fileName: string;
}

export interface ResolvedJob {
  server: SpeechServer;
  /** Without trailing slashes. */
  baseUrl: string;
  /** Appended to `baseUrl`. */
  path: string;
  /** What the server reads. */
  text: string;
  /** The request body without the text and the fields the plugin owns. */
  body: Record<string, JsonValue>;
  apiKey?: ApiKeySource;
  /** A `voice: { file }` clip; `body.voice` is then unset until it is uploaded. */
  clip?: ReferenceClip;
  /** Irodori's `irodori.seed`, kept out of `body` and the key. */
  pinnedSeed?: number;
  keyInput: JsonValue;
  key: string;
}

/** Fields nested under a typed object whose own fields are typed too. */
const NESTED_TABLES: Readonly<Record<string, Readonly<Record<string, FieldType>>>> = {
  irodori: IRODORI_FIELDS,
  normalization_options: KOKORO_NORMALIZATION_FIELDS,
};

/** Voice fields a line's override replaces whole instead of merging into. */
const REPLACED_FIELDS = new Set(['apiKey', 'voice']);

const list = (names: Iterable<string>) => [...names].map((name) => `\`${name}\``).join(', ');

export async function resolveJob(
  line: NarrationLineBase,
  options: PrepareNarrationOptions,
  entryDir: string,
): Promise<ResolvedJob> {
  const fail = (message: string) => new NarrationError(line.id, line.speaker, 'config', message);

  if (line.speaker === undefined) throw fail('a line without `audio` needs a `speaker`');
  const speaker = Object.prototype.hasOwnProperty.call(options.speakers, line.speaker)
    ? options.speakers[line.speaker]
    : undefined;
  if (!isPlainObject(speaker)) {
    const known = Object.keys(options.speakers).map((name) => `"${name}"`).join(', ') || 'none';
    throw fail(`the speaker is not in \`speakers\` (known: ${known})`);
  }
  const server = speaker.server as SpeechServer;
  if (!Object.prototype.hasOwnProperty.call(SERVER_FIELDS, server)) {
    throw fail(`\`server\` must be 'irodori', 'kokoro', or 'generic', got ${JSON.stringify(speaker.server)}`);
  }
  const override = (line.voice ?? {}) as Record<string, unknown>;
  if (!isPlainObject(override)) throw fail("the line's `voice` must be an object");
  if (override.server !== undefined) throw fail("a line's `voice` cannot change `server`; give it another speaker");

  const voice: Record<string, unknown> = {};
  for (const source of [speaker as Record<string, unknown>, override]) {
    for (const [name, value] of Object.entries(source)) {
      if (value === undefined) continue;
      voice[name] = REPLACED_FIELDS.has(name) ? value : mergeJson(voice[name] as JsonValue, value as JsonValue);
    }
  }

  // Which fields a voice of this server may have.
  const typed = SERVER_FIELDS[server];
  for (const name of Object.keys(voice)) {
    if ((COMMON_FIELDS as readonly string[]).includes(name) || Object.prototype.hasOwnProperty.call(typed, name)) continue;
    if (OWNED_FIELDS[server].includes(name)) throw fail(`\`${name}\` is owned by the plugin`);
    throw fail(`unknown field \`${name}\` of a ${server} voice (known: ${list([...COMMON_FIELDS, ...Object.keys(typed)])})`);
  }

  // The plugin's own fields.
  const baseUrl = checkBaseUrl(voice.baseUrl, fail);
  const apiKey = checkApiKey(voice.apiKey, fail);
  if (voice.speed !== undefined && !(typeof voice.speed === 'number' && voice.speed >= 0.25 && voice.speed <= 4)) {
    throw fail('`speed` must be a number from 0.25 to 4');
  }
  if (voice.revision !== undefined && typeof voice.revision !== 'string') throw fail('`revision` must be a string');
  if (voice.extraBody !== undefined && !isPlainObject(voice.extraBody)) throw fail('`extraBody` must be an object');
  const extraBody = (voice.extraBody ?? {}) as Record<string, JsonValue>;

  // The server's typed fields.
  for (const [name, type] of Object.entries(typed)) {
    const value = voice[name];
    if (value === undefined || name === 'voice') continue;
    const problem = typeProblem(value, type);
    if (problem) throw fail(`\`${name}\` ${problem}`);
    const table = NESTED_TABLES[name];
    if (table) checkNested(name, value as Record<string, unknown>, table, fail);
  }
  let pinnedSeed: number | undefined;
  if (server === 'irodori' && isPlainObject(voice.irodori) && voice.irodori.seed !== undefined) {
    pinnedSeed = voice.irodori.seed as number;
    if (!Number.isSafeInteger(pinnedSeed)) {
      throw fail('`irodori.seed` must be a safe integer (below 2^53), so it stays exact when copied back');
    }
  }
  if (server === 'generic' && typeof voice.model !== 'string') throw fail('a generic voice needs a `model`');
  const clipFile = checkVoice(server, voice.voice, fail);

  // `extraBody` reaches only what no typed field covers.
  for (const [name, value] of Object.entries(extraBody)) {
    if (OWNED_FIELDS[server].includes(name)) throw fail(`\`${name}\` is owned by the plugin`);
    if (name === 'speed' || Object.prototype.hasOwnProperty.call(typed, name)) {
      const table = NESTED_TABLES[name];
      if (!table || !isPlainObject(value)) throw fail(`use \`${name}\` instead of \`extraBody.${name}\``);
      for (const nested of Object.keys(value)) {
        if (Object.prototype.hasOwnProperty.call(table, nested)) {
          throw fail(`use \`${name}.${nested}\` instead of \`extraBody.${name}.${nested}\``);
        }
      }
    }
  }

  const text = line.spokenText ?? line.text;
  if (typeof text !== 'string') throw fail('the text is not a string; give the line a `spokenText`');
  if (text.trim() === '') throw fail('the spoken text is empty');

  // The body: the typed fields, then `extraBody` over them.
  let body: Record<string, JsonValue> = {};
  const model = (voice.model as string | undefined) ?? DEFAULT_MODELS[server];
  if (model !== undefined) body.model = model;
  for (const name of Object.keys(typed)) {
    if (name === 'model' || voice[name] === undefined) continue;
    if (name === 'voice' && clipFile !== undefined) continue;
    body[name] = voice[name] as JsonValue;
  }
  if (voice.speed !== undefined) body.speed = voice.speed as number;
  if (isPlainObject(body.irodori)) {
    const { seed: _seed, ...rest } = body.irodori;
    if (Object.keys(rest).length === 0) delete body.irodori;
    else body.irodori = rest;
  }
  body = mergeJson(body, extraBody) as Record<string, JsonValue>;

  const clip = clipFile === undefined ? undefined : await readClip(clipFile, entryDir, fail);
  const keyInput: JsonValue = {
    format: CACHE_FORMAT,
    server,
    text,
    body,
    clip: clip?.sha256 ?? null,
    voiceRevision: ((speaker as Record<string, unknown>).revision as string | undefined) ?? null,
    lineRevision: (override.revision as string | undefined) ?? null,
    scriptRevision: options.revision ?? null,
  };
  return {
    server,
    baseUrl,
    path: SERVER_PATHS[server],
    text,
    body,
    ...(apiKey ? { apiKey } : {}),
    ...(clip ? { clip } : {}),
    ...(pinnedSeed !== undefined ? { pinnedSeed } : {}),
    keyInput,
    key: sha256Hex(canonicalJson(keyInput)).slice(0, 32),
  };
}

function checkBaseUrl(value: unknown, fail: (message: string) => Error): string {
  const hint = "the speaker needs a `baseUrl` such as 'http://127.0.0.1:8088'";
  if (typeof value !== 'string' || !/^https?:\/\/./i.test(value)) throw fail(`${hint}, got ${JSON.stringify(value)}`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw fail(`${hint}, got ${JSON.stringify(value)}`);
  }
  // Credentials in the URL would reach error messages and the cache's
  // records; the value is not repeated here for the same reason.
  if (parsed.username !== '' || parsed.password !== '') {
    throw fail('`baseUrl` may not carry credentials; give the key with `apiKey`');
  }
  // A query (perhaps a token) would also be written to every cache entry.
  if (parsed.search !== '' || parsed.hash !== '' || /[?#]/.test(value)) {
    throw fail('`baseUrl` may not have a query or a fragment; give a key with `apiKey`');
  }
  if (/\/v1\/*$/.test(parsed.pathname)) {
    throw fail("give `baseUrl` without `/v1`, which the plugin adds (e.g. 'https://api.example.com', not '…/v1')");
  }
  return value.replace(/\/+$/, '');
}

function checkApiKey(value: unknown, fail: (message: string) => Error): ApiKeySource | undefined {
  if (value === undefined) return undefined;
  const hint = "`apiKey` must be one of { file: '~/…' }, { command: ['op', 'read', '…'] }, or { env: 'NAME' }";
  if (!isPlainObject(value) || Object.keys(value).length !== 1) throw fail(hint);
  if (typeof value.file === 'string' && value.file !== '') return { file: value.file };
  if (typeof value.env === 'string' && value.env !== '') return { env: value.env };
  if (
    Array.isArray(value.command) && value.command.length > 0
    && value.command.every((part) => typeof part === 'string') && value.command[0] !== ''
  ) {
    return { command: value.command as string[] };
  }
  throw fail(hint);
}

function checkNested(
  name: string,
  value: Record<string, unknown>,
  table: Readonly<Record<string, FieldType>>,
  fail: (message: string) => Error,
): void {
  for (const [field, fieldValue] of Object.entries(value)) {
    if (fieldValue === undefined) continue;
    const type = table[field];
    if (type === undefined && table === IRODORI_FIELDS && Object.prototype.hasOwnProperty.call(IRODORI_V4_FIELDS, field)) {
      throw fail(
        `\`${name}.${field}\` is Irodori-TTS v4's; v5 uses ${IRODORI_V4_FIELDS[field]} (for a v4 server, send it through \`extraBody\`)`,
      );
    }
    if (type === undefined) {
      throw fail(`unknown field \`${name}.${field}\`; pass fields the plugin does not know through \`extraBody\``);
    }
    const problem = typeProblem(fieldValue, type);
    if (problem) throw fail(`\`${name}.${field}\` ${problem}`);
  }
}

/** Checks the voice and returns a `{ file }` clip's path, if it is one. */
function checkVoice(server: SpeechServer, value: unknown, fail: (message: string) => Error): string | undefined {
  const isId = isPlainObject(value) && Object.keys(value).length === 1 && typeof value.id === 'string';
  const isFile = isPlainObject(value) && Object.keys(value).length === 1 && typeof value.file === 'string' && value.file !== '';
  if (server === 'irodori') {
    if (value === undefined || typeof value === 'string' || isId) return undefined;
    if (isFile) return (value as { file: string }).file;
    throw fail("`voice` must be a voice id, { id }, or { file: './clip.wav' }");
  }
  if (server === 'kokoro') {
    if (typeof value === 'string' && value !== '') return undefined;
    throw fail("a kokoro voice needs a `voice` such as 'jf_alpha'");
  }
  if ((typeof value === 'string' && value !== '') || isId) return undefined;
  throw fail('a generic voice needs a `voice`: a name or { id }');
}

async function readClip(file: string, entryDir: string, fail: (message: string) => Error): Promise<ReferenceClip> {
  const resolved = path.isAbsolute(file) ? file : path.resolve(entryDir, file);
  let bytes: Uint8Array;
  try {
    bytes = await readFile(resolved);
  } catch (error) {
    throw fail(`could not read the reference clip ${file} (${resolved}): ${error instanceof Error ? error.message : String(error)}`);
  }
  return { path: resolved, sha256: sha256Hex(bytes), fileName: path.basename(resolved) };
}
