// JSON values as the request bodies and cache keys use them.

import { createHash } from 'node:crypto';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

/** JSON with object keys sorted at every level, so the order they were written in does not matter. */
export function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] as JsonValue)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * `over` laid on `base`: plain objects merge key by key, recursively; arrays
 * and scalars replace; `null` replaces; `undefined` keys are dropped.
 */
export function mergeJson(base: JsonValue | undefined, over: JsonValue | undefined): JsonValue | undefined {
  if (over === undefined) return base;
  if (isPlainObject(base) && isPlainObject(over)) {
    const merged: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(base)) {
      if (value !== undefined) merged[key] = value as JsonValue;
    }
    for (const [key, value] of Object.entries(over)) {
      const next = mergeJson(merged[key], value as JsonValue | undefined);
      if (next !== undefined) merged[key] = next;
    }
    return merged;
  }
  if (isPlainObject(over)) return mergeJson({}, over);
  return over;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}
