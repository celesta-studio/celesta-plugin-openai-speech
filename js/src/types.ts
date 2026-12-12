// The plugin's public types. Extension fields keep the servers' own names
// (snake_case), so the servers' documentation applies to them as written;
// the plugin's own fields are camelCase.

import type { JsonValue } from './json.ts';

export type { JsonValue };

/** Where the API key comes from; never the key itself. */
export type ApiKeySource =
  /** A file outside the project, e.g. '~/.config/celesta/irodori-key'. Works in the desktop app. */
  | { file: string }
  /** A command whose stdout is the key, e.g. ['op', 'read', 'op://Private/Irodori/credential']. */
  | { command: readonly string[] }
  /** An environment variable. The desktop app, started from the Dock or Finder, does not see a shell's. */
  | { env: string };

export interface CommonVoice {
  /**
   * The server, e.g. 'http://127.0.0.1:8088' or 'https://example.com/irodori'.
   * Trailing slashes are trimmed and '/v1/...' appended as text, so a reverse
   * proxy's sub-path is kept. Not part of the cache key.
   */
  baseUrl: string;
  /** Sent as `Authorization: Bearer`. Read only when a line needs the server. */
  apiKey?: ApiKeySource;
  /** OpenAI's `speed`, 0.25–4. */
  speed?: number;
  /** Fields the plugin does not know, deep-merged into the request body. */
  extraBody?: Record<string, JsonValue>;
  /** Any string; changing it synthesizes this voice's lines again. */
  revision?: string;
}

/** Irodori-TTS-Server's `irodori` request options for Irodori-TTS v5 (checked at 274f55f). */
export interface IrodoriOptions {
  /** Who speaks. A speaker source of its own: not combined with a reference voice. */
  voice_caption?: string;
  /** How it is spoken. Works with any speaker source. */
  style_caption?: string;
  ref_wav?: string;
  ref_wavs?: string[];
  ref_latent?: string;
  ref_latents?: string[];
  ref_embed?: string;
  no_ref?: boolean;
  /** With `continuation_wav` or `continuation_latent`: the transcript of the speech to continue. */
  original_text?: string;
  continuation_wav?: string;
  continuation_latent?: string;
  seconds?: number;
  duration_scale?: number;
  min_seconds?: number;
  max_seconds?: number;
  max_ref_seconds?: number;
  ref_normalize_db?: number;
  ref_ensure_max?: boolean;
  num_steps?: number;
  t_schedule_mode?: 'linear' | 'sway';
  sway_coeff?: number;
  num_candidates?: number;
  decode_mode?: 'sequential' | 'batch';
  cfg_scale_text?: number;
  cfg_scale_speaker?: number;
  cfg_scale_voice?: number;
  cfg_scale_style?: number;
  /** Strength of the tags written in the text, such as `[soft giggle]` or `<whisper>…</whisper>`. */
  cfg_scale_tag?: number;
  cfg_guidance_mode?: 'independent' | 'alternating';
  cfg_min_t?: number;
  cfg_max_t?: number;
  cfg_min_t_voice?: number;
  cfg_min_t_style?: number;
  cfg_min_t_tag?: number;
  truncation_factor?: number;
  rescale_k?: number;
  rescale_sigma?: number;
  context_kv_cache?: boolean;
  speaker_kv_scale?: number;
  speaker_kv_min_t?: number;
  speaker_kv_max_layers?: number;
  speaker_uncond_mode?: 'mask' | 'noise';
  /** Pins the take. When unset, the plugin picks one and records it in `narration.seed`. */
  seed?: number;
  trim_tail?: boolean;
  tail_window_size?: number;
  tail_std_threshold?: number;
  tail_mean_threshold?: number;
  max_text_len?: number;
  max_voice_len?: number;
  max_style_len?: number;
  lora_adapter?: string;
  chunking_enabled?: boolean;
  chunk_min_chars?: number;
  first_sentence_chunk_min_chars?: number;
}

export interface IrodoriVoice extends CommonVoice {
  server: 'irodori';
  /** A registered voice id, 'none' for a voice made from `irodori.voice_caption`, or a clip in the project the plugin uploads. */
  voice?: string | { id: string } | { file: string };
  /** Defaults to 'irodori-tts'. */
  model?: string;
  irodori?: IrodoriOptions;
}

