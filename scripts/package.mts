// Builds the plugin and packages it.
//
//   node scripts/package.mts --celesta <checkout> [--out dist] [--version <v>]
//
// Run `pnpm install` here first. It writes, under --out:
//
// - plugin/<id>/, the plugin folder Celesta loads (`--plugin-dir dist/plugin`
//   or CELESTA_PLUGIN_PATH);
// - registry/<id>/any.zip, the archive registry.celesta.studio takes
//   (publish-plugin-action sends it): the folder's contents at the root;
// - release/celesta-plugin-openai-speech-<version>-any.zip, a download for
//   the GitHub release, with the folder at the root.
//
// The plugin has no program, so one archive serves every system. The module
// is bundled with esbuild, leaving `react` and `@celesta.studio/*` to the
// Celesta that loads it, and its declarations are checked against the
// project types of the Celesta checkout --celesta names (`pnpm install &&
// pnpm run build:runtime` run there), until those packages are on npm.
//
// The manifest's `celesta` range is plugin.json's, as it is; the build fails
// unless it includes the checkout's version.

import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { build } from 'esbuild';

import { bundledPackages, checkRange, licenseTexts, manifestText, readPluginSource, workspaceVersion, zipPlugin } from './plugin.mts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

// A failure, of this script's checks or of what plugin.mts reads, is shown as
// its message alone, and fails the run once every `finally` has run (the
// declarations' scratch folder is removed).
process.on('uncaughtException', (error) => {
  console.error(`package.mts: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

function fail(message: string): never {
  throw new Error(message);
}

function run(command: string, args: string[]): void {
  console.log(`> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  if (result.error) fail(`${command}: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} exited with ${result.status}`);
}

const { values } = parseArgs({
  options: {
    celesta: { type: 'string' },
    out: { type: 'string', default: 'dist' },
    version: { type: 'string' },
  },
});
if (values.celesta === undefined) fail('--celesta <checkout> is required');
const celesta = resolve(values.celesta);
const out = resolve(values.out);

// plugin.json, and the versions it must agree with.
const source = readPluginSource(readFileSync(join(root, 'plugin.json'), 'utf8'), 'plugin.json');
const modulePackage = JSON.parse(readFileSync(join(root, 'js', 'package.json'), 'utf8')) as { version: string };
if (modulePackage.version !== source.version) fail(`js/package.json gives ${modulePackage.version}, but plugin.json gives ${source.version}`);
if (values.version !== undefined && values.version !== source.version) fail(`plugin.json gives ${source.version}, not ${values.version}`);
const checkoutVersion = workspaceVersion(readFileSync(join(celesta, 'Cargo.toml'), 'utf8'));
try {
  checkRange(source.celesta, [checkoutVersion]);
} catch (error) {
  fail(`${(error as Error).message} (the Celesta checkout is ${checkoutVersion})`);
}
const projectTypes = join(celesta, 'packages', 'cli', 'dist', 'project-types', 'tsconfig.json');
if (!existsSync(projectTypes)) fail(`${projectTypes} is missing; run pnpm install && pnpm run build:runtime in ${celesta}`);

// Each run replaces what an earlier one wrote: the same files give the same
// archives.
const registryArchive = join(out, 'registry', source.id, 'any.zip');
const download = join(out, 'release', `celesta-plugin-openai-speech-${source.version}-any.zip`);
const plugin = join(out, 'plugin', source.id);
rmSync(plugin, { recursive: true, force: true });
mkdirSync(plugin, { recursive: true });

// The module: its declarations, checked against Celesta's project types,
// then the module itself.
const entry = join(root, source.module);
const scratch = mkdtempSync(join(out, '.types-'));
try {
  writeFileSync(
    join(scratch, 'tsconfig.json'),
    JSON.stringify({
      extends: projectTypes,
      compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, rootDir: dirname(entry), outDir: join(scratch, 'out') },
      files: [entry],
    }),
  );
  run(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', join(scratch, 'tsconfig.json')]);
  cpSync(join(scratch, 'out'), join(plugin, 'js'), { recursive: true });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (!existsSync(join(plugin, 'js', 'index.d.ts'))) fail(`${source.module} gave no index.d.ts; name the module's entry index.ts`);
const bundled = await build({
  entryPoints: [entry],
  outfile: join(plugin, 'js', 'index.js'),
  absWorkingDir: root,
  bundle: true,
  format: 'esm',
  platform: 'node',
  external: ['react', 'react/*', '@celesta.studio/*'],
  // An ES module has no `require`, and esbuild's stand-in for it throws
  // `Dynamic require of "…" is not supported`. undici, which the module
  // bundles, is CommonJS and `require`s Node's modules, so the module brings
  // its own. Celesta bundles it again into an entry, which renames it out of
  // the way of anything else's.
  banner: { js: "import { createRequire as __pluginCreateRequire } from 'node:module'; const require = __pluginCreateRequire(import.meta.url);" },
  metafile: true,
  logLevel: 'warning',
});

// Licenses: plugin.json's, then those of the npm packages the module bundles.
const licenses = join(plugin, 'licenses');
mkdirSync(licenses, { recursive: true });
for (const file of source.licenses ?? []) copyFileSync(join(root, file), join(licenses, basename(file)));
const inventory = [];
const missing = [];
for (const pkg of bundledPackages(Object.keys(bundled.metafile.inputs), root)) {
  inventory.push({ name: pkg.name, version: pkg.version, license: pkg.license, repository: pkg.repository });
  const texts = licenseTexts(pkg.directory);
  if (texts.size === 0) {
    missing.push(`${pkg.name} ${pkg.version}`);
    continue;
  }
  const destination = join(licenses, 'npm', `${pkg.name.replace('/', '__')}-${pkg.version}`);
  mkdirSync(destination, { recursive: true });
  for (const [name, path] of texts) copyFileSync(path, join(destination, name));
}
writeFileSync(join(licenses, 'npm-packages.json'), `${JSON.stringify(inventory, null, 2)}\n`);
if (missing.length > 0) console.log(`No license file in ${missing.length} packages, listed in npm-packages.json: ${missing.join(', ')}`);

// The manifest, and the archives.
writeFileSync(join(plugin, 'celesta-plugin.json'), manifestText(source, {}));
for (const [path, contentsAtRoot] of [[registryArchive, true], [download, false]] as const) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, zipPlugin(plugin, { contentsAtRoot }));
}
console.log(`Plugin folder: ${plugin}\nRegistry archive: ${registryArchive}\nDownload: ${download}`);
