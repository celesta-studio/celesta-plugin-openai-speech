// Takes a key's lock in its own process, says "held" on stdout, and keeps it
// until it is killed: another runtime synthesizing the same line.
//
//   node lock-holder.mts <dir> <key>

import { withKeyLock } from '../../src/cache.ts';

const [dir, key] = process.argv.slice(2);
await withKeyLock(dir, key, { staleMs: 60_000 }, async () => {
  process.stdout.write('held\n');
  // A timer keeps the process alive; an unsettled promise alone would let it exit.
  await new Promise(() => setInterval(() => {}, 60_000));
});