/** Kokoro-FastAPI's `NormalizationOptions` (checked at b59f648). */
export interface KokoroNormalizationOptions {
  normalize?: boolean;
  unit_normalization?: boolean;
  url_normalization?: boolean;
  email_normalization?: boolean;
  optional_pluralization_normalization?: boolean;
  phone_normalization?: boolean;
  caps_normalization?: boolean;
  replace_remaining_symbols?: boolean;
  remove_emoji?: boolean;
}

export interface KokoroVoice extends CommonVoice {
  server: 'kokoro';
  /** 'jf_alpha', or a blend such as 'jf_alpha+jf_nezumi'. */
  voice: string;
  /** Defaults to 'kokoro'. */
  model?: string;
  /** Defaults to the voice's first letter ('jf_alpha' → 'j') unless the server sets DEFAULT_VOICE_CODE. */
  lang_code?: string;
  volume_multiplier?: number;
  normalization_options?: KokoroNormalizationOptions;
  voice_aliases?: Record<string, JsonValue>;
  allow_voice_tags?: boolean;
  ssml?: boolean;
}

export interface GenericVoice extends CommonVoice {
  server: 'generic';
  model: string;
  voice: string | { id: string };
  instructions?: string;
}

export type SpeechVoice = IrodoriVoice | KokoroVoice | GenericVoice;

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/** A line's changes to its speaker's voice, merged field by field. */
export type VoiceOverride =
  | DeepPartial<Omit<IrodoriVoice, 'server'>>
  | DeepPartial<Omit<KokoroVoice, 'server'>>
  | DeepPartial<Omit<GenericVoice, 'server'>>;

/** What `prepareNarration()` reads of a line; every other field is passed through. */
export interface NarrationLineBase {
  /** Names the line in errors. Must be unique. */
  id: string;
  /** Key into `speakers`. Optional when the line has its own `audio`. */
  speaker?: string;
  /** The subtitle; read aloud when there is no `spokenText`. */
  text?: unknown;
  /** What the server reads, e.g. with kanji and emoji; never shown. */
  spokenText?: string;
  /** A line with its own audio is passed through without synthesis. */
  audio?: string;
  /** Kana for the mouth's vowels. Only needed for lip sync. */
  lipSyncText?: string;
  voice?: VoiceOverride;
}

export interface PrepareNarrationOptions {
  /** Voices by the lines' `speaker`. */
  speakers: Readonly<Record<string, SpeechVoice>>;
  /** Where entries are kept, resolved from the entry file. Defaults to './.celesta/voices'. */
  cacheDir?: string;
  /** Lines synthesized at once. Defaults to 1. */
  concurrency?: number;
  /** Milliseconds the server may stay silent. Defaults to 600000. */
  timeout?: number;
  /** Cancels synthesis; the call rejects and keeps no partial entry. */
  signal?: AbortSignal;
  /** Part of every line's key, like a voice's `revision`. */
  revision?: string;
  /** Synthesizes again even when an entry exists: `true` for every line, or the ids of the lines to redo. */
  refresh?: boolean | readonly string[];
  /** Builds the mouth tracks. Defaults to true; false skips them and their warnings. */
  lipSync?: boolean;
}

export type SpeechServer = SpeechVoice['server'];

/** A stretch of the WAV the server told about: an Irodori chunk or a Kokoro word. */
export interface SpeechSpan {
  kind: 'chunk' | 'word';
  text: string;
  /** Seconds from the WAV's first sample. */
  start: number;
  end: number;
}

/** What `prepareNarration()` made for a line, beside its `audio` and `lipSync`. */
export interface NarrationAsset {
  /** Absolute path of the WAV; the same as the line's `audio`. */
  audio: string;
  /** Absolute path of the entry's JSON. */
  metadata: string;
  /** Seconds. */
  duration: number;
  /** The text the server read. */
  spokenText: string;
  /** The cache key (the entry's file name). */
  key: string;
  /** True when the entry was already on disk. */
  cached: boolean;
  server: SpeechServer;
  /** Irodori: the take's seed. Copy it into `irodori.seed` to pin the take. */
  seed?: number;
  spans: SpeechSpan[];
}
