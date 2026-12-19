import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const protocolDir = new URL('../protocol/fixtures/', import.meta.url);

export function fixture<T = any>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, protocolDir), 'utf8')) as T;
}

export function fixtureText(name: string): string {
  return readFileSync(new URL(name, protocolDir), 'utf8');
}

/** Parse an SSE stream into events (comments are returned as `{comment}`). */
export function parseSse(text: string): Array<{ id?: string; event?: string; data?: any; comment?: string }> {
  const out: Array<{ id?: string; event?: string; data?: any; comment?: string }> = [];
  for (const block of text.split(/\n\n/)) {
    if (!block.trim()) continue;
    const e: { id?: string; event?: string; data?: any; comment?: string } = {};
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) e.comment = line.slice(1).trim();
      else if (line.startsWith('id: ')) e.id = line.slice(4);
      else if (line.startsWith('event: ')) e.event = line.slice(7);
      else if (line.startsWith('data: ')) e.data = JSON.parse(line.slice(6));
    }
    out.push(e);
  }
  return out;
}

type Shape = string | { [key: string]: Shape } | Shape[];

/**
 * The structural type of a JSON value: object key sets (recursively), array element shapes,
 * and primitive kinds. `null` matches anything nullable on the other side via `nullable`.
 */
export function shapeOf(value: unknown): Shape {
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.map(shapeOf);
  if (typeof value === 'object') {
    const out: Record<string, Shape> = {};
    for (const key of Object.keys(value as object).sort()) out[key] = shapeOf((value as Record<string, unknown>)[key]);
    return out;
  }
  return typeof value;
}

/**
 * Assert `actual` has exactly the keys of `expected` (recursively) and compatible value kinds.
 * `null` on either side is compatible with any kind (nullable fields); optional keys listed in
 * `optional` may be missing on either side.
 */
export function assertSameShape(actual: unknown, expected: unknown, path = '$', optional: ReadonlySet<string> = new Set()): void {
  if (actual === null || expected === null) return;
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: expected array`);
    const template = expected[0];
    if (template === undefined) return;
    (actual as unknown[]).forEach((item, i) => assertSameShape(item, template, `${path}[${i}]`, optional));
    return;
  }
  if (typeof expected === 'object') {
    assert.equal(typeof actual, 'object', `${path}: expected object`);
    const a = actual as Record<string, unknown>;
    const e = expected as Record<string, unknown>;
    const keys = new Set([...Object.keys(a), ...Object.keys(e)]);
    for (const key of keys) {
      const inA = Object.hasOwn(a, key);
      const inE = Object.hasOwn(e, key);
      if (!inA || !inE) {
        assert.ok(optional.has(key), `${path}.${key}: present on one side only (${inA ? 'actual' : 'expected'})`);
        continue;
      }
      assertSameShape(a[key], e[key], `${path}.${key}`, optional);
    }
    return;
  }
  assert.equal(typeof actual, typeof expected, `${path}: kind`);
}

export const HOME_STAR_OPTIONAL_FIELDS = [
  'homeFields', 'nameSource', 'leadCatSource', 'appearedCatIds', 'lastOtherAt', 'ownRunningCount',
] as const;

/** In-memory stand-in for host.storage with the same revision semantics. */
export function memoryStorage() {
  const entries = new Map<string, { revision: number; value: unknown }>();
  let revision = 0;
  return {
    entries,
    async get(key: string) {
      const e = entries.get(key);
      return e ? structuredClone(e) : undefined;
    },
    async compareAndSet(key: string, expected: number | null, value: unknown) {
      if ((entries.get(key)?.revision ?? null) !== expected) return { applied: false };
      entries.set(key, { revision: ++revision, value: structuredClone(value) });
      return { applied: true, revision };
    },
  };
}

export const silentLog = () => {};
