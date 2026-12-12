// What each server's typed fields are, by the servers' own names.

export type FieldType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'string[]'
  | 'object'
  | { readonly oneOf: readonly string[] };

/**
 * Irodori-TTS-Server's `IrodoriOptions` for Irodori-TTS v5
 * (src/irodori_openai_tts/app.py at 274f55f). The server serves v5
 * checkpoints only.
 */
export const IRODORI_FIELDS: Readonly<Record<string, FieldType>> = {
  voice_caption: 'string',
  style_caption: 'string',
  ref_wav: 'string',
  ref_wavs: 'string[]',
  ref_latent: 'string',
  ref_latents: 'string[]',
  ref_embed: 'string',
  no_ref: 'boolean',
  original_text: 'string',
  continuation_wav: 'string',
  continuation_latent: 'string',
  seconds: 'number',
  duration_scale: 'number',
  min_seconds: 'number',
  max_seconds: 'number',
  max_ref_seconds: 'number',
  ref_normalize_db: 'number',
  ref_ensure_max: 'boolean',
  num_steps: 'integer',
  t_schedule_mode: { oneOf: ['linear', 'sway'] },
  sway_coeff: 'number',
  num_candidates: 'integer',
  decode_mode: { oneOf: ['sequential', 'batch'] },
  cfg_scale_text: 'number',
  cfg_scale_speaker: 'number',
  cfg_scale_voice: 'number',
  cfg_scale_style: 'number',
  cfg_scale_tag: 'number',
  cfg_guidance_mode: { oneOf: ['independent', 'alternating'] },
  cfg_min_t: 'number',
  cfg_max_t: 'number',
  cfg_min_t_voice: 'number',
  cfg_min_t_style: 'number',
  cfg_min_t_tag: 'number',
  truncation_factor: 'number',
  rescale_k: 'number',
  rescale_sigma: 'number',
  context_kv_cache: 'boolean',
  speaker_kv_scale: 'number',
  speaker_kv_min_t: 'number',
  speaker_kv_max_layers: 'integer',
  speaker_uncond_mode: { oneOf: ['mask', 'noise'] },
  seed: 'integer',
  trim_tail: 'boolean',
  tail_window_size: 'integer',
  tail_std_threshold: 'number',
  tail_mean_threshold: 'number',
  max_text_len: 'integer',
  max_voice_len: 'integer',
  max_style_len: 'integer',
  lora_adapter: 'string',
  chunking_enabled: 'boolean',
  chunk_min_chars: 'integer',
  first_sentence_chunk_min_chars: 'integer',
};

/**
 * Irodori-TTS v4's options that v5 no longer has, and what replaces them, as
 * the server names them (`REMOVED_OPTIONS`). A server of v4 still takes them
 * through `extraBody`.
 */
export const IRODORI_V4_FIELDS: Readonly<Record<string, string>> = {
  caption: '`voice_caption` (who speaks) and `style_caption` (how it is spoken)',
  cfg_scale_caption: '`cfg_scale_voice` and `cfg_scale_style`',
  max_caption_len: '`max_voice_len` and `max_style_len`',
  cfg_scale: 'the per-condition `cfg_scale_*` options',
};

/** Kokoro-FastAPI's `NormalizationOptions` (api/src/structures/schemas.py at b59f648). */
export const KOKORO_NORMALIZATION_FIELDS: Readonly<Record<string, FieldType>> = {
  normalize: 'boolean',
  unit_normalization: 'boolean',
  url_normalization: 'boolean',
  email_normalization: 'boolean',
  optional_pluralization_normalization: 'boolean',
  phone_normalization: 'boolean',
  caps_normalization: 'boolean',
  replace_remaining_symbols: 'boolean',
  remove_emoji: 'boolean',
};

/** The voice fields every server has: the plugin's own, never sent as they are. */
export const COMMON_FIELDS = ['server', 'baseUrl', 'apiKey', 'speed', 'extraBody', 'revision'] as const;

/** Each server's typed fields that go into the request body, besides `speed`. */
export const SERVER_FIELDS: Readonly<Record<'irodori' | 'kokoro' | 'generic', Readonly<Record<string, FieldType>>>> = {
  irodori: { voice: 'string', model: 'string', irodori: 'object' },
  kokoro: {
    voice: 'string',
    model: 'string',
    lang_code: 'string',
    volume_multiplier: 'number',
    normalization_options: 'object',
    voice_aliases: 'object',
    allow_voice_tags: 'boolean',
    ssml: 'boolean',
  },
  generic: { voice: 'string', model: 'string', instructions: 'string' },
};

/** Request fields the plugin sets itself, per server. */
export const OWNED_FIELDS: Readonly<Record<'irodori' | 'kokoro' | 'generic', readonly string[]>> = {
  irodori: ['input', 'response_format', 'stream_format'],
  kokoro: ['input', 'response_format', 'stream_format', 'stream', 'return_timestamps', 'return_download_link'],
  generic: ['input', 'response_format', 'stream_format'],
};

/** Where each server's request goes. */
export const SERVER_PATHS = {
  irodori: '/v1/audio/speech',
  kokoro: '/dev/captioned_speech',
  generic: '/v1/audio/speech',
} as const;

export const DEFAULT_MODELS: Readonly<Partial<Record<'irodori' | 'kokoro' | 'generic', string>>> = {
  irodori: 'irodori-tts',
  kokoro: 'kokoro',
};

/** Why `value` does not fit `type`, or undefined when it does. */
export function typeProblem(value: unknown, type: FieldType): string | undefined {
  if (typeof type === 'object') {
    return type.oneOf.includes(value as string) ? undefined : `must be one of ${type.oneOf.map((v) => `'${v}'`).join(', ')}`;
  }
  switch (type) {
    case 'string':
      return typeof value === 'string' ? undefined : 'must be a string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? undefined : 'must be a finite number';
    case 'integer':
      return Number.isInteger(value) ? undefined : 'must be an integer';
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'must be a boolean';
    case 'string[]':
      return Array.isArray(value) && value.every((item) => typeof item === 'string') ? undefined : 'must be an array of strings';
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? undefined : 'must be an object';
  }
}
