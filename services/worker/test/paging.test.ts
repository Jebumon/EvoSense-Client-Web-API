import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from 'hono';
import { newestFirst, readPage, slicePage } from '../src/utils/paging';

const ctx = (query: Record<string, string>) => ({ req: { query: (k: string) => query[k] } }) as unknown as Context;

test('paging: no limit or offset means the whole list (older app builds)', () => {
  assert.equal(readPage(ctx({})), null);
  assert.deepEqual(slicePage([1, 2, 3], null), [1, 2, 3]);
});

test('paging: limit and offset are read, defaulted and clamped', () => {
  assert.deepEqual(readPage(ctx({ limit: '15' })), { limit: 15, offset: 0 });
  assert.deepEqual(readPage(ctx({ offset: '30' })), { limit: 15, offset: 30 });
  assert.deepEqual(readPage(ctx({ limit: '99999', offset: '-4' })), { limit: 200, offset: 0 });
  assert.deepEqual(readPage(ctx({ limit: 'abc', offset: 'x' })), { limit: 15, offset: 0 });
});

test('paging: slices the requested page, newest first', () => {
  const list = [
    { id: 'a', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'c', createdAt: '2026-01-03T00:00:00Z' },
    { id: 'x', createdAt: 'not a date' },
    { id: 'b', createdAt: '2026-01-02T00:00:00Z' },
  ];
  const sorted = newestFirst(list, (i) => i.createdAt).map((i) => i.id);
  assert.deepEqual(sorted, ['c', 'b', 'a', 'x']);
  assert.deepEqual(slicePage(sorted, { limit: 2, offset: 1 }), ['b', 'a']);
  assert.deepEqual(slicePage(sorted, { limit: 2, offset: 10 }), []);
});
