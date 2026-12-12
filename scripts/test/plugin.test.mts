import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { bundledPackages, checkRange, licenseTexts, manifestText, readPluginSource, workspaceVersion, zipPlugin } from '../plugin.mts';
import type { PluginSource } from '../plugin.mts';

const SOURCE: PluginSource = {
  id: 'acme.speech',
  version: '0.0.1',
  celesta: '>=0.11.0, <1.0.0',
  license: 'MIT',
  module: 'js/src/index.ts',
  licenses: ['LICENSE'],
};

/** Each entry's version made by (its upper byte) and Unix mode, from the central directory. */
function centralEntries(zip: Uint8Array): Map<string, { madeBy: number; mode: number; extra: number }> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const entries = new Map<string, { madeBy: number; mode: number; extra: number }>();
  for (let i = 0; i < count; i += 1) {
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    entries.set(name, { madeBy: view.getUint16(at + 4, true) >> 8, mode: view.getUint32(at + 38, true) >>> 16, extra: extraLength });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

describe('readPluginSource', () => {
  test('reads plugin.json', () => {
    expect(readPluginSource(JSON.stringify(SOURCE), 'plugin.json')).toEqual(SOURCE);
  });

  test('refuses a key it does not know, so a misspelt one is not skipped', () => {
    expect(() => readPluginSource(JSON.stringify({ ...SOURCE, celsta: '>=0.11.0' }), 'plugin.json')).toThrow(/celsta/);
  });

  test('refuses a program: this plugin is a module alone', () => {
    expect(() => readPluginSource(JSON.stringify({ ...SOURCE, cargoPackage: 'acme' }), 'plugin.json')).toThrow(/cargoPackage/);
  });

  test("refuses an id Celesta would not load, which would also name a folder outside dist's", () => {
    for (const id of ['..', 'Acme.speech', '.acme', 'builtin', 'acme/speech']) {
      expect(() => readPluginSource(JSON.stringify({ ...SOURCE, id }), 'plugin.json')).toThrow(/id/);
    }
  });

  test('refuses a license that is not an SPDX expression, and LicenseRef- entries that do not match it', () => {
    expect(() => readPluginSource(JSON.stringify({ ...SOURCE, license: 'MIT  OR Apache-2.0' }), 'plugin.json')).toThrow(/SPDX/);
    expect(() => readPluginSource(JSON.stringify({ ...SOURCE, license: 'LicenseRef-Acme' }), 'plugin.json')).toThrow(/LicenseRef-Acme/);
    const named = { ...SOURCE, license: 'MIT OR LicenseRef-Acme', licenseRefs: { 'LicenseRef-Acme': { name: 'Acme', url: 'https://acme.example' } } };
    expect(readPluginSource(JSON.stringify(named), 'plugin.json')).toEqual(named);
  });

  test('refuses components and licenses that are not lists of the right things', () => {
    expect(() => readPluginSource(JSON.stringify({ ...SOURCE, components: { name: 'Speech' } }), 'plugin.json')).toThrow(/components/);
    expect(() => readPluginSource(JSON.stringify({ ...SOURCE, licenses: 'LICENSE' }), 'plugin.json')).toThrow(/licenses/);
  });

  test('refuses a plugin.json without the Celesta range or the module', () => {
    const { celesta: _celesta, ...withoutRange } = SOURCE;
    expect(() => readPluginSource(JSON.stringify(withoutRange), 'plugin.json')).toThrow(/celesta/);
    const { module: _module, ...withoutModule } = SOURCE;
    expect(() => readPluginSource(JSON.stringify(withoutModule), 'plugin.json')).toThrow(/module/);
  });
});

describe('checkRange', () => {
  test('accepts versions the range includes', () => {
    checkRange('>=0.11.0, <1.0.0', ['0.11.0', '0.12.3']);
    checkRange('0.11', ['0.11.4']);
  });

  test('refuses a version outside the range, naming both', () => {
    expect(() => checkRange('>=0.12.1, <1.0.0', ['0.12.0'])).toThrow(/0\.12\.0.*>=0\.12\.1, <1\.0\.0/);
  });

  test('refuses a range Cargo would not read, though npm would', () => {
    for (const range of ['>=0.11.0 <1.0.0', 'v0.11.0', '~>0.11', '0.11 || 0.12', '', '>=0.11.0,', '>=01.0.0']) {
      expect(() => checkRange(range, ['0.11.0']), range).toThrow(/range/);
    }
  });

  test('keeps a pre-release out unless a bound names its version, as Celesta does', () => {
    expect(() => checkRange('>=0.11.0, <1.0.0', ['0.12.0-rc.1'])).toThrow(/0\.12\.0-rc\.1/);
    checkRange('>=0.12.0-rc.1, <1.0.0', ['0.12.0-rc.1']);
  });
});

describe('workspaceVersion', () => {
  test("reads the Celesta checkout's version, with LF or CRLF line ends", () => {
    const toml = '[workspace]\nmembers = []\n\n[workspace.package]\nedition = "2024"\nversion = "0.11.0"\n\n[workspace.dependencies]\n';
    expect(workspaceVersion(toml)).toBe('0.11.0');
    expect(workspaceVersion(toml.replace(/\n/g, '\r\n'))).toBe('0.11.0');
  });
});

describe('manifestText', () => {
  const text = manifestText(SOURCE, { description: 'Narrates scripts.', homepage: 'https://example.com/plugin' });
  const manifest = JSON.parse(text);

  test("is a module-only plugin's manifest with plugin.json's range as it is", () => {
    expect(Object.keys(manifest)).toEqual(['id', 'version', 'protocol', 'celesta', 'license', 'module', 'types', 'description', 'homepage']);
    expect(manifest).toMatchObject({ protocol: 1, celesta: '>=0.11.0, <1.0.0', module: 'js/index.js', types: 'js/index.d.ts' });
    expect(text.endsWith('}\n')).toBe(true);
  });

  test('refuses a homepage the registry would refuse', () => {
    expect(() => manifestText(SOURCE, { homepage: 'http://example.com' })).toThrow(/https/);
  });
});

describe('zipPlugin', () => {
  let root: string;
  let plugin: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'zip-plugin-'));
    plugin = join(root, 'acme.speech');
    mkdirSync(join(plugin, 'js'), { recursive: true });
    writeFileSync(join(plugin, 'celesta-plugin.json'), '{}\n');
    writeFileSync(join(plugin, 'js', 'index.js'), 'export {};');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("puts the folder's contents at the root for the registry", () => {
    expect(Object.keys(unzipSync(zipPlugin(plugin, { contentsAtRoot: true })))).toEqual(['celesta-plugin.json', 'js/index.js']);
  });

  test('puts the folder at the root for a download', () => {
    expect(Object.keys(unzipSync(zipPlugin(plugin, { contentsAtRoot: false })))).toEqual([
      'acme.speech/celesta-plugin.json',
      'acme.speech/js/index.js',
    ]);
  });

  test('marks every entry as a Unix regular file, 0644, with no extra fields', () => {
    const entries = centralEntries(zipPlugin(plugin, { contentsAtRoot: true }));
    expect(entries.get('js/index.js')).toEqual({ madeBy: 3, mode: 0o100644, extra: 0 });
    expect(entries.get('celesta-plugin.json')).toEqual({ madeBy: 3, mode: 0o100644, extra: 0 });
  });

  test('gives the same bytes for the same files, whenever they were written', () => {
    const first = zipPlugin(plugin, { contentsAtRoot: true });
    utimesSync(join(plugin, 'celesta-plugin.json'), new Date(2020, 5, 1), new Date(2020, 5, 1));
    expect(zipPlugin(plugin, { contentsAtRoot: true })).toEqual(first);
  });

  test('refuses a symlink', () => {
    symlinkSync('celesta-plugin.json', join(plugin, 'link.json'));
    expect(() => zipPlugin(plugin, { contentsAtRoot: true })).toThrow(/symlink/);
  });
});

