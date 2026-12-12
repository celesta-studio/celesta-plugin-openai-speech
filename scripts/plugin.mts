// What scripts/package.mts builds the plugin with: reading plugin.json, the
// manifest Celesta loads (celesta-plugin.json), the npm packages the bundle
// takes code from and their license texts, and the ZIPs.

import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { zipSync } from 'fflate';
import type { Zippable } from 'fflate';
import semver from 'semver';

/** A component the desktop app offers in its Add menu, as the manifest gives it. */
export type Component = Record<string, unknown>;

/** plugin.json: the manifest's own fields, and what the build reads. */
export interface PluginSource {
  id: string;
  version: string;
  /**
   * The Celesta versions the plugin is meant for, as a Cargo version range
   * (`>=0.11.0, <1.0.0`): written into the manifest as it is.
   */
  celesta: string;
  license?: string;
  licenseRefs?: Record<string, { name: string; url?: string }>;
  /** The module's entry, built into js/index.js. */
  module: string;
  /** Files copied into licenses/. */
  licenses?: string[];
  components?: Component[];
}

const REQUIRED = ['id', 'version', 'celesta', 'module'] as const;
const OPTIONAL = ['license', 'licenseRefs', 'licenses', 'components'] as const;
// Celesta's rule for a plugin id (`is_valid_id` in its plugin host), `builtin`
// being its own.
const ID = /^[a-z0-9][a-z0-9._-]*$/;
const LICENSE_REF = /^LicenseRef-[A-Za-z0-9.-]+$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks `license`, an SPDX license expression's characters with single
 * spaces, and that `licenseRefs` names each `LicenseRef-` identifier it uses,
 * as Celesta's own build and the registry do.
 */
function checkLicense(license: unknown, refs: unknown, path: string): void {
  if (license === undefined) {
    if (refs !== undefined) throw new Error(`${path}: licenseRefs needs a license that names them`);
    return;
  }
  if (typeof license !== 'string' || !/^[A-Za-z0-9.+:()-]+( [A-Za-z0-9.+:()-]+)*$/.test(license)) {
    throw new Error(`${path}: license must be an SPDX license expression, such as "MIT OR Apache-2.0", with single spaces between its parts`);
  }
  if (refs !== undefined && !isObject(refs)) throw new Error(`${path}: licenseRefs must be an object`);
  const entries = Object.entries(refs ?? {});
  const named = new Set(license.split(/[ ()]+/).filter((part) => part.startsWith('LicenseRef-')));
  for (const [id, entry] of entries) {
    if (!LICENSE_REF.test(id)) throw new Error(`${path}: licenseRefs key ${JSON.stringify(id)} is not LicenseRef- and letters, digits, ., or -`);
    if (!named.has(id)) throw new Error(`${path}: licenseRefs has ${id}, which license does not name`);
    if (!isObject(entry)) throw new Error(`${path}: licenseRefs.${id} must be an object with a name`);
    const unknown = Object.keys(entry).filter((key) => key !== 'name' && key !== 'url');
    if (unknown.length > 0) throw new Error(`${path}: licenseRefs.${id} has the unknown key${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')}`);
    if (typeof entry.name !== 'string' || entry.name.trim() === '') throw new Error(`${path}: licenseRefs.${id}.name must be a string with more than blanks in it`);
    if (entry.url !== undefined && (typeof entry.url !== 'string' || !entry.url.startsWith('https://'))) {
      throw new Error(`${path}: licenseRefs.${id}.url must start with https://`);
    }
  }
  const missing = [...named].filter((id) => !entries.some(([key]) => key === id));
  if (missing.length > 0) throw new Error(`${path}: licenseRefs has no entry for ${missing.join(', ')}, which license names`);
}

/**
 * plugin.json, read from `text`: refuses a key it does not know, so a
 * misspelt one is not skipped, and one without a required key.
 */
