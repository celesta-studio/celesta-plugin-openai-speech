# OpenAI-compatible speech plugin: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A second-tier Celesta plugin, `celesta-studio.openai-speech`, whose
`prepareNarration()` narrates a script through Irodori-TTS-Server,
Kokoro-FastAPI, or any server with OpenAI's `POST /v1/audio/speech`, cached
on disk, with waveform lip sync.

**Architecture:** A component-only plugin. Its module (`js/src/index.ts`) is
bundled by a Celesta checkout's `scripts/plugins/build.mts`. Everything
except `index.ts` is plain TypeScript that imports nothing from
`@celesta.studio/*`, so unit tests run without Celesta. `index.ts` adds
the lip sync with `@celesta.studio/character`, and integration tests run it
through Celesta's CLI. Requests go through a bundled `undici` with one
`Agent` per timeout. Each server has an adapter that turns a resolved job
into PCM samples and spans.

**Tech Stack:** TypeScript (ESM, Node ≥ 24), undici, eventsource-parser,
Vitest 5, pnpm.

**Spec:** [`docs/designs/2026-12-06-openai-compatible-speech.md`](../designs/2026-12-06-openai-compatible-speech.md). Read it before any task; this plan
argues from it and does not repeat its reasons.

## Global Constraints

- Repository `celesta-studio/celesta-plugin-openai-speech`. It is local
  only; nothing is pushed or published by this plan.
- Plugin id `celesta-studio.openai-speech`; import
  `@celesta-plugin/celesta-studio.openai-speech`; license `MIT OR Apache-2.0`.
- Celesta floor: 0.11.0 (tag `v0.11.0`). It rises only if Task 1 needs a
  fix in Celesta.
- Node ≥ 24. Tests and scripts are TypeScript (`.mts`), run with Vitest or
  directly by Node; tests import `../src/*.ts`, never `dist`.
- One-off package binaries run through `pnpx --package=…`, not `npx`.
- Nothing writes to stdout during `prepareNarration()`. Warnings go through
  `console.warn`.
- Extension fields keep the servers' own snake_case names. Celesta's own
  fields are camelCase: `baseUrl`, `apiKey`, `extraBody`, `revision`,
  `lipSyncText`.
- Defaults: `cacheDir` `'./.celesta/voices'`, `concurrency` 1, `timeout`
  600000 ms (idle), `lipSync` true, Irodori `model` `'irodori-tts'`,
  Kokoro `model` `'kokoro'`, key command timeout 120000 ms.
- Audio is always requested as WAV. Plugin-owned fields: `input`,
  `response_format`, `stream_format`, and for Kokoro `stream` (false),
  `return_timestamps` (true), and `return_download_link`.
- The API key is never in a cache key, an entry, an error, or a log.
- Never amend commits; each step's fix is a new commit. Commit and test
  steps are separate commands.
- During red/green runs, run only the new test file. Run the full suite
  once at the end of each task.
- Every commit message ends with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A long Irodori line on a busy server.** The SSE stream stays open for
   minutes, with gaps between chunks longer than undici's 300 s defaults.
   The line must not time out while the server keeps sending within
   `timeout`. Pinned by Task 1's idle-timeout tests, with a 2 s timeout and
   a server that pauses 1.5 s between events.
2. **The editor runs `prepare()` in several runtimes at once.** Exactly one
   of them synthesizes a given key; the others wait and read its entry.
   Pinned by Task 7's two-process lock tests and Task 8's racing-calls
   test.
3. **The desktop app has no shell environment.** A cached project opens
   without a key, and `{ file }` and `{ command }` keys work. Pinned by
   Task 4 and by Task 8's "cached line needs no key" test.
4. **A WAV whose header says 0 or `0xFFFFFFFF` bytes**, from a streaming
   server. It is cached with a correct header that
   `@celesta.studio/character` reads. Pinned by Task 2's placeholder tests
   and Task 9's integration test, which plans a cached line.
5. **Pinning a seed copied from a take.** It must not synthesize again, and
   the same line used twice with different seeds must fail at `config`.
   Pinned by Task 8's seed tests.

---

## File structure

```
plugin.json                       manifest (id, module, licenses)
LICENSE-MIT, LICENSE-APACHE
README.md                         the plugin's guide (Task 12)
licenses/npm/<package>/LICENSE    bundled dependencies' license texts
.github/workflows/ci.yml          unit + integration (Celesta v0.11.0 and main)
.github/workflows/release.yml     any.zip → publish-plugin-action
js/package.json, pnpm-lock.yaml
js/tsconfig.json                  as inochi2d's js/tsconfig.json
js/vitest.config.mts              unit tests: test/**/*.test.mts
js/vitest.integration.config.mts  integration: test-integration/**/*.test.mts
js/src/index.ts        prepareNarration() = narrate() + lip sync (imports @celesta.studio/character)
js/src/types.ts        public types (voices, lines, options, assets)
js/src/errors.ts       NarrationError, NarrationStage
js/src/json.ts         canonicalJson, mergeJson, sha256Hex
js/src/schema.ts       field tables of Irodori / Kokoro / generic, owned fields
js/src/config.ts       resolveJob(): checks, merge, body, cache key
js/src/wav.ts          parseWav, encodeWav, concatWavs
js/src/http.ts         undici transport: JSON, SSE, GET, multipart, idle timeout
js/src/api-key.ts      resolveApiKey(): file / command / env
js/src/voices.ts       ensureVoice(): upload of `voice: { file }` clips
js/src/adapters/irodori.ts, kokoro.ts, generic.ts, index.ts
js/src/cache.ts        entries and per-key locks
js/src/narrate.ts      the orchestration, without lip sync
js/src/lipsync-text.ts lip-sync text choice and timeline → keyframes
js/scripts/record-fixtures.mts    records server responses into test/fixtures
js/scripts/package.mts            builds the any.zip archives
js/test/*.test.mts, js/test/fixtures/*, js/test/helpers/replay-server.mts
js/test-integration/harness.mts, *.test.mts
```

