import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Project rule: deploying, starting or rolling back a server never deletes or empties a table. The database is
 * shared with the Device API, and this test runs before every deploy. Remove an old table by hand, after a backup.
 */
const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN = [
  /\bDROP\s+(TABLE|DATABASE|SCHEMA|COLUMN)\b/i,
  /\bTRUNCATE\b/i,
  /\bRENAME\s+TABLE\b/i,
  /\bCREATE\s+OR\s+REPLACE\s+TABLE\b/i,
  /\bDELETE\s+FROM\s+[^\s'"`;]+\s*(['"`;]|$)/i, // no WHERE: empties the table
];
const isForbidden = (text: string) => FORBIDDEN.some((pattern) => pattern.test(text));

test('the check recognises statements that delete or empty a table', () => {
  for (const sql of ['DROP TABLE IF EXISTS events', 'drop  table x', 'TRUNCATE TABLE x', 'ALTER TABLE x DROP COLUMN y', "'DELETE FROM x'"]) assert.ok(isForbidden(sql), sql);
  for (const sql of ["'DELETE FROM x WHERE id = ?'", 'CREATE TABLE IF NOT EXISTS x', 'ALTER TABLE x ADD COLUMN y INT']) assert.ok(!isForbidden(sql), sql);
});

test('no server code can delete or empty a table', () => {
  const files = ['src', 'migrations'].flatMap((dir) => fs.readdirSync(path.join(WORKER, dir), { recursive: true, encoding: 'utf8' }).map((name) => path.join(dir, name))).filter((name) => /\.(ts|sql)$/.test(name));
  assert.ok(files.some((name) => name.endsWith('stateService.ts')));
  const found = files.flatMap((name) => fs.readFileSync(path.join(WORKER, name), 'utf8').split(/\r?\n/).flatMap((line, i) => (isForbidden(line) ? [`${name}:${i + 1} ${line.trim()}`] : [])));
  assert.deepEqual(found, []);
});
