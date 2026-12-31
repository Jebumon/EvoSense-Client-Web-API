import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { D1Like } from '../src/types';
import { users } from '../src/repositories/userRepository';
import telemetryRoutes from '../src/routes/telemetry';
import { getDevicesFromDb } from '../src/services/dbReadService';
import { hydrateStateIfNeeded, persistRelationalState, snapshotState } from '../src/services/stateService';

/** As in production: the tracker server's `devices` table (imei, no payload) is in the app's own database. */
const statements: string[] = [];
const db = {
  exec: async () => ({}),
  prepare: (sql: string) => ({
    bind: () => {
      const rows = () => {
        statements.push(sql);
        if (sql === 'SELECT DATABASE() AS db') return [{ db: 'EvoSense-DB0' }];
        if (sql.includes("TABLE_NAME = 'devices' AND COLUMN_NAME = 'imei'")) return [{ s: 'EvoSense-DB0' }];
        if (/COUNT\(\*\) AS count FROM (companies|users)$/.test(sql)) return [{ count: 1 }];
        if (sql === 'SELECT payload FROM companies') return [{ payload: JSON.stringify({ id: 'company-parent', name: 'Parent', parentCompanyId: null, status: 'active', createdAt: '' }) }];
        if (sql === 'SELECT payload FROM users') return [{ payload: JSON.stringify({ id: 'u1', email: 'u1@example.test' }) }];
        return [];
      };
      return { all: async () => rows(), first: async () => rows()[0] ?? null, run: async () => (rows(), { affectedRows: 1 }) };
    },
  }),
} as unknown as D1Like;

const onAppDevices = () => statements.filter((sql) => /\b(FROM|INTO) devices\b/.test(sql));
beforeEach(() => {
  statements.length = 0;
});

test("the reload on each request leaves the tracker server's devices table alone and still loads the rest", async () => {
  await hydrateStateIfNeeded({ env: { DB: db } } as unknown as Context);
  assert.deepEqual(onAppDevices(), []);
  assert.ok(users.has('u1'));
  assert.ok(statements.includes('SELECT token, payload, expires_at FROM sessions'));
});

test('listing devices does not read payload rows from it', async () => {
  await getDevicesFromDb(db);
  assert.deepEqual(onAppDevices(), []);
});

test('nothing is written to it, by telemetry or by moving the old state', async () => {
  const app = new Hono().route('/api/telemetry', telemetryRoutes);
  const body = JSON.stringify({ deviceId: 'D1', battery: 50, temperature: 20, speed: 0 });
  const res = await app.request('/api/telemetry/device', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }, { DB: db });
  assert.equal(res.status, 200);
  assert.ok(snapshotState().devices.length > 0);
  await persistRelationalState(db, snapshotState());
  assert.deepEqual(onAppDevices(), []);
  assert.ok(statements.some((sql) => sql.includes('INTO device_events')));
});
