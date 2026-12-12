# OpenAI-compatible speech plugin (Irodori-TTS, Kokoro, and others)

Date: 2026-12-06. A second-tier [Celesta](https://github.com/celesta-studio/celesta)
plugin in its own repository, like
`celesta-studio/celesta-plugin-inochi2d`. It builds on Celesta's
`@celesta.studio/character` and follows the narration shape of
`@celesta.studio/voicevox` and `@celesta.studio/coeiroink`.

## Why

Celesta narrates scripts with VOICEVOX-family engines (VOICEVOX, AivisSpeech,
SHAREVOX, COEIROINK). The author wants
[Irodori-TTS](https://github.com/Aratako/Irodori-TTS) as well: a
flow-matching Japanese TTS whose delivery is steered by a free-text caption,
emoji in the text, and reference audio (voice cloning). It is heavy. On the
author's machine the Small model took about 90 s for 30 s of audio, so it
should be able to run on a remote GPU as easily as locally.

[Irodori-TTS-Server](https://github.com/Aratako/Irodori-TTS-Server) serves it
through OpenAI's `POST /v1/audio/speech` shape, which many other TTS servers
also serve (Kokoro-FastAPI, openedai-speech, and others). One plugin that
speaks that shape, with per-server adapters, covers Irodori and gives
Celesta those servers too. Using other servers is itself a goal, not only a
side effect.

OpenAI's own `/v1/audio/speech` models (`tts-1`, `tts-1-hd`,
`gpt-4o-mini-tts`) shut down on 2027-01-06. Their replacement,
`gpt-realtime-2.1-mini`, is only on the Realtime API. So OpenAI itself is
neither a target nor a reference implementation. The shape lives on in the
compatible servers, and each adapter is checked against the server it
targets.

## Goals

- `prepareNarration()` synthesizes a script's lines through any server that
  serves `POST /v1/audio/speech`, with the shape of
  `@celesta.studio/coeiroink`'s: the same lines, options, on-disk cache, and
  `NarrationError`.
- A local server and a remote one differ only in `baseUrl` and an API key.
- Three adapters, chosen per speaker by `server`:
  - `irodori`: Irodori-TTS-Server, with its `irodori` request extension typed
    and checked.
  - `kokoro`: Kokoro-FastAPI, using its `/dev/captioned_speech` endpoint for
    word timestamps.
  - `generic`: any other compatible server, with standard fields only plus
    an `extraBody` passthrough.
- Every line gets waveform lip sync. Where the server says where its chunks
  or words fall, the asset records those spans.
- Slow synthesis is planned for: everything is cached, the defaults allow
  minutes per line, and lines are synthesized one at a time by default.

## Non-goals

- OpenAI's own models and the Realtime API (a separate effort, if ever).
- Mora or phoneme timing. None of these servers give it, so `SpeechTiming`
  (mora-based) is not produced.
- Starting the TTS server from the plugin. The author runs it. Starting a
  local Irodori-TTS-Server on demand is recorded under Later.
- Making `paginateSubtitles()` place page starts from chunk or word spans.
  That needs a span-based extension point in `@celesta.studio/character`,
  which is a separate Celesta change (Later).
- Deleting or listing voices on the server. The plugin only uploads the
  reference files a script uses (see Reference audio).

## Anti-goals

- An API key written into a cache entry, its key, an error message, or a
  log.
- A line that silently changes between runs. A cache hit must return the
  same WAV. A new take happens only on `refresh`, a changed key, or a
  pinned seed that differs from the cached take's.
- Renaming the servers' own options. Extension fields keep the server's own
  names (snake_case) so its documentation maps one to one.

## Constraints

- The plugin is component-only (no process) and published for the target
  `any`. Its own `scripts/package.mts` bundles the module with esbuild,
  with `react` and `@celesta.studio/*` left as imports that the runtime
  serves, and checks its declarations against a Celesta checkout's project
  types, as the `@celesta.studio/*` packages are not on npm. Celesta's
  `scripts/plugins/build.mts` is for Celesta's own plugins and is not used.
  `plugin.json`'s `celesta` range is written by hand, as
  `celesta-plugin-inochi2d` does.
- Tests come in two layers.
  - **Unit tests** need neither the servers nor a Celesta checkout. They
    cover parsing, checks, the cache, and replayed server responses, as
    `celesta-plugin-inochi2d`'s tests do.
  - **Integration tests** run against a Celesta checkout. They build the
    plugin with `scripts/package.mts`, run a composition's `prepare()` through
    Celesta's CLI with recorded server responses, and plan the narrated
    lines with `@celesta.studio/character`. They catch what a new Celesta
    version breaks: the build, the runtime's imports, and the WAV and
    lip-sync APIs. CI runs them against the oldest Celesta release the
    plugin supports and against Celesta's `main`.
- `prepareNarration()` runs inside the React bridge's Node process. Nothing
  may write to stdout, which carries the bridge protocol.
- Irodori-TTS-Server synthesizes one request at a time by default and
  answers 503 after `IRODORI_SYNTHESIS_WAIT_TIMEOUT` (300 s) of waiting.
- Irodori output is not reproducible without a seed. Checked on
  2026-12-06 against an Irodori-TTS-Server running
  `Aratako/Irodori-TTS-v4-Small` on CUDA in bf16:
  - Without `irodori.seed`, every chunk of a line got a different random
    seed (reported as `seed` in each SSE chunk).
  - With `irodori.seed: 42`, every chunk used 42, and two runs returned
    byte-identical WAVs.
  - The chunk lengths were the same with and without a seed.
  - Chunks were 48 kHz mono 16-bit PCM.
  - Warm, three chunks (13 s of audio) took about 3.5 s. The first request
    after start took 85 s while the model loaded.
- Kokoro-FastAPI with `jf_alpha` on `/dev/captioned_speech` returned
  `timestamps: []` for Japanese text (checked 2026-12-06). Japanese voices
  there: `jf_alpha`, `jf_gongitsune`, `jf_nezumi`, `jf_tebukuro`,
  `jm_kumo`.
- Irodori cannot be told a reading or an accent. The text goes to its
  tokenizer as written, emoji included.

## Approaches

1. **One generic plugin with per-server adapters (chosen).** One package
   owns the request, the cache, the errors, and the lip sync. Each adapter
   adds its typed extension and, where its server has one, a better
   endpoint. Adding a server is a small addition, and authors learn one
   API.
2. **One plugin per server** (`irodori`, `kokoro`, `openai-speech`), as
   VOICEVOX, SHAREVOX, and COEIROINK are separate. Those were split because
   their APIs differ. These share one shape, so splitting would triple the
   registration, release, and docs work for little gain.
3. **Generic only, extensions through `extraBody`.** This is the lightest,
   but Irodori's options would go unchecked and Kokoro's timestamps unused.
   Irodori support is the point of the work, so this was rejected.

The author picked 1 and chose to host it as a second-tier plugin in its own
repository.

## Design

### Packaging

- Repository `celesta-studio/celesta-plugin-openai-speech` (public), laid out
  like `celesta-plugin-inochi2d`: `plugin.json` at the root, the module under
  `js/` (`js/src/index.ts`, Vitest tests in TypeScript under `js/test/`),
  `LICENSE-MIT`, `LICENSE-APACHE`, and a README.
- Plugin id `celesta-studio.openai-speech`. Compositions import
  `@celesta-plugin/celesta-studio.openai-speech`.
- License `MIT OR Apache-2.0`.

### API

```ts
prepareNarration(lines, {
  speakers,     // Record<string, SpeechVoice>
  cacheDir?,    // default './.celesta/voices', resolved from the entry file
  concurrency?, // default 1
  timeout?,     // ms the server may stay silent, default 600_000
  signal?,
  revision?,
  refresh?,     // boolean | line ids
  lipSync?,     // default true; false skips the mouth tracks
}): Promise<NarratedLine[]>
```

Lines are `DialogueLine`s with `id`, `speaker`, and an optional `voice`
override, merged field by field as in COEIROINK (nested `irodori` and
`extraBody` objects merged too). A line with its own `audio` passes through
untouched.

`spokenText` (else `text`) is what the server reads. For Irodori it may hold
kanji and emoji (`'えっ、本当に？😮'`), which the subtitle's `text` does not
show.

The waveform lip sync needs vowels to shape the mouth. An optional
plugin-level line field, `lipSyncText`, gives them as kana. It matters only
to a character whose mouth follows the line. A script without lip sync
never needs it, and `prepareNarration({ lipSync: false })` skips the
tracks and their warnings altogether. Without `lipSyncText`, the vowels
come from `spokenText` (else `text`). When the text used, `lipSyncText`
included, has kanji or no vowels, the mouth only opens and closes. One
warning per call lists such lines.

This rule is stricter than `loadDialogueLipSync()`, which warns about kanji
only when there is no explicit `spokenText`. An Irodori `spokenText` usually
has kanji, and taking vowels from just its kana would give wrong shapes
silently. `lipSyncText` is not part of the cache key. The track is built
from the cached WAV on every run, never stored, so editing `lipSyncText`
takes effect without synthesis. The track is built with
`@celesta.studio/character`'s exported `decodeWav`, `buildEnvelope`, and
`lipSyncTimeline`. `lipSyncFromAudio` and `waveformVowelText` are not
exported.

The timeout is an idle timeout. It runs out when the server sends nothing
for `timeout` ms, and it restarts with every byte. An Irodori line of
several chunks can stream for far longer than ten minutes without anything
going wrong. A non-streamed response sends nothing until it is done, so
there the idle timeout bounds the whole synthesis.

Requests go through the `undici` package (MIT), bundled into the plugin,
with its own `Agent`. That Agent's `headersTimeout` and `bodyTimeout` are
both set to `timeout`. Its `bodyTimeout` is the time between body chunks,
which is exactly the idle timeout. Node's global `fetch` is undici too, but
its 300 s defaults would cut off a slow server below the plugin's
timeout. Passing another undici version's `Agent` to the global `fetch` is
not reliable. The same package's `FormData` sends the reference-audio
uploads. SSE is parsed with `eventsource-parser` (MIT). The considered
alternatives were plain `node:http` (no dependency, but SSE, redirects, and
multipart written by hand), and `ky` or `got`. `ky` runs on the global
`fetch` and inherits its timeouts. `got` brings far more than is needed.
The bundled packages' license texts ship with the plugin.

This choice is checked first, before anything else is built. `build.mts`
bundles the module as ESM with esbuild (`format: 'esm'`,
`platform: 'node'`), and no `createRequire` banner is added there or in
the CLI's bundling of the entry. undici is CommonJS and `require`s Node's
modules. In an ESM bundle such calls can fail at run time with
`Dynamic require of "…" is not supported`. A minimal module that sends one
request through bundled undici is built with `build.mts` and run through
Celesta's CLI. If it fails, the bundling is fixed where the cause is. That
may be in this plugin's build, or in Celesta's `build.mts` or the CLI's
bundling, for example by giving ESM bundles a `require`. A fix in Celesta
is its own pull request there, and it raises the oldest Celesta release
this plugin supports. Other plugins with CommonJS dependencies gain from
it too.

It did fail, with `Dynamic require of "node:assert" is not supported`.
Celesta's CLI now gives an entry's bundle a `require`
(celesta-studio/Celesta#960), and the plugin's own build also gives its
bundle one, through an esbuild banner, so the plugin runs on a CLI with or
without that change (checked on both).

### Speakers

```ts
type SpeechVoice = IrodoriVoice | KokoroVoice | GenericVoice;

interface CommonVoice {
  baseUrl: string;      // e.g. 'http://127.0.0.1:8088' or 'https://example.com/irodori';
                        // trailing slashes are trimmed and '/v1/...' appended as text,
                        // so a reverse proxy's sub-path is kept
  apiKey?:              // where the key comes from; never the key itself
    | { file: string }                  // e.g. '~/.config/celesta/irodori-key'
    | { command: readonly string[] }    // e.g. ['op', 'read', 'op://Private/Irodori/credential']
    | { env: string };
  speed?: number;       // OpenAI's `speed`, 0.25–4.0
  extraBody?: Record<string, JsonValue>; // deep-merged into the request body
  revision?: string;
}

interface IrodoriVoice extends CommonVoice {
  server: 'irodori';
  voice?: string | { id: string }  // registered voice id, or 'none' for caption-only
        | { file: string };         // a reference clip in the project, uploaded by the plugin
  model?: string;                  // default 'irodori-tts'
  irodori?: IrodoriOptions;
}

interface KokoroVoice extends CommonVoice {
  server: 'kokoro';
  voice: string;                   // 'jf_alpha', or a blend such as 'jf_alpha+jf_nezumi'
  model?: string;                  // default 'kokoro'
  lang_code?: string;              // defaults to the voice's first letter ('jf_alpha' → 'j')
                                   // unless the server sets DEFAULT_VOICE_CODE
  volume_multiplier?: number;
  normalization_options?: KokoroNormalizationOptions;
}

interface GenericVoice extends CommonVoice {
  server: 'generic';
  model: string;
  voice: string | { id: string };
  instructions?: string;
}
```

- **The servers' own names.** `IrodoriOptions` types every field of
  Irodori-TTS-Server's `IrodoriOptions` model (`caption`, `seed`,
  `num_steps`, `cfg_scale_text`, `cfg_scale_caption`, `cfg_scale_speaker`,
  `duration_scale`, `ref_wav(s)`, `ref_latent(s)`, `ref_embed`, `no_ref`,
  `seconds`, `chunking_enabled`, `chunk_min_chars`, …, about 45), under the
  server's names and types. `KokoroNormalizationOptions` does the same for
  Kokoro-FastAPI's `NormalizationOptions`. Celesta's own fields (`baseUrl`,
  `apiKey`, `extraBody`, `revision`, `lipSyncText`) stay camelCase.
- **Unknown fields fail at `config`.** The error names the known ones and
  says to pass anything else through `extraBody`, which is how a field newer
  than the plugin is reached.
- **`extraBody` and merging.** `extraBody` may not set what a typed field
  covers. This includes `model`, `voice`, `speed`, `instructions`, the
  typed fields inside `irodori`, and Kokoro's typed fields. Such a key fails
  at `config`, naming the typed field to use instead. `extraBody` is meant
  for fields the plugin does not know. The same merge applies to
  `extraBody` and to a line's `voice` over its speaker:
  - plain objects merge key by key, recursively;
  - arrays and scalars replace;
  - `null` is sent as `null`;
  - `undefined` is dropped.
- **Fields the plugin owns** are refused in `extraBody` and in the typed
  options, at `config`, with a hint: `input`, `response_format`,
  `stream_format`, and, for Kokoro's `/dev/captioned_speech`, `stream`
  (sent as false), `return_timestamps` (sent as true), and
  `return_download_link`. Audio is always requested as WAV.
- **API key.** Sent as `Authorization: Bearer`. It comes from one of three
  sources, and `file` is the one the README leads with:
  - `file`: a file outside the project, with `~` expanded and the content
    trimmed. This works in the desktop app, which does not inherit a login
    shell's environment.
  - `command`: run with `execFile`, without a shell, and its trimmed stdout
    is the key. This lets a password manager's CLI supply the key, for
    example 1Password's `op read` or Keeper Commander, which can ask for
    Touch ID. It runs with a timeout (120 s, long enough for a Touch ID
    prompt) and the call's `signal`. A success is remembered for the
    process, per source, so the command runs once. A failure or
    cancellation is not remembered, so the next run asks again. Its stdout
    never appears in an error. A failure reports the exit status and
    stderr.
  - `env`: an environment variable. It is for terminals and CI; launched
    from the Dock or Finder, the app does not see shell variables.

  The key is not read until a line actually needs the server, so a fully
  cached project opens and exports without it, as a COEIROINK project does
  with the engine closed. A source that gives no key fails that line at
  `request`. The key is in no cache key, entry, or message.
- **Reference audio.** `voice: { file }` names a clip in the project
  (resolved from the entry file, like `cacheDir`). Before synthesizing, the
  plugin uploads it to Irodori-TTS-Server under the id
  `celesta-<first 16 hex of its SHA-256>`. The id has no extension, since
  the server allows only `[A-Za-z0-9_-]` in ids. The multipart part's file
  name keeps the clip's extension, which the server uses to store it. It
  asks `GET /v1/audio/voices/{id}` first and uploads with
  `POST /v1/audio/voices` (multipart `file`, `voice_id`) only on a 404, so
  one clip is stored on a server once. A 409 from a concurrent upload counts
  as success. The check and upload happen once per `(baseUrl, id)` per
  call, however many lines use the clip. The clip is hashed on every run,
  hits included, because its hash is part of the key. A missing clip
  therefore fails at `config` even when the line is cached. The request then uses that id as `voice`. The cache key holds
  the clip's hash, not its path, so replacing the clip synthesizes again.
  A local server and a remote one need nothing different. The upload API
  takes one waveform file per id. Multi-clip groups (`voices.json`) and
  latents stay on the server, named by id. The plugin never deletes
  uploaded voices.
- **Paths are the server's.** Irodori's `ref_wav(s)`, `ref_latent(s)`,
  `ref_embed`, and `lora_adapter` are paths on the server's machine. The
  plugin passes them as they are and does not read them. The cache key sees
  only the path, so replacing the file behind such a path needs a
  `revision` bump. The README says so.

### Requests per adapter

- **`irodori`:** `POST {baseUrl}/v1/audio/speech` with
  `stream_format: 'sse'` and `response_format: 'wav'`. Each `audio_chunk`
  event carries `index`, `text`, `seed`, and a complete WAV
  (`audio_base64`). The plugin joins the chunks' samples into one WAV (the
  server itself concatenates with no silence between chunks) and records
  each chunk's text, sample span, and seed. `done` ends the stream. Once
  the stream has started the HTTP status is 200, so the server reports
  failures as an `error` event (`{ error: { message, type, code } }`, for
  example `code: 'synthesis_queue_timeout'` when its queue wait runs out);
  that fails the line at `request` with the server's message. A stream that
  ends without `done`, a `done` after no chunk, or a chunk whose sample
  rate, channel count, sample format, or bit depth differs from the first
  one's, fails at `request` too. The server takes a synthesis slot per chunk, so another
  client's request may run between two chunks of a line.
- **`kokoro`:** `POST {baseUrl}/dev/captioned_speech` with
  `response_format: 'wav'`, not streamed. The response is
  `{ audio, audio_format, timestamps }` (`audio_format` is a MIME type such
  as `audio/wav`), and each timestamp is
  `{ word, start_time, end_time }` in seconds. The words are recorded as
  spans. When `timestamps` is null or empty, the asset has no spans and
  nothing fails. Japanese voices return an empty list (checked 2026-12-06),
  so in Japanese Kokoro gives waveform lip sync only.
- **`generic`:** `POST {baseUrl}/v1/audio/speech` with
  `response_format: 'wav'`, not streamed. No spans.

Every response must decode as a PCM WAV with samples, or the line fails at
`decode`. Some servers stream WAV with a placeholder length in the header.
The plugin reads the data chunk's real length and writes the cached WAV
with a corrected header. `@celesta.studio/character`'s WAV reader rejects
placeholder lengths, and `planDialogue()`, `matchVoiceLevels()`, and
`loadDialogueLipSync()` read the cached file with it.

### Cache

As in COEIROINK: `<key>.wav` committed by `<key>.json` (written last,
through a temporary file and a rename), a format number, a size and SHA-256
check on read, and a hit that never touches the server. The key is the
SHA-256 of canonical JSON, with object keys sorted at every level so that
the order they were written in does not matter. It covers the format, the
adapter (`server`), the text, every
setting that reaches the request body (typed fields, `extraBody`, `model`,
`voice` with a `{ file }` clip as its hash, `speed`) except
`irodori.seed`, and the revisions. `baseUrl` and the API key are not in
the key, so moving from a local server to a remote one keeps the cache.

Several runtimes can run `prepare()` for one entry at once: the editor's
preview, its audio pass, schema and refresh runs, export, and MCP. Each
synthesis therefore holds a lock file, `<key>.lock`, created with `wx` and
holding its pid and start time. Another runtime that wants the same key
waits for the entry instead of synthesizing it again. It takes the lock
over only when the holder's pid is gone, or when the file has not been
touched for 30 seconds. The holder touches it on a timer for as long as it
holds it, whatever it waits for: the queue of its own lines, a key prompt,
or a slow server. (An earlier draft touched it only as the server streamed
and judged staleness by the idle timeout; a line that waited in the queue
longer than that was then synthesized twice.) Where the filesystem has no
hard links, the lock is created exclusively in place. This keeps one take
per key, and a server that handles one request at a time does not get the
same line twice.

A failure that every remaining line would meet too (the key cannot be read,
the server cannot be reached or stops answering, a 401 or 403) stops the
lines still queued: no key prompt per line, no full timeout per line.

The entry records the server's answer: the chunk or word spans, and for
Irodori the seed of the take.

**Takes (Irodori).** The plugin always sends a seed, so one number
reproduces a whole take. Without one, the server would pick a different
seed for each chunk.

- When `irodori.seed` is set, the plugin sends it. Otherwise the plugin
  draws a random seed for each synthesis, below 2^53 so that it stays
  exact as a JavaScript number when recorded and copied back. The
  server's own random seeds go up to 2^63 and would lose digits in
  `JSON.parse`. An `irodori.seed` that is not a safe integer fails at
  `config`.
- Two lines of one call with the same key but different `irodori.seed`
  fail at `config`, naming both. They would overwrite each other's entry.
  The error says to give one of them a `revision` to keep both takes.
- The seed is recorded in the entry, but it is not part of the key.
  - A cache hit with no `irodori.seed` returns the cached take, whatever
    its seed.
  - A cache hit with `irodori.seed` returns the take only when the seeds
    match. Otherwise it synthesizes again.
- **Redo a line** whose take came out badly: `refresh` with its id, once.
  Being unpinned, it gets a new random seed. Alternatively, change the
  line's `revision`. That gives a new key, and the old take stays on disk,
  so changing it back returns the old take.
- **Pin a take:** copy its recorded seed into `irodori.seed`. The key does
  not change and the seeds match, so nothing is synthesized. If the cache
  is lost, the same seed gives the same take on the same server and model
  (byte-identical in the 2026-12-06 check), though other hardware or
  another model version may differ.
- A `refresh` left in the script synthesizes again on every run. The README
  says to remove it afterwards and to prefer `revision` for lasting
  changes.

### Result

`NarrationAsset` has `audio`, `metadata`, `duration`, `spokenText`, `key`,
`cached`, `server`, `seed` (Irodori; absent otherwise), and `spans`:
`{ kind: 'chunk' | 'word', text, start, end }[]` in seconds. `NarratedLine`
adds `audio`, `lipSync` (waveform; a line's own `lipSync` wins), and
`narration`.

### Errors

`NarrationError` with `lineId`, `speaker`, and `stage`: `config`,
`request`, `decode`, or `write`. Messages name the endpoint (origin and
path, never the key), the HTTP status and the first 500 bytes of an error
body, a timeout with its length, or "could not reach the server at …;
start it or fix the speaker's baseUrl". Irodori's `synthesis_queue_timeout`
(a 503, or an SSE `error` event) says that the server is busy and that the
server's `IRODORI_SYNTHESIS_WAIT_TIMEOUT` (300 s by default) can be raised.

### Release

A component-only plugin builds one `any.zip` with `scripts/package.mts`,
which also collects the license texts of the npm packages the module
bundles under `licenses/npm/`. The repository starts
local. Pushing it to GitHub is done with the maintainer's go-ahead, and
registering it for Trusted Publishing on registry.celesta.studio is the
maintainer's step. The work is done when the plugin, its tests, the release
workflow, and the README are committed here, and Celesta's docs change that
links to it is ready. Publishing a version follows the push and the
registry registration.

### Docs and the Agent Skill

The plugin's README is its guide: setup per server (Irodori-TTS-Server
local and remote, Kokoro-FastAPI with `lang_code`), the speaker types,
captions and emoji for delivery, `lipSyncText`, seeds and takes, and the
cache. Celesta's plugin list and the dialogue guide (en/ja) link to it,
and so does the Celesta Agent Skill's `references/dialogue.md`.

## Left to the builder

- Read Irodori-TTS-Server's `IrodoriOptions` and Kokoro-FastAPI's
  `NormalizationOptions` at the versions checked, and write the types and
  checks from them. Record those versions in the README.
- Test fixtures: record real responses (SSE stream, captioned JSON, plain
  WAV, voice upload) from the servers. The author's Irodori-TTS-Server
  (CUDA) and Kokoro-FastAPI are reachable from the development machine.
  Unit tests replay the responses through a mock transport (undici's
  `MockAgent`, or a local HTTP server if the requests end up on
  `node:http`). Integration tests serve the same recordings from a local
  HTTP server to Celesta's CLI.
- Whether Kokoro gives word timestamps for English voices, to cover the
  `word` spans with a recorded fixture.
- How the warning for kanji-only lip sync reaches the author (the bridge's
  stderr through `console.warn`, as `loadDialogueLipSync()` does).
- The lock's edge cases, with these pitfalls in mind:
  - Re-check the cache after taking the lock.
  - Under `refresh`, a waiter accepts an entry written after its own call
    began, instead of synthesizing a second time.
  - Write the lock with its pid in one step (a temporary file `link`ed to
    `<key>.lock`), so no lock is ever seen empty.
  - Take a stale lock over by renaming it to a unique name and checking
    that the renamed file is still the stale one, so two waiters cannot
    remove each other's fresh lock.
  - Treat `EPERM` from `process.kill(pid, 0)` as alive.

## Irodori-TTS v5 (2026-12-12)

Irodori-TTS-Server moved to Irodori-TTS v5 (checked at `274f55f` with
`Aratako/Irodori-TTS-v5-Small`). It serves v5 checkpoints only, and its
`irodori` options changed:

- `caption` became `voice_caption` (who speaks, a speaker source of its own,
  not combined with a reference voice) and `style_caption` (how it is
  spoken, with any speaker). `cfg_scale_caption`, `max_caption_len`,
  `cfg_scale`, and the `joint` guidance mode went too. The server refuses
  them with an error naming the replacement.
- New options: `cfg_scale_voice`, `cfg_scale_style`, `cfg_scale_tag`, their
  `cfg_min_t_*`, `max_voice_len`, `max_style_len`, `speaker_uncond_mode`,
  and continuation (`original_text`, `continuation_wav`,
  `continuation_latent`).
- Delivery is written as tags in the text, free-form (`[soft giggle]`) or
  scoped (`<whisper>…</whisper>`), in place of v4's emoji.
- The SSE events, the seed, and the 48 kHz mono 16-bit chunks are as before.

The plugin follows the server, as it names options by the server's names:
the typed `irodori` options are v5's, and v4's are refused at `config` with
v5's names. A v4 server still gets `caption` through `extraBody`. The text
the mouth's vowels come from leaves tags out. The fixtures were recorded
again from the v5 server.

The cache key does not cover the model the server runs, so a line whose
request did not change keeps its v4 take after the server moves to v5; a
`revision` makes the new model synthesize it.

## Later

- Starting a local Irodori-TTS-Server on demand from the plugin and
  stopping it with the bridge.
- A span-based extension point in `@celesta.studio/character` so that
  `paginateSubtitles()` and similar helpers can use chunk and word spans.
- OpenAI's Realtime API (`gpt-realtime-2.1-mini`).
