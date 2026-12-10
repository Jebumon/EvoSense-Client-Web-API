import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countedDistanceM, emptyState, processReports, type GeofenceRule, type Report } from '../src/services/processing';
import { haversineMeters, nextInsideState, signedDistanceToShape, validateShape, type GeofenceShape } from '../src/utils/geo';
import { distanceToMeters, isVehicleType, metersToDistance, mpsToSpeed, speedToMps } from '../src/utils/units';

const ORIGIN = { lat: 51.5, lng: -0.12 };
/** A point `meters` due north of the origin. */
const north = (meters: number) => ({ lat: ORIGIN.lat + meters / 111_195, lng: ORIGIN.lng });

const circle: GeofenceShape = { type: 'circle', center: ORIGIN, radiusM: 200 };
const rule: GeofenceRule = { id: 'g1', name: 'Depot', shape: circle, notifyEnter: true, notifyExit: true };

let nextId = 1;
const report = (t: number, at: { lat: number; lng: number }, over: Partial<Report> = {}): Report => ({
  id: nextId++, t, lat: at.lat, lng: at.lng, gpsValid: true, ignition: true, speedKph: 30, ...over,
});
const T0 = Date.parse('2026-12-01T10:00:00Z');
const run = (reports: Report[], inside = new Map<string, boolean>(), rules = [rule], limit: number | null = null) =>
  processReports(reports, emptyState(0), inside, rules, limit);

test('units: SI <-> km/miles round trips', () => {
  assert.equal(metersToDistance(1609.344, 'imperial'), 1);
  assert.equal(metersToDistance(5000, 'metric'), 5);
  assert.equal(distanceToMeters(10, 'metric'), 10_000);
  assert.ok(Math.abs(distanceToMeters(1, 'imperial') - 1609.344) < 1e-9);
  assert.ok(Math.abs(mpsToSpeed(speedToMps(60, 'imperial'), 'imperial') - 60) < 1e-9);
  assert.ok(Math.abs(mpsToSpeed(10, 'metric') - 36) < 1e-9);
});

test('vehicle types', () => {
  for (const t of ['Vehicle', 'Delivery truck', 'car', 'Refrigerated Van', 'trailer']) assert.equal(isVehicleType(t), true, t);
  for (const t of ['Crane', 'Container', 'Laptop', '']) assert.equal(isVehicleType(t), false, t);
});

test('geo: circle and polygon signed distance', () => {
  assert.ok(Math.abs(signedDistanceToShape(north(100), circle) + 100) < 2);
  assert.ok(Math.abs(signedDistanceToShape(north(300), circle) - 100) < 2);
  const square: GeofenceShape = { type: 'polygon', points: [north(-100), { lat: north(-100).lat, lng: ORIGIN.lng + 0.002 }, { lat: north(100).lat, lng: ORIGIN.lng + 0.002 }, north(100)] };
  assert.ok(signedDistanceToShape({ lat: ORIGIN.lat, lng: ORIGIN.lng + 0.001 }, square) < 0);
  assert.ok(signedDistanceToShape({ lat: ORIGIN.lat, lng: ORIGIN.lng + 0.01 }, square) > 0);
  assert.equal(validateShape({ type: 'polygon', points: [ORIGIN, ORIGIN] }), 'A polygon needs at least 3 points');
  assert.match(validateShape({ type: 'circle', center: ORIGIN, radiusM: 1 }) ?? '', /radius/);
});

test('geo: hysteresis keeps a jittering position from flapping', () => {
  const edge = north(205); // 5 m outside a 200 m circle
  assert.equal(nextInsideState(true, edge, circle), true);
  assert.equal(nextInsideState(false, edge, circle), false);
  assert.equal(nextInsideState(true, north(260), circle), false);
});

test('first sight of a geofence records the state without an event', () => {
  const r = run([report(T0, north(50))]);
  assert.deepEqual(r.events, []);
  assert.equal(r.inside.get('g1'), true);
});

test('enter and exit fire once each', () => {
  const r = run([
    report(T0, north(600)),
    report(T0 + 30_000, north(400)),
    report(T0 + 60_000, north(100)),
    report(T0 + 90_000, north(50)),
    report(T0 + 120_000, north(500)),
  ]);
  assert.deepEqual(r.events.map((e) => e.type), ['geofence_enter', 'geofence_exit']);
  assert.equal(r.events[0].geofenceName, 'Depot');
});

test('notifyOnEnter/notifyOnExit switch events off but still track state', () => {
  const r = run([report(T0, north(600)), report(T0 + 30_000, north(50)), report(T0 + 60_000, north(600))], new Map(), [{ ...rule, notifyEnter: false }]);
  assert.deepEqual(r.events.map((e) => e.type), ['geofence_exit']);
});

test('reports without a GPS fix never change a geofence', () => {
  const r = run([report(T0, north(600)), report(T0 + 30_000, { lat: 0, lng: 0 }, { gpsValid: false }), report(T0 + 60_000, north(50))]);
  assert.deepEqual(r.events.map((e) => e.type), ['geofence_enter']);
});

test('ignition changes and overspeed (with hysteresis)', () => {
  const r = processReports(
    [
      report(T0, north(0), { ignition: false, speedKph: 0 }),
      report(T0 + 10_000, north(30), { ignition: true, speedKph: 40 }),
      report(T0 + 20_000, north(200), { speedKph: 100 }), // over 80 km/h (22.2 m/s)
      report(T0 + 30_000, north(500), { speedKph: 78 }),  // still "over" until below 95% of the limit
      report(T0 + 40_000, north(800), { speedKph: 60 }),
      report(T0 + 50_000, north(1100), { speedKph: 95 }), // over again
    ],
    { ...emptyState(0), lastIgnition: false }, new Map(), [], 80 / 3.6,
  );
  assert.deepEqual(r.events.map((e) => e.type), ['ignition_on', 'overspeed', 'overspeed']);
});

test('old reports (a tracker re-sending history) are skipped', () => {
  const r = run([report(T0 + 60_000, north(600)), report(T0, north(50))]);
  assert.deepEqual(r.events, []);
  assert.equal(r.inside.get('g1'), false);
});

test('odometer: driving counts, parked jitter and gaps do not', () => {
  const a = { ...ORIGIN, t: T0 };
  assert.ok(Math.abs(countedDistanceM(a, { ...north(500), t: T0 + 30_000 }, 60, true) - 500) < 2);
  assert.equal(countedDistanceM(a, { ...north(15), t: T0 + 60_000 }, 0, false), 0); // parked drift
  assert.equal(countedDistanceM(a, { ...north(20_000), t: T0 + 20 * 60_000 }, 60, true), 0); // long gap
  assert.equal(countedDistanceM(a, { ...north(50_000), t: T0 + 10_000 }, 60, true), 0); // teleport
  assert.ok(haversineMeters(a, north(1000)) > 990);
});

test('processReports adds up driven distance', () => {
  const pts = [0, 300, 600, 900].map((m, i) => report(T0 + i * 20_000, north(m), { speedKph: 54 }));
  const r = run(pts, new Map(), []);
  assert.ok(Math.abs(r.distanceM - 900) < 5, String(r.distanceM));
});
