import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

/** Changes that are deliberately not app events: device traffic and per-phone or per-screen housekeeping. */
const NOT_EVENTS = new Set(['postTelemetryController', 'registerPushTokenController', 'removePushTokenController', 'markNotificationsReadController', 'loginController', 'logoutController', 'changePasswordController', 'postDeviceTelemetry']);

test('every route that changes something records an app event', () => {
  const src = new URL('../src/', import.meta.url);
  const controllers = readdirSync(new URL('controllers/', src)).map((f) => readFileSync(new URL(`controllers/${f}`, src), 'utf8')).join('\n');
  const names = new Set<string>();
  for (const file of readdirSync(new URL('routes/', src))) {
    for (const m of readFileSync(new URL(`routes/${file}`, src), 'utf8').matchAll(/\.(?:post|put|patch|delete)\(.*?(\w+)\);/g)) names.add(m[1]);
  }
  assert.ok(names.size > 25);
  const missing = Array.from(names).filter((name) => {
    if (NOT_EVENTS.has(name)) return false;
    const start = controllers.indexOf(`export const ${name} =`);
    const end = controllers.indexOf('\n};', start);
    return start < 0 || !controllers.slice(start, end).includes('await recordAuditEvent(');
  });
  assert.deepEqual(missing, []);
});
