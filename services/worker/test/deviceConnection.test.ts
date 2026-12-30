import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapConnection, mapDevice, type TrackerConnectionRow, type TrackerDeviceRow } from '../src/services/trackerDeviceService';

const NOW = Date.parse('2026-12-30T12:00:00Z');
const link = (over: Partial<TrackerConnectionRow> = {}): TrackerConnectionRow => ({
  imei: '356000000000007', ip_address: '::ffff:10.1.2.3', connected_at: '2026-12-30 09:00:00.000',
  last_heard_at: '2026-12-30 11:59:00.000', disconnected_at: null, ...over,
});
const row: TrackerDeviceRow = {
  id: 7, device_uid: null, imei: '356000000000007', serial_number: null, customer_id: null, device_model: null, manufacturer: null,
  firmware_version: null, iccid: null, imsi: null, phone_number: null, status: 'ACTIVE', last_seen_at: null, registered_at: null,
  last_ip_address: '::ffff:10.9.9.9',
};

test('open link heard recently is connected since its connect time', () => {
  assert.deepEqual(mapConnection(link(), NOW), { connected: true, connectedAt: '2026-12-30T09:00:00.000Z', endedAt: null });
});
test('closed link is not connected and ended when it closed', () => {
  const c = mapConnection(link({ disconnected_at: '2026-12-30 11:59:30.000' }), NOW);
  assert.equal(c.connected, false);
  assert.equal(c.endedAt, '2026-12-30T11:59:30.000Z');
});
test('link that went silent without closing is not connected and ended when last heard', () => {
  const c = mapConnection(link({ last_heard_at: '2026-12-30 11:00:00.000' }), NOW);
  assert.equal(c.connected, false);
  assert.equal(c.endedAt, '2026-12-30T11:00:00.000Z');
});
test('no recorded link is not connected; links not recorded at all is unknown', () => {
  assert.equal(mapConnection(null).connected, false);
  assert.equal(mapConnection(undefined).connected, null);
});
test('IP comes from the link, else from the device row, without the IPv6 prefix', () => {
  assert.equal(mapDevice(row, undefined, undefined, new Set(), link()).ipAddress, '10.1.2.3');
  assert.equal(mapDevice(row, undefined, undefined, new Set()).ipAddress, '10.9.9.9');
});
