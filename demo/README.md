# Demo assets

For [`demo.tsx`](../demo.tsx).

| Path | What | License |
| --- | --- | --- |
| `portraits/*.png` | しずく and こむぎ, with shared lip-sync mouths, from Celesta's `examples/assets/dialogue-demo` (drawn with Celesta) | MIT OR Apache-2.0, as Celesta |
| `voices/shizuku-reference.wav` | しずく's reference voice: a voice Irodori-TTS (`Aratako/Irodori-TTS-v4-Small`) designed from a caption alone (`voice: 'none'`, seed 7), not a recording of a person | MIT OR Apache-2.0, as this repository |

The reference clip was made with:

```json
{
  "model": "irodori-tts",
  "input": "はじめまして、しずくです。今日はとってもいいお天気ですね。どうぞよろしくお願いします。",
  "voice": "none",
  "irodori": { "caption": "明るく元気な若い女性の声。はきはきと、親しみやすく話す。", "seed": 7 }
}
```