export function readPluginSource(text: string, path: string): PluginSource {
  const source: unknown = JSON.parse(text);
  if (!isObject(source)) throw new Error(`${path} is not a JSON object`);
  const known: readonly string[] = [...REQUIRED, ...OPTIONAL];
  const unknown = Object.keys(source).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    throw new Error(`${path}: unknown key${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')}; plugin.json may have ${known.join(', ')}`);
  }
  for (const key of REQUIRED) {
    const value = source[key];
    if (typeof value !== 'string' || value === '') throw new Error(`${path} needs ${key}, a string`);
  }
  const id = source.id as string;
  if (!ID.test(id) || id === 'builtin') {
    throw new Error(`${path}: id ${JSON.stringify(id)} is not lowercase letters, digits, ., _, or -, starting with a letter or digit (and not builtin)`);
  }
  checkLicense(source.license, source.licenseRefs, path);
  if (source.licenses !== undefined && (!Array.isArray(source.licenses) || source.licenses.some((file) => typeof file !== 'string'))) {
    throw new Error(`${path}: licenses must be a list of file names`);
  }
  if (source.components !== undefined && (!Array.isArray(source.components) || !source.components.every(isObject))) {
    throw new Error(`${path}: components must be a list of objects`);
  }
  return source as unknown as PluginSource;
}

// One comparator as Rust's semver crate (which Celesta reads ranges with)
// reads it: an optional operator, then a version whose minor and patch may be
// wildcards, without a `v`; or a lone wildcard. npm's semver reads more
// (`v0.11.0`, `~>0.11`, comparators joined by spaces or `||`), which Celesta
// would refuse.
const NUMBER = '(?:0|[1-9]\\d*)';
const PART = `(?:${NUMBER}|[*xX])`;
const IDENTIFIERS = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*';
const COMPARATOR = new RegExp(
  `^(?:[*xX]|(?:=|>=|>|<=|<|~|\\^)?\\s*${NUMBER}(?:\\.${PART}(?:\\.${PART}(?:-${IDENTIFIERS})?(?:\\+${IDENTIFIERS})?)?)?)$`,
);

/**
 * A Cargo version range (comparators joined by `,`; a bare version is a
 * caret requirement) as npm's semver reads ranges, or null when Cargo would
 * not read it.
 */
function npmRange(range: string): string | null {
  const comparators = range.split(',').map((part) => part.trim());
  if (!comparators.every((part) => COMPARATOR.test(part))) return null;
  return semver.validRange(comparators.map((part) => (/^\d/.test(part) ? `^${part}` : part)).join(' '));
}

/**
 * Fails unless `range` is a Cargo version range that includes each of
 * `versions`. A pre-release is in it only when a bound names a pre-release
 * of the same version, as Celesta reads ranges.
 */
export function checkRange(range: string, versions: readonly string[]): void {
  const npm = npmRange(range);
  if (npm === null) throw new Error(`plugin.json's celesta, ${JSON.stringify(range)}, is not a Cargo version range`);
  for (const version of versions) {
    if (!semver.satisfies(version, npm)) {
      throw new Error(`Celesta ${version} is outside plugin.json's celesta range ${JSON.stringify(range)}`);
    }
  }
}

/** The version in a Cargo.toml's [workspace.package] table: a Celesta checkout's. */
export function workspaceVersion(cargoToml: string): string {
  const text = cargoToml.replace(/\r\n/g, '\n');
  const table = /^\[workspace\.package\]\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text);
  const version = table && /^version = "([^"]+)"$/m.exec(table[1]);
  if (!version) throw new Error("The Celesta checkout's Cargo.toml has no [workspace.package] version");
  return version[1];
}

/**
 * The celesta-plugin.json the archive carries: a module-only plugin's
 * manifest with plugin.json's range as it is, the built module, and the
 * `description` and `homepage` the registry shows (Celesta ignores them).
 */
