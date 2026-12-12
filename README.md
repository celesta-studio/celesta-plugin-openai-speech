# celesta-plugin-openai-speech

A [Celesta](https://github.com/celesta-studio/celesta) plugin that narrates a
script through a speech server with OpenAI's `POST /v1/audio/speech` API:

- [Irodori-TTS-Server](https://github.com/Aratako/Irodori-TTS-Server) with
  Irodori-TTS v5, with its voice and style captions, tags, and voice cloning;
- [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI);
- any other server of that API.

The server can run on your own machine or on a remote GPU. Every line is
cached on disk, so the server is needed only for lines that changed.

```tsx
import { planDialogue } from '@celesta.studio/character';
import { prepareNarration } from '@celesta-plugin/celesta-studio.openai-speech';

export async function prepare(): Promise<void> {
  const lines = await prepareNarration(
    [
      { id: 'intro', speaker: 'narrator', text: '今日はいい天気ですね。', lipSyncText: 'きょうはいいてんきですね' },
      { id: 'reply', speaker: 'narrator', text: 'えっ、本当に？', spokenText: '[surprised gasp]えっ、本当に？', voice: { irodori: { style_caption: '驚いた様子で話す。' } } },
    ],
    {
      speakers: {
        narrator: {
          server: 'irodori',
          baseUrl: 'http://127.0.0.1:8088',
          voice: 'none',
          irodori: { voice_caption: '落ち着いた、近い距離感の女性話者', style_caption: '穏やかに話す。' },
        },
      },
    },
  );
  plan = await planDialogue(lines, { fps: 30 });
}
```

`prepareNarration()` returns the lines with `audio`, `lipSync`, and
`narration` set, ready for `planDialogue()`. The plugin's id is
`celesta-studio.openai-speech`, the name it has on
[registry.celesta.studio](https://registry.celesta.studio).

How it was designed, and why, is in
[docs/designs/2026-12-06-openai-compatible-speech.md](docs/designs/2026-12-06-openai-compatible-speech.md).

## Servers

### Irodori-TTS-Server

Start [Irodori-TTS-Server](https://github.com/Aratako/Irodori-TTS-Server) as
its README says. The plugin follows the server for Irodori-TTS v5, which
serves v5 checkpoints only. A server for v4 or earlier takes options v5
renamed (`caption` and the like); the plugin refuses those with the v5
names, and `extraBody: { irodori: { caption: '…' } }` still sends one to
such a server. On a machine without CUDA it is slow: about three times
real time with the Small model on a Mac. A CUDA GPU makes it fast, about a
quarter of real time once the model is loaded. Run it on such a machine and
point `baseUrl` at it. To require a key there, set `IRODORI_API_KEY` on the
server and give the speaker an `apiKey` (see [API keys](#api-keys)).

The server handles one synthesis at a time by default. A line waits in its
queue for up to `IRODORI_SYNTHESIS_WAIT_TIMEOUT` (300 s); the plugin's own
`timeout` (600 s by default) is how long the server may stay silent, so a
long line keeps streaming as long as the server sends something.

### Kokoro-FastAPI

Start [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) (it runs
well on a CPU). The plugin uses its `/dev/captioned_speech`, which gives a
time for each word. That works in English. Japanese voices (`jf_alpha`,
`jf_gongitsune`, `jf_nezumi`, `jf_tebukuro`, `jm_kumo`) return no word
times, and their pronunciation is not a native speaker's. `lang_code`
defaults to the voice's first letter (`jf_alpha` → `j`) unless the server
sets `DEFAULT_VOICE_CODE`.

### Other servers

`server: 'generic'` sends OpenAI's standard fields (`model`, `voice`,
`speed`, `instructions`) and asks for a WAV. Anything else the server takes
goes in `extraBody`.

Checked against Irodori-TTS-Server `274f55f` with
`Aratako/Irodori-TTS-v5-Small` and Kokoro-FastAPI `b59f648`, on 2026-12-12.

## Speakers

Each speaker names its `server`. The servers' own options keep their own
names (snake_case), so their documentation applies as written. Unknown
fields fail before any request, with the known ones listed.

```ts
const speakers = {
  // Irodori: a registered voice, 'none' for a voice from irodori.voice_caption, or a clip in the project.
  narrator: {
    server: 'irodori',
    baseUrl: 'https://gpu.example/irodori',
    apiKey: { file: '~/.config/celesta/irodori-key' },
    voice: { file: './voices/narrator.wav' },
    irodori: { style_caption: '落ち着いた話し方。', num_steps: 40, cfg_scale_speaker: 5 },
  },
  // Kokoro.
  guide: { server: 'kokoro', baseUrl: 'http://127.0.0.1:8880', voice: 'af_heart', speed: 1.1 },
  // Any other server.
  other: {
    server: 'generic',
    baseUrl: 'http://127.0.0.1:8000',
    model: 'some-tts',
    voice: 'alloy',
    instructions: 'Speak calmly.',
    extraBody: { language: 'ja' },
  },
};
```

Every speaker takes:

- `baseUrl`: the server, without `/v1`. A sub-path behind a reverse proxy
  is kept. It may not carry credentials, a query, or a fragment.
- `apiKey`: where the key comes from (see [API keys](#api-keys)).
- `speed`: OpenAI's `speed`, 0.25–4.
- `extraBody`: fields the plugin does not know, merged into the request.
  It may not set what a typed field covers; the error names the field to
  use instead.
- `revision`: any string. Changing it synthesizes the speaker's lines again.

A line's `voice` changes its speaker's voice for that line, field by field,
for example `voice: { irodori: { style_caption: '怒った様子で話す。' } }`.

## Delivery with Irodori

Irodori-TTS v5 takes its voice and delivery from:

- the speaker: a reference voice, or `irodori.voice_caption`, a free
  description of who speaks (`'落ち着いた低めの女性の声。'`) used with
  `voice: 'none'`. The two are not combined;
- `irodori.style_caption`, how it is spoken (`'ささやくように、いたずらっぽく話す。'`),
  with any speaker;
- tags in the text the server reads: free-form ones such as
  `[soft breathy giggle]`, and scoped ones such as `<whisper>…</whisper>`,
  `<emphasis>`, `<soft>`, `<fast>`, `<slow>`, `<stress>`, and `<forceful>`.
  `irodori.cfg_scale_tag` sets how strongly they apply.

It cannot be told a reading or an accent: the text goes to its tokenizer as
written. Put what the server should read, tags included, in `spokenText`;
the subtitle shows `text`. Tags are left out of the text the mouth's vowels
come from.

### Reference voices

`voice: { file: './voices/narrator.wav' }` names a clip in the project,
resolved from the entry file. The plugin uploads it to the server under an
id made from its content (`celesta-<hash>`), once per server, and uses it.
A local and a remote server need nothing different, and replacing the clip
synthesizes its lines again. Several clips grouped in the server's
`voices.json`, latents, and Speaker Inversion files stay on the server and
are named by their id (`voice: 'my-voice'`). Paths in `irodori.ref_wav` and
the like are paths on the server's machine; after replacing such a file,
bump the speaker's `revision`.

When the server already has a voice under the clip's id, the plugin checks
that it has the clip's size, the only thing the server reports about it,
and fails otherwise. On a server others can upload to, keep your clips out
of reach: the id is in the cache's entries.

The Irodori-TTS model card forbids cloning a person's voice without their
consent. Read it before you use reference audio.

## Takes

A model like Irodori-TTS does not say a line the same way twice. The plugin
sends a seed with every Irodori request and records it, so a take can be
kept:

- A cached line is the take it was cached with. The server is not asked
  again.
- To hear a line again, run once with `refresh: ['line-id']`, then remove
  it: a `refresh` left in the script synthesizes on every run. Changing the
  line's `revision` (`voice: { revision: '2' }`) gives a new take and keeps
  the old one on disk; changing it back brings the old one back.
- To pin a take, copy its `narration.seed` into the line's
  `voice: { irodori: { seed } }`. Nothing is synthesized, and if the cache is
  lost the same seed gives the same take on the same server and model.

Two lines that say the same thing with different seeds fail: they would
share one entry. Give one of them a `revision`.

## Lip sync

None of these servers say where the moras or phonemes are, so the mouth
follows the voice's loudness, and its shapes come from the line's vowels.
Kanji have no vowels to read, so a line whose text has kanji only opens and
closes its mouth, with a warning; give it `lipSyncText` in kana. It is
needed only for characters whose mouths follow the line, and editing it
needs no synthesis. `prepareNarration({ lipSync: false })` skips the mouths.

## API keys

A key is read only when a line needs the server, so a project whose lines
are all cached opens and exports without it. It is never written to the
cache or shown in an error.

- `apiKey: { file: '~/.config/celesta/irodori-key' }` reads a file outside
  the project. This is the way that works everywhere.
- `apiKey: { command: ['/opt/homebrew/bin/op', 'read', 'op://Private/Irodori/credential'] }`
  runs a password manager's CLI (1Password's `op`, Keeper Commander, …)
  without a shell and takes its output. Give the command's full path
  (`which op` shows it): the desktop app, started from the Dock or Finder,
  has only `/usr/bin:/bin:/usr/sbin:/sbin` on its `PATH`. It runs once per
  process; a prompt such as Touch ID has two minutes. If it fails or is
  cancelled, the lines still waiting are stopped instead of asking again.
- `apiKey: { env: 'IRODORI_API_KEY' }` reads an environment variable. The
  desktop app, started from the Dock or Finder, does not see a shell's
  variables; use it from a terminal or CI.

## Cache

Entries are in `./.celesta/voices` beside the entry file (`cacheDir`
changes it): `<key>.wav` and `<key>.json`. The key covers the text, the
server kind, every setting that reaches the request except the Irodori
seed, a reference clip's content, and the revisions. It does not cover
`baseUrl` or the key, so moving to another server keeps the cache. Nor does
it cover the model the server runs: after the server moves to another
model (Irodori-TTS v4 to v5, for one), lines whose request is unchanged
still come from the cache, so change the speaker's `revision` to hear the
new model. Keep the directory between runs. Runtimes that prepare the same entry at once (the
editor's preview and export, for example) synthesize each line once: the
one synthesizing a line holds `<key>.lock` and keeps it fresh, and the
others wait for its entry. A lock left by a process that died is taken over.

When a failure would meet every remaining line too (the key cannot be read
or is refused, the server cannot be reached or stops answering), the lines
still waiting are stopped and the call fails at once.

## Building

`scripts/package.mts` builds the plugin: it bundles the module with esbuild,
leaving `react` and `@celesta.studio/*` to the Celesta that loads it, and
collects the license texts of the npm packages it bundles under
`licenses/npm/`. The module's declarations are checked against a Celesta
checkout's project types, as the `@celesta.studio/*` packages are not on npm
yet. After `pnpm install && pnpm run build:runtime` in the checkout:

```bash
pnpm install
```

```bash
node scripts/package.mts --celesta /path/to/celesta
```

It writes `dist/plugin/celesta-studio.openai-speech/`, which Celesta loads
from `--plugin-dir dist/plugin` or `CELESTA_PLUGIN_PATH`, and the registry
archive and the download under `dist/registry/` and `dist/release/`.
`plugin.json`'s `celesta` is the range of Celesta versions the plugin is
meant for, written into the manifest as it is; the build fails unless it
includes the checkout's version.

## Tests

```bash
pnpm install && pnpm test && pnpm --dir js test
```

`pnpm test` tests the build scripts; `pnpm --dir js test`, the module.

The unit tests need neither the servers nor Celesta: they replay answers
recorded from real servers (`js/test/fixtures`, recorded by
`js/scripts/record-fixtures.mts`). The integration tests build the plugin
with a Celesta checkout and run it in that checkout's CLI:

```bash
cd js && CELESTA_CHECKOUT=/path/to/celesta pnpm run test:integration
```

With `LIVE=1 IRODORI_URL=… KOKORO_URL=…` they use real servers instead.

## License

MIT OR Apache-2.0. The bundled [undici](https://github.com/nodejs/undici)
and [eventsource-parser](https://github.com/rexxars/eventsource-parser) are
MIT.
