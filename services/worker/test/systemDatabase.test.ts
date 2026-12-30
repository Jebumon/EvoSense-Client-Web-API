import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { D1Like } from '../src/types';
import { getSystemDatabase } from '../src/services/systemHealthService';

test('database details: sizes are added up, largest table first, and the answer is reused for a minute', async () => {
  let reads = 0;
  let fail = true;
  const rowsFor = (sql: string) => {
    if (fail) return [];
    if (sql.includes('information_schema.TABLES')) {
      reads += 1;
      return [
        // MySQL returns big numbers as text, and nulls for tables it has no figures for.
        { db_name: 'app', table_name_: 'users', row_count: 3, data_bytes: 1000, index_bytes: null, created: '2026-01-02 03:04:05' },
        { db_name: 'app', table_name_: 'reports', row_count: '900', data_bytes: '5000', index_bytes: '2000', created: null },
      ];
    }
    if (sql.startsWith('SHOW GLOBAL STATUS')) return [{ Variable_name: 'Threads_connected', Value: '7' }, { Variable_name: 'Uptime', Value: '60' }];
    if (sql.startsWith('SHOW GLOBAL VARIABLES')) return [{ Variable_name: 'max_connections', Value: '151' }];
    return sql.startsWith('SELECT VERSION') ? [{ version: '8.4.0' }] : [];
  };
  const db = { prepare: (sql: string) => ({ bind: () => ({ all: async () => rowsFor(sql), first: async () => null, run: async () => ({}) }) }) } as unknown as D1Like;

  assert.deepEqual((await getSystemDatabase(db)).tables, []);
  fail = false;
  const d = await getSystemDatabase(db);
  assert.equal(d.totalBytes, 8000);
  assert.equal(d.indexBytes, 2000);
  assert.deepEqual(d.tables.map((t) => [t.name, t.rows, t.totalBytes]), [['reports', 900, 7000], ['users', 3, 1000]]);
  assert.deepEqual(d.connections, { open: 7, active: 0, mostUsed: 0, limit: 151 });
  assert.equal(d.version, '8.4.0');
  await getSystemDatabase(db);
  assert.equal(reads, 1);
});