---

### Task 1: Scaffold, undici transport, and the bundling check

This task answers the spec's first question: does a bundled undici run
inside Celesta's CLI?

**Files:**
- Create: `plugin.json`, `LICENSE-MIT`, `LICENSE-APACHE` (copy inochi2d's),
  `.gitignore` (`node_modules`, `dist`, `js/test-integration/.work`),
  `js/package.json`, `js/tsconfig.json`, `js/vitest.config.mts`,
  `js/vitest.integration.config.mts`, `js/src/http.ts`, `js/src/index.ts`,
  `js/test/http.test.mts`, `js/test/helpers/replay-server.mts`,
  `js/test-integration/harness.mts`, `js/test-integration/bundle.test.mts`

**Interfaces:**
- Produces (`http.ts`):
  - `interface HttpOptions { timeoutMs: number; signal?: AbortSignal; authorization?: string }`
  - `interface HttpResponse { status: number; headers: Record<string, string>; body: Uint8Array }`
  - `postJson(url: string, body: unknown, options: HttpOptions): Promise<HttpResponse>`
  - `getUrl(url: string, options: HttpOptions): Promise<HttpResponse>`
  - `postMultipart(url: string, fields: Record<string, string>, file: { field: string; name: string; bytes: Uint8Array }, options: HttpOptions): Promise<HttpResponse>`
  - `postSse(url: string, body: unknown, options: HttpOptions, onEvent: (event: { event: string; data: string }) => void): Promise<{ status: number; body?: Uint8Array }>`. A non-2xx status returns its body without parsing events.
  - `class HttpError extends Error { kind: 'unreachable' | 'timeout' | 'cancelled' | 'read'; url: string }`. `url` is origin + path only.
- Produces (`test/helpers/replay-server.mts`):
  `startReplayServer(routes: Route[]): Promise<{ url: string; requests: RecordedRequest[]; close(): Promise<void> }>`.
  A `Route` matches method + path. It answers with a status, headers, and
  a body, or with timed chunks `{ delayMs, data }[]` for SSE and pauses.
- Produces (`test-integration/harness.mts`):
  - `celestaCheckout(): string`. Reads `CELESTA_CHECKOUT` and throws with a
    setup hint when it is unset.
  - `buildPlugin(checkout: string): Promise<string>`. Runs
    `node <checkout>/scripts/plugins/build.mts <repo root> --out <work>/dist`
    and returns the dist directory.
  - `runEntry(checkout: string, pluginPath: string, entry: string, env?: Record<string, string>): Promise<{ firstLine: unknown; stderr: string }>`.
    Spawns `node <checkout>/packages/cli/dist/cli.js <entry>` with
    `CELESTA_PLUGIN_PATH=pluginPath`, reads the first stdout line as JSON,
    then ends stdin.

- [ ] **Step 1: Scaffold.**
  - `plugin.json`: `{ "id": "celesta-studio.openai-speech", "version": "0.0.1", "license": "MIT OR Apache-2.0", "module": "js/src/index.ts", "licenses": ["LICENSE-MIT", "LICENSE-APACHE"] }`.
  - `js/package.json`: name `@celesta-plugin/celesta-studio.openai-speech`,
    `private`, `type: module`, `engines.node >=24`.
    - Scripts: `test` = `tsc -p test && vitest run`;
      `test:integration` = `vitest run -c vitest.integration.config.mts`.
    - Dependencies: `undici`, `eventsource-parser`.
    - Dev dependencies: `@types/node`, `typescript`, `vitest`.
  - `js/test/tsconfig.json`: as inochi2d's. It includes `./**/*.mts` and
    `../src/**/*.ts`, excluding `../src/index.ts`.
  - Run `pnpm install` in `js/`.
- [ ] **Step 2: Write failing tests** in `js/test/http.test.mts` against
  `startReplayServer`:
  - `postJson` sends `content-type: application/json`, and sends
    `authorization: Bearer k` when it is given.
  - `postSse` delivers events `audio_chunk`, `audio_chunk`, `done` in
    order.
  - A server that pauses 1500 ms between SSE events, with
    `timeoutMs: 2000`, completes.
  - A server that pauses 2500 ms with `timeoutMs: 2000` rejects with
    `HttpError` of kind `'timeout'`.
  - A non-streamed response that sends nothing for 2500 ms with
    `timeoutMs: 2000` rejects with kind `'timeout'`.
  - An aborted `signal` rejects with kind `'cancelled'`.
  - A closed port rejects with kind `'unreachable'`.
  - `postMultipart` sends `voice_id` and a `file` part whose filename is
    `clip.wav`.
- [ ] **Step 3: Run** `pnpm vitest run test/http.test.mts` in `js/`.
  Expect FAIL (module not found).
- [ ] **Step 4: Implement `http.ts`.** Use one `undici.Agent` per distinct
  `timeoutMs`, with `headersTimeout` and `bodyTimeout` both set to
  `timeoutMs`. Use undici's own `request` and `FormData`, never the global
  `fetch`. Parse SSE with `eventsource-parser`'s `createParser`. Map
  undici's `HeadersTimeoutError` and `BodyTimeoutError` to `'timeout'`,
  aborts to `'cancelled'`, and connection errors to `'unreachable'`.
- [ ] **Step 5: Run** the same test file. Expect PASS.
- [ ] **Step 6: Bundling check.**
  - Make `js/src/index.ts` temporarily export
    `probe(url: string): Promise<number>`, which returns
    `(await getUrl(url, { timeoutMs: 5000 })).status`.
  - Write `test-integration/bundle.test.mts`. It starts a replay server
    answering `GET /ping` with 204, builds the plugin, and writes an entry
    under `test-integration/.work/`. That entry's `prepare()` calls
    `probe()` and writes the status to the path in `OUT_FILE`, and its
    default export is a minimal composition copied from a Celesta example.
  - The test runs the entry and asserts that the first line has no
    `error`, and that `OUT_FILE` holds `204`.
- [ ] **Step 7: Run.** In the Celesta checkout, run
  `pnpm install && pnpm run build:runtime`. Then, in `js/`, run
  `CELESTA_CHECKOUT=<checkout> pnpm run test:integration`.
  - Expect PASS.
  - If the first line's error mentions `Dynamic require`, stop and report.
    The fix belongs where the design says: a Celesta pull request, which
    raises the floor. It needs the maintainer's go-ahead.
- [ ] **Step 8: Run the full unit suite** (`pnpm test`). Expect PASS.
- [ ] **Step 9: Commit.**
  `git add -A && git commit -m "Scaffold the plugin with an undici transport checked through Celesta's CLI"`.

### Task 2: JSON helpers and WAV handling

**Files:**
- Create: `js/src/json.ts`, `js/src/wav.ts`, `js/test/json.test.mts`, `js/test/wav.test.mts`

**Interfaces:**
- Produces (`json.ts`):
  - `type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }`
  - `canonicalJson(value: JsonValue): string`. Keys are sorted at every
    level and there is no whitespace.
  - `mergeJson(base: JsonValue | undefined, over: JsonValue | undefined): JsonValue | undefined`.
    Plain objects merge recursively, arrays and scalars replace, `null`
    replaces, and `undefined` keys are dropped.
  - `sha256Hex(data: Uint8Array | string): string`
- Produces (`wav.ts`):
  - `interface PcmWav { sampleRate: number; channels: number; format: 1 | 3; bitsPerSample: number; data: Uint8Array }`
  - `parseWav(bytes: Uint8Array): PcmWav`
  - `encodeWav(wav: PcmWav): Uint8Array`
  - `durationOf(wav: PcmWav): number` (seconds)
  - `concatWavs(parts: readonly PcmWav[]): { wav: PcmWav; spans: { start: number; end: number }[] }`

- [ ] **Step 1: Write failing tests.**
  - `json.test.mts`:
    - `canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 1, e: 0 }] } })` is
      `'{"a":{"c":[3,{"e":0,"f":1}],"d":2},"b":1}'`.
    - `mergeJson({ a: { x: 1, y: 2 }, l: [1] }, { a: { y: 3 }, l: [2] })`
      equals `{ a: { x: 1, y: 3 }, l: [2] }`.
    - `mergeJson({ a: 1 }, { a: null })` equals `{ a: null }`.
    - `mergeJson({ a: 1 }, { a: undefined })` equals `{ a: 1 }`.
  - `wav.test.mts`:
    - An encoded 48000 Hz mono 16-bit WAV parses back to the same
      `PcmWav`.
    - A WAV whose data size is `0xFFFFFFFF` parses with
      `data.length === file length − data offset`.
    - A WAV whose data size is `0` with samples after it does the same.
    - An odd trailing byte is dropped to a whole frame.
    - A non-PCM format code (2) throws `/not PCM/`.
    - `concatWavs` of 3 parts of 0.5 s, 1 s, and 0.25 s gives spans
      `[0, 0.5]`, `[0.5, 1.5]`, `[1.5, 1.75]`.
    - `concatWavs` throws `/sample rate|channels|format|bits/` when any of
      those differ.
    - `concatWavs([])` throws `/no audio/`.
- [ ] **Step 2: Run** both test files. Expect FAIL.
- [ ] **Step 3: Implement `json.ts` and `wav.ts`.** `parseWav` walks the
  RIFF chunks. It accepts format 1 (PCM) and 3 (float), and
  `WAVE_FORMAT_EXTENSIBLE` whose subformat is one of them. The data
  length is the declared size unless that size is 0, `0xFFFFFFFF`, or
  past the end of the file; then it runs to the end of the file. It is
  always truncated to whole frames. `encodeWav` writes a 44-byte canonical
  header.
- [ ] **Step 4: Run** both test files. Expect PASS.
- [ ] **Step 5: Run the full unit suite**, then commit:
  `git add -A && git commit -m "Add canonical JSON, merging, and WAV parsing with placeholder sizes"`.

### Task 3: Public types, errors, field tables, and job resolution

**Files:**
- Create: `js/src/types.ts`, `js/src/errors.ts`, `js/src/schema.ts`, `js/src/config.ts`, `js/test/config.test.mts`

**Interfaces:**
- Produces (`errors.ts`):
  - `type NarrationStage = 'config' | 'request' | 'decode' | 'write'`
  - `class NarrationError extends Error { readonly lineId: string; readonly speaker: string | undefined; readonly stage: NarrationStage; constructor(lineId: string, speaker: string | undefined, stage: NarrationStage, message: string, cause?: unknown) }`
  - The message is
    `prepareNarration(): line "<id>" (speaker "<s>") failed at <stage>: <message>`,
    as in COEIROINK's `NarrationError`.
- Produces (`types.ts`):
  - `ApiKeySource`, `CommonVoice`, `IrodoriVoice`, `KokoroVoice`,
    `GenericVoice`, and `SpeechVoice`, exactly as the spec's Speakers
    block.
  - `IrodoriOptions`: every field in the table below, all optional.
  - `KokoroNormalizationOptions`: the nine boolean fields below.
  - `type VoiceOverride = DeepPartial<Omit<IrodoriVoice, 'server'>> | DeepPartial<Omit<KokoroVoice, 'server'>> | DeepPartial<Omit<GenericVoice, 'server'>>`,
    with `DeepPartial` defined in `types.ts`.
  - `interface NarrationLineBase { id: string; speaker?: string; text?: unknown; spokenText?: string; audio?: string; lipSyncText?: string; voice?: VoiceOverride }`
  - `interface PrepareNarrationOptions { speakers: Readonly<Record<string, SpeechVoice>>; cacheDir?: string; concurrency?: number; timeout?: number; signal?: AbortSignal; revision?: string; refresh?: boolean | readonly string[]; lipSync?: boolean }`
  - `interface SpeechSpan { kind: 'chunk' | 'word'; text: string; start: number; end: number }`
  - `interface NarrationAsset { audio: string; metadata: string; duration: number; spokenText: string; key: string; cached: boolean; server: 'irodori' | 'kokoro' | 'generic'; seed?: number; spans: SpeechSpan[] }`
- Produces (`config.ts`):
  - `interface ResolvedJob { server: 'irodori' | 'kokoro' | 'generic'; baseUrl: string; path: string; body: Record<string, JsonValue>; apiKey?: ApiKeySource; clip?: { path: string; sha256: string; fileName: string }; pinnedSeed?: number; keyInput: JsonValue; key: string }`
  - `resolveJob(line: NarrationLineBase, options: PrepareNarrationOptions, entryDir: string): Promise<ResolvedJob>`.
    It throws `NarrationError` at `config`.
  - `body` has no `input`. `voice` is absent when `clip` is set (the
    adapter fills in the uploaded id). For Irodori, `irodori.seed` is
    kept out of `body` and returned as `pinnedSeed`.
  - `keyInput` is `{ format: 1, server, text, body, clip: clip?.sha256 ?? null, revision: <voice and override revisions joined by "\u0000"> ?? null, scriptRevision ?? null }`.
    `key` is `sha256Hex(canonicalJson(keyInput)).slice(0, 32)`.

Irodori fields (Irodori-TTS-Server `IrodoriOptions`, checked at `b3c34e1`):

| type | fields |
|---|---|
| string | `caption`, `ref_wav`, `ref_latent`, `ref_embed`, `lora_adapter` |
| string[] | `ref_wavs`, `ref_latents` |
| boolean | `no_ref`, `ref_ensure_max`, `context_kv_cache`, `trim_tail`, `chunking_enabled` |
| number | `seconds`, `duration_scale`, `min_seconds`, `max_seconds`, `max_ref_seconds`, `ref_normalize_db`, `sway_coeff`, `cfg_scale_text`, `cfg_scale_caption`, `cfg_scale_speaker`, `cfg_scale`, `cfg_min_t`, `cfg_max_t`, `truncation_factor`, `rescale_k`, `rescale_sigma`, `speaker_kv_scale`, `speaker_kv_min_t`, `tail_std_threshold`, `tail_mean_threshold` |
| integer | `num_steps`, `num_candidates`, `speaker_kv_max_layers`, `seed`, `tail_window_size`, `max_text_len`, `max_caption_len`, `chunk_min_chars`, `first_sentence_chunk_min_chars` |
| enum | `t_schedule_mode`: `linear`, `sway`; `decode_mode`: `sequential`, `batch`; `cfg_guidance_mode`: `independent`, `joint`, `alternating` |

Kokoro fields (Kokoro-FastAPI `CaptionedSpeechRequest`, checked at
`b59f648`): `lang_code` (string), `volume_multiplier` (number),
`normalization_options` (object of booleans: `normalize`,
`unit_normalization`, `url_normalization`, `email_normalization`,
`optional_pluralization_normalization`, `phone_normalization`,
`caps_normalization`, `replace_remaining_symbols`, `remove_emoji`),
`voice_aliases` (object), `allow_voice_tags` (boolean), `ssml` (boolean).

- [ ] **Step 1: Write failing tests** in `config.test.mts`. Each error test
  asserts `stage === 'config'` and the message regex.
  - An Irodori speaker with `irodori: { caption: 'x', seed: 42, num_steps: 8 }`
    gives `body.irodori` `{ caption: 'x', num_steps: 8 }`, `pinnedSeed`
    42, `path` `'/v1/audio/speech'`, and `body.model` `'irodori-tts'`.
  - Changing only `irodori.seed` leaves `key` unchanged.
  - Changing `irodori.caption` changes it.
  - Writing the same settings in another key order gives the same `key`.
  - `irodori: { cfg_scale_txt: 1 }` fails with
    `/unknown field `irodori.cfg_scale_txt`.*extraBody/`.
  - `irodori: { num_steps: 1.5 }` fails with `/integer/`.
  - `irodori: { t_schedule_mode: 'fast' }` fails with `/linear.*sway/`.
  - `irodori: { seed: 2 ** 53 }` fails with `/safe integer/`.
  - `extraBody: { model: 'x' }` fails with `/use `model`/`.
  - `extraBody: { irodori: { caption: 'x' } }` fails with
    `/use `irodori.caption`/`.
  - `extraBody: { foo: { bar: 1 } }` puts `foo` into `body`.
  - `response_format` inside `extraBody` fails with `/owned by the plugin/`.
  - The same goes for Kokoro's `stream` and `return_timestamps`.
  - `baseUrl: 'https://h/irodori/'` gives `baseUrl` `'https://h/irodori'`.
  - `baseUrl: 'ftp://h'` fails with `/baseUrl/`.
  - A line override `voice: { irodori: { caption: 'b' } }` over speaker
    `irodori: { caption: 'a', num_steps: 8 }` gives `caption` `'b'` and
    `num_steps` 8.
  - An override with `server` fails with `/server/`.
  - `voice: { file: 'clip.wav' }` reads `<entryDir>/clip.wav`.
    - `clip.sha256` is its hash and `clip.fileName` is `'clip.wav'`.
    - `body.voice` is undefined, and the key changes when the file's bytes
      change.
  - A missing clip fails with `/clip.wav/`.
  - A Kokoro speaker `{ voice: 'jf_alpha' }` gives `path`
    `'/dev/captioned_speech'` and `body.model` `'kokoro'`.
  - A generic speaker without `model` fails with `/model/`.
  - `speed: 5` fails with `/0.25.*4/`.
  - The key's input contains no `apiKey` and no `baseUrl`.
- [ ] **Step 2: Run** `pnpm vitest run test/config.test.mts`. Expect FAIL.
- [ ] **Step 3: Implement** `types.ts`, `errors.ts`, `schema.ts` (the
  tables above, plus the owned fields of Global Constraints), and
  `config.ts`.
  - Merge with `mergeJson`, in this order: speaker voice, then line
    override, then `extraBody`. `extraBody` keys that the typed tables
    cover fail as above.
  - Text is `spokenText ?? text`, which must be a non-empty string.
- [ ] **Step 4: Run** the test file. Expect PASS.
- [ ] **Step 5: Run the full unit suite**, then commit:
  `git add -A && git commit -m "Resolve speakers into checked request bodies and cache keys"`.

### Task 4: API key sources

**Files:**
- Create: `js/src/api-key.ts`, `js/test/api-key.test.mts`

**Interfaces:**
- Consumes: `ApiKeySource` (Task 3).
- Produces:
  - `resolveApiKey(source: ApiKeySource | undefined, signal?: AbortSignal): Promise<string | undefined>`
  - `class ApiKeyError extends Error {}`. Its message never contains the
    command's stdout.
  - `resetApiKeyMemo(): void` (for tests)

- [ ] **Step 1: Write failing tests.**
  - `{ file }` with `~/` expands to `os.homedir()` (stub the home with
    `HOME` set to a temporary directory) and trims `"key\n"` to `'key'`.
  - A missing file throws `/file/`.
  - `{ env: 'X' }` reads it; when unset, it throws `/X/`.
  - `{ command: [process.execPath, '-e', 'process.stdout.write(" k ")'] }`
    gives `'k'`. A second call does not run it again: count runs through a
    temporary file that the script appends to.
  - A command exiting 3 with stderr `nope` throws `/exit.*3.*nope/`, and
    the next call runs it again.
  - A command printing `secret` to stdout and then exiting 1 throws an
    error whose message does not contain `secret`.
  - An aborted signal rejects.
  - Empty output throws `/empty/`.
- [ ] **Step 2: Run** the test file. Expect FAIL.
- [ ] **Step 3: Implement.** Use `execFile` with `shell: false`,
  `timeout: 120000`, and `signal`. Memoize successes by
  `canonicalJson(source)` in a module `Map`; never memoize failures.
- [ ] **Step 4: Run** the test file. Expect PASS.
- [ ] **Step 5: Run the full unit suite**, then commit:
  `git add -A && git commit -m "Read API keys from a file, a command, or the environment"`.

### Task 5: Recorded fixtures and the three adapters

**Files:**
- Create: `js/scripts/record-fixtures.mts`, `js/test/fixtures/*`, `js/src/adapters/{irodori,kokoro,generic,index}.ts`, `js/test/adapters.test.mts`

**Interfaces:**
- Consumes: `http.ts` (Task 1), `wav.ts` (Task 2), `ResolvedJob` (Task 3).
- Produces:
  - `interface SynthesisResult { wav: PcmWav; spans: SpeechSpan[]; seed?: number }`
  - `interface AdapterContext { http: HttpOptions; text: string; voiceId?: string; seed?: number; onProgress?: () => void }`.
    `onProgress` is called on every SSE event and every response body chunk,
    so the caller can keep its lock fresh.
  - `synthesize(job: ResolvedJob, context: AdapterContext): Promise<SynthesisResult>`
    in `adapters/index.ts`, dispatching on `job.server`.
  - `class AdapterError extends Error { stage: 'request' | 'decode'; status?: number; code?: string }`
  - Request bodies:
    - Irodori sends `{ ...body, input, voice: voiceId ?? body.voice, response_format: 'wav', stream_format: 'sse', irodori: { ...body.irodori, seed } }`.
    - Kokoro sends `{ ...body, input, response_format: 'wav', stream: false, return_timestamps: true, return_download_link: false }`.
    - Generic sends `{ ...body, input, response_format: 'wav' }`.

- [ ] **Step 1: Write `scripts/record-fixtures.mts`.** It takes
  `--irodori <url>` and `--kokoro <url>`. It writes, under
  `test/fixtures/`:
  - `irodori-sse-seed42.txt`: the raw SSE of
    `'こんにちは、今日はいい天気ですね。散歩に行きましょう。'` with
    `voice: 'none'`, `irodori: { caption: '落ち着いた女性の声', chunk_min_chars: 10, seed: 42 }`
  - `irodori-error-400.json`: the body of a request with
    `irodori: { num_steps: -1 }`
  - `kokoro-captioned-ja.json`: `jf_alpha`, `'こんにちは。'`
  - `kokoro-captioned-en.json`: `af_heart`, `'Hello world.'`
  - `generic-speech.wav`: Kokoro's `/v1/audio/speech`, `af_heart`,
    `'Hello.'`, WAV
  - `fixtures.json`: the server versions from `/health` and `/v1/models`,
    and the date
- [ ] **Step 2: Record.** Run
  `node scripts/record-fixtures.mts --irodori <Irodori-TTS-Server URL> --kokoro http://localhost:8880`
  in `js/`.
  - Check `kokoro-captioned-en.json` for non-empty `timestamps`, and
    record whether there are any in `fixtures.json`.
  - Commit the fixtures:
    `git add js/scripts/record-fixtures.mts js/test/fixtures && git commit -m "Record server responses for tests"`.
- [ ] **Step 3: Write failing tests** in `adapters.test.mts`. They replay
  the fixtures with `startReplayServer`.
  - The Irodori fixture gives 3 chunk spans whose texts join to the input,
    `seed` 42, a 48000 Hz mono 16-bit `wav`, and
    `durationOf(wav) === last span end`. The request body has
    `stream_format: 'sse'`, `response_format: 'wav'`, `irodori.seed: 42`,
    and `voice: 'celesta-abc'` when `voiceId` is given.
  - An SSE `error` event `{ error: { code: 'synthesis_queue_timeout', message: 'busy' } }`
    rejects with a stage `'request'` `AdapterError` with that code.
  - A stream ending without `done` rejects with `/done/`.
  - `done` after zero chunks rejects with `/no audio/`.
  - A chunk at 24000 Hz after one at 48000 Hz rejects with `/sample rate/`.
  - A 400 response rejects with `status` 400 and the first 500 bytes of
    the body in the message.
  - Kokoro ja gives no spans. Kokoro en gives `word` spans from
    `start_time` / `end_time`, if the recording had them.
  - A Kokoro `audio` that is not a WAV rejects at `decode`.
  - The generic fixture gives one WAV and no spans. Its body has
    `response_format: 'wav'` and no `stream_format`.
- [ ] **Step 4: Run** the test file. Expect FAIL.
- [ ] **Step 5: Implement the adapters.** Irodori concatenates the chunks
  with `concatWavs` and builds `chunk` spans from each event's `text`.
  Wrap `parseWav` failures as `decode`.
- [ ] **Step 6: Run** the test file. Expect PASS.
- [ ] **Step 7: Run the full unit suite**, then commit:
  `git add -A && git commit -m "Add the Irodori, Kokoro, and generic adapters"`.

### Task 6: Reference audio uploads

**Files:**
- Create: `js/src/voices.ts`, `js/test/voices.test.mts`

**Interfaces:**
- Consumes: `http.ts`, `ResolvedJob.clip`.
- Produces:
  - `voiceIdFor(sha256: string): string`, which returns
    `'celesta-' + sha256.slice(0, 16)`
  - `ensureVoice(baseUrl: string, clip: { path: string; sha256: string; fileName: string }, http: HttpOptions, memo: Map<string, Promise<string>>): Promise<string>`.
    It resolves the voice id, memoized by `baseUrl + '\u0000' + id`.

- [ ] **Step 1: Write failing tests.**
  - On a 200 from `GET /v1/audio/voices/celesta-…`, there is no upload.
  - On a 404, there is one `POST /v1/audio/voices` with `voice_id` and a
    file named `clip.wav`.
  - A 409 from the POST resolves.
  - A 400 from the POST rejects with its body.
  - Two calls with one memo send one GET.
  - The id matches `/^[A-Za-z0-9_-]+$/`.
- [ ] **Step 2: Run** the test file. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test file. Expect PASS.
- [ ] **Step 5: Run the full unit suite**, then commit:
  `git add -A && git commit -m "Upload reference clips to Irodori-TTS-Server once per content"`.

### Task 7: Cache entries and per-key locks

**Files:**
- Create: `js/src/cache.ts`, `js/test/cache.test.mts`, `js/test/helpers/lock-holder.mts`

**Interfaces:**
- Produces:
  - `interface EntryMeta { format: 1; key: string; input: JsonValue; server: string; engine: { baseUrl: string }; wav: { bytes: number; sha256: string }; duration: number; spans: SpeechSpan[]; seed?: number }`
  - `readEntry(dir: string, key: string): Promise<{ meta: EntryMeta; wavPath: string; jsonPath: string } | undefined>`.
    It returns undefined on a missing file, a format or key mismatch, a
    size or hash mismatch, or a WAV that `parseWav` rejects.
  - `writeEntry(dir: string, key: string, wav: Uint8Array, meta: Omit<EntryMeta, 'wav' | 'format' | 'key'>): Promise<{ wavPath: string; jsonPath: string; meta: EntryMeta }>`.
    It removes the JSON, writes the WAV with a temporary file and a
    rename, then writes the JSON the same way.
  - `withKeyLock<T>(dir: string, key: string, options: { staleMs: number; pollMs?: number; signal?: AbortSignal }, run: (heartbeat: () => void) => Promise<T>, onWait?: () => Promise<T | undefined>): Promise<T>`
    - It takes `<key>.lock` and runs `run`.
    - While another process holds the lock, it polls (`pollMs`, default
      500). On each poll it calls `onWait`, and a defined result is
      returned without taking the lock.
    - The lock is written as JSON `{ pid, startedAt }` to a temporary file
      and `link()`ed to the lock path.
    - A lock is stale when its pid is gone (`process.kill(pid, 0)` throws
      `ESRCH`; `EPERM` means alive), or when its mtime is older than
      `staleMs`.
    - A stale lock is taken over by renaming it to
      `<key>.lock.<pid>.<random>` and re-reading the renamed file. If it is
      no longer the stale content, the rename is undone and the wait goes
      on.
    - `heartbeat` touches the lock's mtime.

- [ ] **Step 1: Write failing tests.**
  - A written entry reads back. A truncated WAV, an edited JSON key, or
    `format: 2` reads as undefined.
  - A JSON without its WAV reads as undefined.
  - Locks:
    - In-process, two `withKeyLock` calls on one key run their `run`s one
      after the other, never overlapping.
    - `lock-holder.mts` is a script that takes the lock, writes `held` to
      stdout, and sleeps. It is spawned as a child. `withKeyLock` with an
      `onWait` that returns a value once a file exists returns that value
      without calling `run`.
    - After the child is killed (`SIGKILL`), `withKeyLock` takes the stale
      lock (dead pid) and runs.
    - A lock file with a live pid and an mtime older than `staleMs` is
      taken over.
    - A lock with this process's parent pid, which exists but may not be
      signalable, is treated as alive within `staleMs`.
- [ ] **Step 2: Run** the test file. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test file. Expect PASS.
- [ ] **Step 5: Run the full unit suite**, then commit:
  `git add -A && git commit -m "Cache entries with per-key locks across processes"`.

### Task 8: The orchestration (`narrate`)

**Files:**
- Create: `js/src/narrate.ts`, `js/test/narrate.test.mts`

**Interfaces:**
- Consumes: everything above.
- Produces: `narrate<L extends NarrationLineBase>(lines: readonly L[], options: PrepareNarrationOptions, entryDir: string): Promise<(NarrationAsset | undefined)[]>`.
  It returns one item per line, and `undefined` for a line with its own
  `audio`.

Behaviour, all from the spec's Cache and Takes sections:
- Validate every line before any request:
  - ids are unique and non-empty;
  - a line without `audio` has a `speaker` in `speakers`;
  - `resolveJob` succeeds.
- Lines with one key share a job. If their `pinnedSeed`s differ, fail at
  `config` naming both line ids, with a hint about `revision`.
- For each job, in order:
  - Read the entry. It is a hit when `!refresh`, and either the line has
    no `pinnedSeed` or `meta.seed === pinnedSeed`.
  - Otherwise, take the lock with `staleMs = timeout`. Its `onWait`
    re-reads the entry and accepts a hit by the same rule. Under
    `refresh`, it accepts only an entry whose JSON mtime is after this
    call began.
  - Inside the lock: read the entry again by the same rule, resolve the
    API key, upload the clip, and synthesize. The seed is the
    `pinnedSeed`, or a random integer in `[0, 2^53)` from
    `crypto.randomInt` pieces.
  - Then `encodeWav` and `writeEntry`. The lock's `heartbeat` is passed to
    the adapter as `onProgress`.
- At most `concurrency` jobs synthesize at once. The first failure rejects
  once the jobs in flight settle. A `signal` abort rejects with `'cancelled'`
  and writes no entry.
- `AdapterError`, `HttpError`, and `ApiKeyError` become `NarrationError` at
  their stage (`request` or `decode`).
  - The message names origin and path, the status, and the first 500
    bytes of the body.
  - `synthesis_queue_timeout` adds "the server is busy; raise
    `IRODORI_SYNTHESIS_WAIT_TIMEOUT` on the server".
  - `unreachable` adds "start it or fix the speaker's baseUrl".
- `cacheDir` is resolved against `entryDir`.

- [ ] **Step 1: Write failing tests** (replay server, temporary cache dir).
  - The first run synthesizes (`cached: false`). The second run makes no
    request (`cached: true`) and returns an identical WAV hash.
  - A cached line succeeds with `apiKey: { env: 'UNSET_VAR' }`.
  - An uncached one fails at `request` with `/UNSET_VAR/`.
  - Unpinned Irodori:
    - The request carries a seed; the entry and the asset record it.
    - Copying that seed into `irodori.seed` and running again makes no
      request.
    - Changing `irodori.seed` to another value makes one request.
  - Two lines with the same text and settings but seeds 1 and 2 fail at
    `config` with both ids in the message.
  - Two lines with the same key and no seed make one request.
  - `refresh: ['a']` re-synthesizes only line `a`.
  - With `concurrency: 1` and three lines, the server never sees two
    requests at once.
  - A 400 fails line `a` at `request`, with the status and body in the
    message; other completed lines stay cached.
  - An aborted signal rejects and leaves no `.json` for the aborted job.
  - Two `narrate` calls racing on one key make one request in total.
  - A line with `audio` gives `undefined` and makes no request.
  - A duplicate id fails at `config`.
  - A Bearer header is sent from `apiKey: { env }`. No entry file contains
    the key value.
- [ ] **Step 2: Run** the test file. Expect FAIL.
- [ ] **Step 3: Implement `narrate.ts`.**
- [ ] **Step 4: Run** the test file. Expect PASS.
- [ ] **Step 5: Run the full unit suite**, then commit:
  `git add -A && git commit -m "Narrate scripts with cached takes, seeds, and locks"`.

### Task 9: `prepareNarration()` with lip sync, through Celesta's CLI

**Files:**
- Create: `js/src/lipsync-text.ts`, `js/test/lipsync-text.test.mts`, `js/test-integration/narration.test.mts`
- Modify: `js/src/index.ts` (replace Task 1's `probe` with the public API)

**Interfaces:**
- Produces (`lipsync-text.ts`):
  - `chooseLipSyncText(line: NarrationLineBase): { text: string; hasKanji: boolean }`.
    It takes `lipSyncText ?? spokenText ?? text`; non-strings give `''`.
    It tests `/\p{Script=Han}/u`.
  - `timelineToKeyframes(timeline: readonly string[], hopHz: number): { seconds: number; mouth: string }[]`.
    It emits one keyframe at each change, starting at hop 0.
- Produces (`index.ts`, the public module):
  - Exports `prepareNarration`, `NarrationError`, and every type in
    `types.ts`.
  - `prepareNarration<L extends DialogueLine & NarrationLineBase>(lines: readonly L[], options: PrepareNarrationOptions): Promise<NarratedLine<L>[]>`
  - `type NarratedLine<L> = L & { audio: string; narration?: NarrationAsset }`
  - `entryDir` is `process.env.CELESTA_REACT_ENTRY_DIR ?? process.cwd()`.
  - When `lipSync !== false`, a line without its own `lipSync` gets
    `lipSyncFromKeyframes(timelineToKeyframes(lipSyncTimeline(buildEnvelope(decodeWav(bytes)), vowels), 100), duration)`.
    - `vowels` is `''` when `hasKanji`, and `''` when
      `vowelShapes(text).length === 0`.
    - One `console.warn` per call lists the ids of lines with only
      open/close mouths, and says why for each (kanji, or no vowels).

- [ ] **Step 1: Write failing unit tests** for `lipsync-text.ts`.
  - `lipSyncText` wins over `spokenText`, and `spokenText` over `text`.
  - `'今日'` has `hasKanji: true`.
  - `'きょう'` has `hasKanji: false`.
  - `timelineToKeyframes(['closed','a','a','i'], 100)` equals
    `[{0,'closed'},{0.01,'a'},{0.03,'i'}]`.
- [ ] **Step 2: Run, implement, run.** Expect FAIL, then PASS.
- [ ] **Step 3: Write the failing integration test**
  `narration.test.mts`, using Task 1's harness and a replay server that
  serves the Irodori and Kokoro fixtures. The entry's `prepare()` runs
  `prepareNarration` on three lines, then `planDialogue(lines, { fps: 30 })`
  from `@celesta.studio/character`:
  - an Irodori line with `spokenText` `'今日はいい天気ですね。'` and
    `lipSyncText` `'きょうはいいてんきですね'`;
  - a Kokoro `jf_alpha` line;
  - an Irodori line with kanji and no `lipSyncText`.
  The entry writes to `OUT_FILE` the plan's total frames, each line's
  `narration.cached`, and the mouth at 0.5 s of line 1. The test asserts:
  - no `error` in the first line;
  - total frames > 0;
  - line 1's mouth is one of `a i u e o`;
  - stderr has one warning naming line 3;
  - a second run reports `cached: true` for all three lines, and the
    replay server sees no request.
- [ ] **Step 4: Run** `pnpm run test:integration`. Expect FAIL.
- [ ] **Step 5: Implement `index.ts`.**
- [ ] **Step 6: Run** the integration tests, then the full unit suite.
  Expect PASS.
- [ ] **Step 7: Live check (not committed).** Against
  the author's Irodori-TTS-Server and `http://localhost:8880`, run the
  integration entry without the replay server, using
  `CELESTA_CHECKOUT=… LIVE=1`. The test file switches its URLs on `LIVE`
  and skips the request-count assertion. Record the result for the
  report.
- [ ] **Step 8: Commit.**
  `git add -A && git commit -m "Add prepareNarration() with waveform lip sync, checked through Celesta's CLI"`.

### Task 10: CI, release, and packaging

**Files:**
- Create: `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `.github/workflows/actions.lock`, `js/scripts/package.mts`, `licenses/npm/undici/LICENSE`, `licenses/npm/eventsource-parser/LICENSE`
- Modify: `plugin.json` (add the two license paths)

**Interfaces:**
- Produces: `node js/scripts/package.mts --celesta <checkout> [--out dist] [--version <v>]`.
  - It builds with `build.mts` and writes
    `<out>/registry/celesta-studio.openai-speech/any.zip` and
    `<out>/release/celesta-plugin-openai-speech-<version>-any.zip`.
  - The archives hold files and directories only, keep Unix modes, and
    have no symlinks, as Celesta's
    `scripts/package-media-plugins.py:311-318` writes them.

- [ ] **Step 1: Copy the license texts** from `js/node_modules/undici` and
  `js/node_modules/eventsource-parser` into `licenses/npm/…`, and list
  them in `plugin.json`'s `licenses`.
- [ ] **Step 2: Write `package.mts`,** and test it in
  `js/test/package.test.mts`. Point it at a fake build directory with one
  executable-bit file. Assert that the zip entries' names and modes
  match, and that there are no symlink entries.
- [ ] **Step 3: Run** the test. Expect FAIL, then implement, then PASS.
- [ ] **Step 4: Write `ci.yml`.**
  - A `unit` job runs `pnpm install --frozen-lockfile && pnpm test` in
    `js/`.
  - An `integration` job has the matrix `celesta: [v0.11.0, main]`. It
    checks out `celesta-studio/celesta` at that ref into `celesta/`, runs
    `pnpm install && pnpm run build:runtime` there, then
    `CELESTA_CHECKOUT=$GITHUB_WORKSPACE/celesta pnpm run test:integration`
    in `js/`.
- [ ] **Step 5: Write `release.yml`.** On a `v*` tag, it checks out
  Celesta at the floor tag, runs `package.mts --version ${tag#v}`, and
  publishes `registry/` with `celesta-studio/publish-plugin-action@v1.0.0`
  as inochi2d's `release.yml` does. It also attaches the release zip.
- [ ] **Step 6: Generate `actions.lock`** with `gh actions-lock`, which
  must be installed. If the command is missing, leave `actions.lock` out
  and note it in the report.
- [ ] **Step 7: Validate the workflows** with
  `pnpx --package=@action-validator/cli action-validator .github/workflows/ci.yml .github/workflows/release.yml`.
- [ ] **Step 8: Commit.**
  `git add -A && git commit -m "Add CI on Celesta v0.11.0 and main, and the release packaging"`.

### Task 11: README

**Files:**
- Create: `README.md`

- [ ] **Step 1: Write the README**, as the guide the spec's "Docs and the
  Agent Skill" section lists:
  - setup for Irodori-TTS-Server (local and remote, `IRODORI_API_KEY`)
    and for Kokoro-FastAPI;
  - the three speaker kinds, with one example each;
  - `apiKey` with `file` first, then `command` with
    `['op', 'read', 'op://…']`, then `env`, noting that the desktop app has
    no shell environment;
  - captions and emoji for delivery;
  - `voice: { file }`, the consent terms of the Irodori model card, and
    `revision` for server-side paths;
  - `lipSyncText` and `lipSync: false`;
  - takes: redoing with `refresh` (and removing it afterwards) or with
    `revision`, and pinning by copying `narration.seed` into
    `irodori.seed`;
  - the cache;
  - the server versions from `test/fixtures/fixtures.json`;
  - building with a Celesta checkout, as inochi2d's README describes it;
  - Kokoro's Japanese: no word timestamps, and non-native pronunciation.
  Each speaker example uses only fields from `types.ts`, under the same
  names.
- [ ] **Step 2: Commit.**
  `git add -A && git commit -m "Write the README"`.

### Task 12: Celesta docs and Agent Skill (in the Celesta repository)

Work in a Celesta checkout, on a new branch `claude/openai-speech-plugin-docs` from `origin/main`. Do
not open a pull request: it links a repository that is not pushed yet.

**Files:**
- Modify:
  - `packages/website/content/en/docs/05-(more)/05-plugins.md` and its
    `ja` counterpart: an entry for `celesta-studio.openai-speech`, linking
    `https://github.com/celesta-studio/celesta-plugin-openai-speech`.
  - `packages/website/content/{en,ja}/docs/02-(guides)/07-dialogue.md`:
    one paragraph next to the COEIROINK mention, saying that
    OpenAI-compatible servers such as Irodori-TTS and Kokoro are narrated
    through that plugin, with waveform lip sync and no mora timing.
  - `skills/celesta/references/dialogue.md`: a short section with one
    Irodori speaker example and a pointer to the plugin's README.

- [ ] **Step 1: Write the changes** in both languages.
- [ ] **Step 2: Run** `pnpm --filter @celesta.studio/website test` in the
  Celesta worktree. Expect PASS.
- [ ] **Step 3: Commit** on the new branch:
  `git add -A && git commit -m "Link the OpenAI-compatible speech plugin from the docs and the Agent Skill"`.