describe('bundledPackages', () => {
  let root: string;

  function pkg(directory: string, manifest: Record<string, unknown>): void {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory, 'package.json'), JSON.stringify(manifest));
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bundled-'));
    pkg('node_modules/.pnpm/undici@8.14.1/node_modules/undici', {
      name: 'undici',
      version: '8.14.1',
      license: 'MIT',
      repository: { type: 'git', url: 'git+https://github.com/nodejs/undici.git' },
    });
    pkg('node_modules/@scope/thing', { name: '@scope/thing', version: '1.0.0', license: 'ISC', repository: 'github:scope/thing' });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('lists each package the bundle took code from once, from the paths esbuild read, sorted by name', () => {
    const packages = bundledPackages(
      [
        'src/index.ts',
        'node_modules/.pnpm/undici@8.14.1/node_modules/undici/index.js',
        'node_modules/.pnpm/undici@8.14.1/node_modules/undici/lib/core/util.js',
        'node_modules/@scope/thing/dist/index.mjs',
      ],
      root,
    );
    expect(packages.map(({ name, version, license, repository }) => ({ name, version, license, repository }))).toEqual([
      { name: '@scope/thing', version: '1.0.0', license: 'ISC', repository: 'github:scope/thing' },
      { name: 'undici', version: '8.14.1', license: 'MIT', repository: 'git+https://github.com/nodejs/undici.git' },
    ]);
    expect(packages[1].directory).toBe(join(root, 'node_modules/.pnpm/undici@8.14.1/node_modules/undici'));
  });

  test("lists nothing for the plugin's own files", () => {
    expect(bundledPackages(['js/src/index.ts', 'js/src/http.ts'], root)).toEqual([]);
  });
});

describe('licenseTexts', () => {
  test("finds a package's license and notice files", () => {
    const directory = mkdtempSync(join(tmpdir(), 'package-'));
    try {
      writeFileSync(join(directory, 'LICENSE'), 'mit');
      writeFileSync(join(directory, 'NOTICE.md'), 'notice');
      writeFileSync(join(directory, 'README.md'), 'readme');
      expect([...licenseTexts(directory).keys()].sort()).toEqual(['LICENSE', 'NOTICE.md']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
