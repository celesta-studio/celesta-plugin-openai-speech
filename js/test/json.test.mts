import assert from 'node:assert/strict';
import { test } from 'vitest';

import { canonicalJson, mergeJson, sha256Hex } from '../src/json.ts';

test('canonicalJson sorts keys at every level and keeps array order', () => {
  assert.equal(
    canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 1, e: 0 }] } }),
    '{"a":{"c":[3,{"e":0,"f":1}],"d":2},"b":1}',
  );
});

test('mergeJson merges objects recursively and replaces arrays and scalars', () => {
  assert.deepEqual(mergeJson({ a: { x: 1, y: 2 }, l: [1] }, { a: { y: 3 }, l: [2] }), { a: { x: 1, y: 3 }, l: [2] });
});

test('mergeJson lets null replace a value', () => {
  assert.deepEqual(mergeJson({ a: 1 }, { a: null }), { a: null });
});

test('mergeJson drops undefined keys', () => {
  assert.deepEqual(mergeJson({ a: 1 }, { a: undefined } as never), { a: 1 });
});

test('mergeJson keeps the base when there is nothing over it', () => {
  assert.deepEqual(mergeJson({ a: 1 }, undefined), { a: 1 });
  assert.deepEqual(mergeJson(undefined, { a: 1 }), { a: 1 });
});

test('sha256Hex hashes strings and bytes alike', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(new TextEncoder().encode('abc')), sha256Hex('abc'));
});
