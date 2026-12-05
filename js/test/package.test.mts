import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, test } from 'vitest';
import yauzl from 'yauzl';

import { writeArchive } from '../scripts/archive.mts';

const root = mkdtempSync(path.join(tmpdir(), 'openai-speech-package-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function pluginDir(name: string): string {
  const plugin = path.join(root, name, 'celesta-studio.openai-speech');
  mkdirSync(path.join(plugin, 'js'), { recursive: true });
  mkdirSync(path.join(plugin, 'licenses'), { recursive: true });
  writeFileSync(path.join(plugin, 'celesta-plugin.json'), '{}');
  writeFileSync(path.join(plugin, 'js', 'index.js'), 'export {};');
  writeFileSync(path.join(plugin, 'licenses', 'tool'), '#!/bin/sh');
  chmodSync(path.join(plugin, 'licenses', 'tool'), 0o755);
  return plugin;
}

function entries(zip: string): Promise<Map<string, number>> {
  return new Promise((resolve, reject) => {
    yauzl.open(zip, { lazyEntries: true }, (error, archive) => {
      if (error) return reject(error);
      const found = new Map<string, number>();
      archive.on('entry', (entry: yauzl.Entry) => {
        found.set(entry.fileName, (entry.externalFileAttributes >>> 16) & 0o777);
        archive.readEntry();
      });
      archive.on('end', () => resolve(found));
      archive.on('error', reject);
      archive.readEntry();
    });
  });
}

test('the registry archive holds the folder contents at its root, with their modes', async () => {
  const plugin = pluginDir('registry');
  const zip = path.join(root, 'registry', 'any.zip');
  await writeArchive(plugin, zip, { contentsAtRoot: true });
  const found = await entries(zip);
  assert.deepEqual([...found.keys()].sort(), ['celesta-plugin.json', 'js/index.js', 'licenses/tool']);
  assert.equal(found.get('licenses/tool'), 0o755);
  assert.equal(found.get('js/index.js'), 0o644);
});

test('the download archive holds the folder itself', async () => {
  const plugin = pluginDir('download');
  const zip = path.join(root, 'download', 'release.zip');
  await writeArchive(plugin, zip, { contentsAtRoot: false });
  const found = await entries(zip);
  assert.ok(found.has('celesta-studio.openai-speech/celesta-plugin.json'));
  assert.ok(found.has('celesta-studio.openai-speech/js/index.js'));
});

test('a symlink is refused', async () => {
  const plugin = pluginDir('symlink');
  symlinkSync('index.js', path.join(plugin, 'js', 'link.js'));
  await assert.rejects(writeArchive(plugin, path.join(root, 'symlink', 'any.zip'), { contentsAtRoot: true }), /symlink/);
});

test('an existing archive is not overwritten', async () => {
  const plugin = pluginDir('existing');
  const zip = path.join(root, 'existing', 'any.zip');
  writeFileSync(zip, 'old');
  await assert.rejects(writeArchive(plugin, zip, { contentsAtRoot: true }), /exists/);
});
