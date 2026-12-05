// Plugin archives as Celesta's scripts/package-media-plugins.py writes them:
// files and directories only, sorted, Unix modes kept, no symlinks.

import { createWriteStream, existsSync } from 'node:fs';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import * as path from 'node:path';
import yazl from 'yazl';

async function files(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of (await readdir(dir)).sort()) {
    const full = path.join(dir, name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) throw new Error(`a plugin archive must not hold a symlink: ${full}`);
    if (info.isDirectory()) found.push(...(await files(full)));
    else if (info.isFile()) found.push(full);
  }
  return found;
}

/**
 * Writes `plugin` (a built plugin folder) to `destination`: its contents at
 * the root (the registry's layout), or the folder itself (a download).
 */
export async function writeArchive(plugin: string, destination: string, options: { contentsAtRoot: boolean }): Promise<void> {
  if (existsSync(destination)) throw new Error(`the archive already exists: ${destination}`);
  const base = options.contentsAtRoot ? plugin : path.dirname(plugin);
  const zip = new yazl.ZipFile();
  for (const file of await files(plugin)) {
    const { mode } = await lstat(file);
    zip.addFile(file, path.relative(base, file).split(path.sep).join('/'), { mode });
  }
  await mkdir(path.dirname(destination), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(destination, { flags: 'wx' });
    out.on('close', resolve);
    out.on('error', reject);
    zip.outputStream.on('error', reject).pipe(out);
    zip.end();
  });
}
