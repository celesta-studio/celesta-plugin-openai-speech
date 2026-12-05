// Packages the plugin for a release:
//
//   node js/scripts/package.mts --celesta <checkout> [--out dist] [--version <v>]
//
// Builds it with the Celesta checkout's scripts/plugins/build.mts (after
// `pnpm install && pnpm run build:runtime` there) and writes two ZIPs of the
// same folder:
//
// - <out>/registry/celesta-studio.openai-speech/any.zip, the archive
//   registry.celesta.studio takes: the folder's contents at the root;
// - <out>/release/celesta-plugin-openai-speech-<version>-any.zip, a download
//   for the GitHub release, with the folder at the root.
//
// The plugin has no process, so one archive serves every system. The
// checkout must be the Celesta release the plugin is built against: build.mts
// gives the manifest that release's `celesta` range.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { writeArchive } from './archive.mts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { values } = parseArgs({ options: { celesta: { type: 'string' }, out: { type: 'string' }, version: { type: 'string' } } });
if (!values.celesta) {
  process.stderr.write('usage: node js/scripts/package.mts --celesta <checkout> [--out dist] [--version <v>]\n');
  process.exit(2);
}
const checkout = path.resolve(values.celesta);
const out = path.resolve(values.out ?? path.join(root, 'dist'));

const source = JSON.parse(readFileSync(path.join(root, 'plugin.json'), 'utf8')) as { id: string; version: string; cargoPackage?: string };
const packageVersion = (JSON.parse(readFileSync(path.join(root, 'js/package.json'), 'utf8')) as { version: string }).version;
if (source.cargoPackage) throw new Error('the plugin has a process; this script packages a module-only plugin');
if (packageVersion !== source.version) throw new Error(`js/package.json gives ${packageVersion}, plugin.json ${source.version}`);
if (values.version !== undefined && values.version !== source.version) {
  throw new Error(`the requested version ${values.version} is not plugin.json's ${source.version}`);
}

const stage = mkdtempSync(path.join(path.dirname(out), '.package-'));
try {
  execFileSync(process.execPath, [path.join(checkout, 'scripts/plugins/build.mts'), root, '--out', stage], {
    cwd: checkout,
    stdio: 'inherit',
  });
  const plugin = path.join(stage, source.id);
  const manifest = JSON.parse(readFileSync(path.join(plugin, 'celesta-plugin.json'), 'utf8')) as Record<string, unknown>;
  if ('executable' in manifest || !('module' in manifest)) {
    throw new Error(`build.mts gave a manifest that is not a module alone: ${JSON.stringify(manifest)}`);
  }
  const registry = path.join(out, 'registry', source.id, 'any.zip');
  const release = path.join(out, 'release', `celesta-plugin-openai-speech-${source.version}-any.zip`);
  await writeArchive(plugin, registry, { contentsAtRoot: true });
  await writeArchive(plugin, release, { contentsAtRoot: false });
  process.stderr.write(`${registry}\n${release}\n`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
