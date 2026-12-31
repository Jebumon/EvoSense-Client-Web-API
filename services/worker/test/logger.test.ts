import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { logger } from '../src/middleware/logger';

test('each request line shows the status, also for a missing route and a handler that crashes', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  t.mock.method(console, 'error', () => {});
  const app = new Hono();
  app.use('*', logger);
  app.get('/ok', (c) => c.text('ok'));
  app.get('/denied', (c) => c.json({ error: 'Unauthorized' }, 401));
  app.get('/crash', () => {
    throw new Error('broken');
  });
  for (const path of ['/ok', '/denied', '/missing', '/crash']) await app.request(path);
  assert.deepEqual(lines.map((line) => line.replace(/\d+ms$/, 'Nms')), [
    '[GET] http://localhost/ok - 200 Nms',
    '[GET] http://localhost/denied - 401 Nms',
    '[GET] http://localhost/missing - 404 Nms',
    '[GET] http://localhost/crash - 500 Nms',
  ]);
});
