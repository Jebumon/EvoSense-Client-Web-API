import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countActivity, filterActivity, type DeviceActivityEvent } from '../src/services/deviceEventService';

const ev = (id: string, severity: DeviceActivityEvent['severity'], reasons: DeviceActivityEvent['reasons'], tripId?: string): DeviceActivityEvent => ({
  id, deviceId: 'd', t: `2026-12-24T10:00:${id.padStart(2, '0')}Z`, lat: null, lng: null, speedKph: 0, ignition: false, severity, reasons, tripId,
});
const events = [
  ev('1', 'alert', [{ code: 'MOTION_DETECTED_WHILST_PARKED', label: 'Vibration', severity: 'alert' }, { code: 'ENTERING_SLEEP_MODE', label: 'Sleep start', severity: 'routine' }]),
  ev('2', 'routine', [{ code: 'GPS_REACQUIRED', label: 'GPS fix', severity: 'routine' }]),
  ev('3', 'info', [{ code: 'STATE_IGNITION_OFF', label: 'Ignition off', severity: 'info', kind: 'state' }], 't1'),
  ev('4', 'info', [{ code: 'TRIP_END', label: 'Trip ended (ignition off) · 1.0 km', severity: 'info', kind: 'state' }], 't1'),
  ev('5', 'info', [{ code: 'TRIP_END', label: 'Trip ended (ignition off) · 3.1 km', severity: 'info', kind: 'state' }], 't2'),
];

test('activity counts cover every event, whatever page is loaded', () => {
  const c = countActivity(events, 't1');
  assert.equal(c.all, 5);
  assert.deepEqual(c.bySeverity, { alert: 1, warning: 0, info: 3, routine: 1 });
  assert.equal(c.motion, 3);
  assert.equal(c.trip, 2);
  assert.equal(c.byType[0].code, 'MOTION_DETECTED_WHILST_PARKED'); // alerts first
  // Trip ends with different distances are one type.
  assert.deepEqual(c.byType.find((t) => t.code === 'TRIP_END'), { code: 'TRIP_END', label: 'Trip ended', severity: 'info', count: 2 });
});

test('activity filters run on the server', () => {
  assert.equal(filterActivity(events, 'all').length, 5);
  assert.deepEqual(filterActivity(events, 'alert').map((e) => e.id), ['1']);
  assert.deepEqual(filterActivity(events, 'motion').map((e) => e.id), ['3', '4', '5']);
  assert.deepEqual(filterActivity(events, 'trip', 't1').map((e) => e.id), ['3', '4']);
  assert.deepEqual(filterActivity(events, 'trip', null), []);
});
