// The plugin's demo: two portraits talking. しずく speaks through
// Irodori-TTS-Server with Irodori-TTS v5 (a voice cloned from a reference
// clip Irodori itself designed from a caption, with a style caption and tags
// per line for the delivery); こむぎ speaks through Kokoro-FastAPI. planDialogue(),
// <DialogueSeries>, and the portraits' lip sync are Celesta's own.
//
// Build the plugin (see the README) and Celesta's media plugins, start the
// servers, then export:
//
//   node scripts/package.mts --celesta /path/to/celesta
//   node /path/to/celesta/scripts/plugins/build.mts /path/to/celesta/plugins/ffmpeg /path/to/celesta/plugins/avfoundation
//   IRODORI_URL=http://127.0.0.1:8088 KOKORO_URL=http://127.0.0.1:8880 \
//     celesta-exporter --react demo.tsx demo.mp4 --plugin-dir dist/plugin --plugin-dir /path/to/celesta/plugins/dist
//
// The lines are cached in .celesta/voices, so a second export asks no server.
import * as React from 'react';

import { Assets, Composition, Font, Rect, Text } from '@celesta.studio/react';
import { Character, CharacterView, DialogueSeries, planDialogue } from '@celesta.studio/character';
import type { AssetReference } from '@celesta.studio/react';
import type { CharacterViewReference, DialoguePlan } from '@celesta.studio/character';
import { prepareNarration } from '@celesta-plugin/celesta-studio.openai-speech';
import type { SpeechNarrationLine } from '@celesta-plugin/celesta-studio.openai-speech';

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 30;
const PORTRAITS = './demo/portraits';

const CHEERFUL = '明るく元気に、はきはきと親しみやすく話す。';

const script: SpeechNarrationLine[] = [
  {
    id: 'hello',
    speaker: 'shizuku',
    expression: 'smile',
    text: 'こんにちは！ 今日は Irodori-TTS の声で話しています。',
    spokenText: 'こんにちは！今日はイロドリTTSの声で話しています。',
    lipSyncText: 'こんにちは きょうは いろどりてぃーてぃーえすの こえで はなしています',
  },
  {
    id: 'kokoro',
    speaker: 'komugi',
    text: 'ぼくの声は Kokoro だよ。サーバーは手元のパソコンで動いてる。',
    spokenText: 'ぼくの声はココロだよ。サーバーは手元のパソコンで動いてる。',
    lipSyncText: 'ぼくのこえは こころだよ さーばーは てもとの ぱそこんで うごいてる',
  },
  {
    id: 'surprised',
    speaker: 'shizuku',
    text: 'えっ、本当に？ わたしのほうは、遠くの GPU で作ってるんだよ。',
    spokenText: '[surprised gasp]えっ、本当に？ わたしのほうは、遠くのジーピーユーで作ってるんだよ。',
    lipSyncText: 'えっ ほんとうに わたしのほうは とおくの じーぴーゆーで つくってるんだよ',
    voice: { irodori: { style_caption: '驚いた様子で、目を丸くして話す。' } },
  },
  {
    id: 'whisper',
    speaker: 'shizuku',
    text: '……ここだけの話、一度作った声はキャッシュに残るんだ。',
    spokenText: '<whisper>……ここだけの話、一度作った声はキャッシュに残るんだ。</whisper>',
    lipSyncText: 'ここだけのはなし いちどつくったこえは きゃっしゅに のこるんだ',
    voice: { irodori: { style_caption: 'いたずらっぽく、内緒話をするように話す。' } },
  },
  {
    id: 'second',
    speaker: 'komugi',
    expression: 'smile',
    text: 'じゃあ、二回目は待たなくていいんだね！',
    lipSyncText: 'じゃあ にかいめは またなくていいんだね',
  },
  {
    id: 'mouth',
    speaker: 'shizuku',
    expression: 'smile',
    text: 'そういうこと。口の形も、声に合わせて動くよ。',
    spokenText: '[soft giggle]そういうこと。口の形も、声に合わせて動くよ。',
    lipSyncText: 'そういうこと くちのかたちも こえにあわせて うごくよ',
    voice: { irodori: { style_caption: '楽しそうに笑いながら話す。' } },
  },
];

const shizuku = React.createRef<AssetReference>();
const komugi = React.createRef<AssetReference>();
const views = {
  shizuku: React.createRef<CharacterViewReference>(),
  komugi: React.createRef<CharacterViewReference>(),
};

let plan: DialoguePlan;

export async function prepare(): Promise<void> {
  const lines = await prepareNarration(script, {
    speakers: {
      shizuku: {
        server: 'irodori',
        baseUrl: process.env.IRODORI_URL ?? 'http://127.0.0.1:8088',
        voice: { file: './demo/voices/shizuku-reference.wav' },
        irodori: { style_caption: CHEERFUL },
      },
      komugi: {
        server: 'kokoro',
        baseUrl: process.env.KOKORO_URL ?? 'http://127.0.0.1:8880',
        voice: 'jm_kumo',
      },
    },
  });
  plan = await planDialogue(lines, { fps: FPS, gap: 0.35 });
}

const mouths = Object.fromEntries(
  (['a', 'i', 'u', 'e', 'o', 'closed'] as const).map((shape) => [shape, `${PORTRAITS}/mouth-${shape}.png`]),
);
const subtitle = {
  x: WIDTH / 2, y: 640, anchorX: 0.5, anchorY: 0.5, maxWidth: 1100,
  style: { fontFamily: 'Noto Sans JP', fontSize: 36, fontWeight: 700, align: 'center', lineBreak: 'phrase', fill: { type: 'solid', color: '#ffffff' } },
} as const;
const label = { fontFamily: 'Noto Sans JP', fontSize: 22, fontWeight: 400, align: 'center', fill: { type: 'solid', color: '#c9d3df' } } as const;

export default function Root() {
  return (
    <Composition width={WIDTH} height={HEIGHT} fps={FPS} durationInFrames={plan.durationInFrames} lang="ja-JP">
      <Assets>
        <Font src="https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;700" />
        <Character ref={shizuku} name="しずく" subtitle={subtitle}
          portrait={{
            defaultExpression: 'normal',
            expressions: { normal: `${PORTRAITS}/shizuku-normal.png`, smile: `${PORTRAITS}/shizuku-smile.png` },
            lipSync: mouths,
          }} />
        <Character ref={komugi} name="こむぎ" subtitle={subtitle}
          portrait={{
            defaultExpression: 'normal',
            expressions: { normal: `${PORTRAITS}/komugi-normal.png`, smile: `${PORTRAITS}/komugi-smile.png` },
            lipSync: mouths,
          }} />
      </Assets>
      <Rect width={WIDTH} height={HEIGHT} fill="#3a4d63" />
      <Text x={40} y={36} style={{ fontFamily: 'Noto Sans JP', fontSize: 28, fontWeight: 700, fill: { type: 'solid', color: '#c9d3df' } }}>
        @celesta-plugin/celesta-studio.openai-speech
      </Text>
      <CharacterView ref={views.shizuku} character={shizuku} x={180} y={120} mouth="closed" />
      <CharacterView ref={views.komugi} character={komugi} x={740} y={120} mouth="closed" />
      <Text x={360} y={96} anchorX={0.5} style={label}>Irodori-TTS v5 · remote GPU</Text>
      <Text x={920} y={96} anchorX={0.5} style={label}>Kokoro-FastAPI · this Mac</Text>
      <DialogueSeries plan={plan} views={views} />
    </Composition>
  );
}