export function manifestText(
  source: PluginSource,
  { description, homepage }: { description?: string | null; homepage?: string | null },
): string {
  if (homepage != null && !homepage.startsWith('https://')) {
    throw new Error(`The registry takes a homepage that starts with https://, not ${homepage}`);
  }
  const manifest = {
    id: source.id,
    version: source.version,
    protocol: 1,
    celesta: source.celesta,
    ...(source.license !== undefined ? { license: source.license } : {}),
    ...(source.licenseRefs !== undefined ? { licenseRefs: source.licenseRefs } : {}),
    module: 'js/index.js',
    types: 'js/index.d.ts',
    ...(source.components !== undefined ? { components: source.components } : {}),
    ...(description != null ? { description } : {}),
    ...(homepage != null ? { homepage } : {}),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** An npm package the bundle took code from. */
export interface BundledPackage {
  name: string;
  version: string;
  license: string | null;
  repository: string | null;
  /** Its folder, absolute. */
  directory: string;
}

/**
 * The npm packages the bundle took code from: the folder of each input path
 * under node_modules/ (esbuild's metafile, relative to `workingDirectory`),
 * read from its package.json, once each, sorted by name and version.
 */
export function bundledPackages(inputs: readonly string[], workingDirectory: string): BundledPackage[] {
  const found = new Map<string, BundledPackage>();
  for (const input of inputs) {
    const path = input.split('\\').join('/');
    const at = path.lastIndexOf('node_modules/');
    if (at === -1) continue;
    const rest = path.slice(at + 'node_modules/'.length).split('/');
    const name = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
    const directory = resolve(workingDirectory, path.slice(0, at), 'node_modules', name);
    if (found.has(directory)) continue;
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      license?: unknown;
      repository?: unknown;
    };
    const repository = typeof manifest.repository === 'string'
      ? manifest.repository
      : isObject(manifest.repository) && typeof manifest.repository.url === 'string'
        ? manifest.repository.url
        : null;
    found.set(directory, {
      name: manifest.name,
      version: manifest.version,
      license: typeof manifest.license === 'string' ? manifest.license : null,
      repository,
      directory,
    });
  }
  return [...found.values()].sort((a, b) => (a.name === b.name ? semver.compare(a.version, b.version) : a.name < b.name ? -1 : 1));
}

const LICENSE_NAME = /^(LICENSE|LICENCE|COPYING|NOTICE)/i;

/** A package's license and notice files in its folder, by name. */
export function licenseTexts(directory: string): Map<string, string> {
  const texts = new Map<string, string>();
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    if (LICENSE_NAME.test(name) && (statSync(path, { throwIfNoEntry: false })?.isFile() ?? false)) texts.set(name, path);
  }
  return texts;
}

/** Every file under `directory`, by its path relative to it with `/`, sorted. */
function files(directory: string, prefix = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink() || lstatSync(join(directory, path)).isSymbolicLink()) {
      throw new Error(`A plugin archive must not hold a symlink: ${join(directory, path)}`);
    }
    if (entry.isDirectory()) found.push(...files(directory, path));
    else if (entry.isFile()) found.push(path);
  }
  return found.sort();
}

// A fixed time for every entry, so the same files give the same archive.
const MTIME = new Date(2000, 0, 1);

/**
 * The plugin folder as a ZIP: its contents at the root (`contentsAtRoot`,
 * the registry's layout), or the folder itself (a download). Every entry is
 * a Unix regular file of mode 0644, without directory entries or extra fields.
 */
export function zipPlugin(directory: string, { contentsAtRoot }: { contentsAtRoot: boolean }): Uint8Array {
  const name = directory.split(/[\\/]/).filter(Boolean).pop()!;
  const entries: Zippable = {};
  for (const path of files(directory)) {
    entries[contentsAtRoot ? path : `${name}/${path}`] = [
      readFileSync(join(directory, path)),
      { os: 3, attrs: 0o100644 * 0x10000, mtime: MTIME },
    ];
  }
  return zipSync(entries, { level: 9 });
}
