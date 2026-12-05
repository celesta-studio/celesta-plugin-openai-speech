// The plugin's module. For now it only proves that the bundled undici runs
// inside Celesta's CLI; prepareNarration() replaces this.

import { getUrl } from './http.ts';

/** Fetches `url` through the plugin's HTTP layer and returns the status. */
export async function probe(url: string): Promise<number> {
  return (await getUrl(url, { timeoutMs: 5000 })).status;
}
