import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareReports, computeJourneyTrips } from '../src/services/tripJourneyService';
import type { TripReport } from '../src/services/tripService';

const START = 2 ** 6;
const STOP = 2 ** 7;
const HEADING = 2 ** 8;
const T0 = Date.parse('2026-12-24T08:52:00Z');
const at = (s: number) => T0 + s * 1000;

let nextId = 1;
let nextSeq = 250;
const report = (s: number, opts: Partial<TripReport> & { ign: boolean }): TripReport => {
  const { ign, ...rest } = opts;
  const r: TripReport = {
    id: String(nextId++),
    t: at(s),
    ignition: ign,
    voltage: null,
    speed: 0,
    lat: 53.3 + s / 100000,
    lng: -6.2,
    seq: nextSeq % 256,
    flags: HEADING,
    journeyKm: 0,
    ...rest,
  };
  nextSeq += 1;
  return r;
};

const now = at(3600 * 3);

test('journey trips: ignition blips are dropped; the real journey runs from START to the ignition-off STOP', () => {
  const reports = [
    // blips: START/STOP a few seconds apart with 0 km
    report(55, { ign: true, flags: START }),
    report(59, { ign: false, flags: STOP }),
    report(61, { ign: true, flags: START }),
    report(93, { ign: false, flags: STOP }),
    // the real journey
    report(137, { ign: true, flags: START, journeyKm: 0 }),
    report(161, { ign: true, speed: 10, journeyKm: 0 }),
    report(226, { ign: true, speed: 16, journeyKm: 0.3 }),
    report(600, { ign: true, speed: 30, journeyKm: 1.8 }),
    report(979, { ign: true, speed: 8, journeyKm: 3.1 }),
    report(998, { ign: false, speed: 2, flags: STOP, journeyKm: 3.1 }),
  ];
  const trips = computeJourneyTrips('d1', reports, now);
  assert.equal(trips.length, 1);
  const [trip] = trips;
  assert.equal(trip.start.t, new Date(at(137)).toISOString());
  assert.equal(trip.end.t, new Date(at(998)).toISOString());
  assert.equal(trip.distanceKm, 3.1);
  assert.equal(trip.endReason, 'ignition_off');
  assert.equal(trip.reportCount, 6);
  assert.equal(trip.startTrigger, 'ignition');
});

test('journey trips: a START with ignition off does not open a trip', () => {
  const trips = computeJourneyTrips('d1', [report(0, { ign: false, flags: START }), report(60, { ign: false, speed: 20, journeyKm: 1 })], now);
  assert.equal(trips.length, 0);
});

test('journey trips: any ignition-off report ends the trip when the STOP never arrives', () => {
  const trips = computeJourneyTrips(
    'd1',
    [report(0, { ign: true, flags: START }), report(60, { ign: true, speed: 30, journeyKm: 0.9 }), report(120, { ign: false, journeyKm: 1.2 })],
    now,
  );
  assert.equal(trips.length, 1);
  assert.equal(trips[0].distanceKm, 1.2);
  assert.equal(trips[0].endReason, 'ignition_off');
});

test('journey trips: a new START while one is open closes the open one (its STOP was lost)', () => {
  const trips = computeJourneyTrips(
    'd1',
    [
      report(0, { ign: true, flags: START }),
      report(60, { ign: true, speed: 30, journeyKm: 0.8 }),
      report(300, { ign: true, flags: START, journeyKm: 0 }),
      report(400, { ign: true, speed: 40, journeyKm: 1.5 }),
      report(500, { ign: false, flags: STOP, journeyKm: 2 }),
    ],
    now,
  );
  assert.equal(trips.length, 2);
  const [second, first] = trips; // newest first
  assert.equal(first.endReason, 'no_data');
  assert.equal(first.distanceKm, 0.8);
  assert.equal(second.distanceKm, 2);
});

test('journey trips: still under way with ignition on is in progress', () => {
  const recent = Date.now() - 120_000;
  const trips = computeJourneyTrips(
    'd1',
    [
      { ...report(0, { ign: true, flags: START }), t: recent },
      { ...report(60, { ign: true, speed: 30, journeyKm: 0.5 }), t: recent + 60_000 },
    ],
    Date.now(),
  );
  assert.equal(trips.length, 1);
  assert.equal(trips[0].inProgress, true);
});

test('journey trips: reports in the same second are ordered by sequence number, across the 255 -> 0 wrap', () => {
  const a = { ...report(0, { ign: true }), seq: 255, id: '20' };
  const b = { ...report(0, { ign: true }), seq: 0, id: '10' }; // came later although its id is lower
  assert.ok(compareReports(a, b) < 0);
  assert.ok(compareReports(b, a) > 0);
  const c = { ...report(0, { ign: true }), seq: 12, id: '5' };
  const d = { ...report(0, { ign: true }), seq: 13, id: '4' };
  assert.ok(compareReports(c, d) < 0);
  // Different seconds: time wins over sequence.
  assert.ok(compareReports({ ...b, t: at(1) }, { ...a, t: at(2) }) < 0);

  // STOP and START sharing a second: the sequence decides which comes first.
  const trips = computeJourneyTrips(
    'd1',
    [
      report(0, { ign: true, flags: START }),
      report(60, { ign: true, speed: 30, journeyKm: 1 }),
      { ...report(120, { ign: false, flags: STOP, journeyKm: 1.4 }), seq: 255, id: '900' },
      { ...report(120, { ign: true, flags: START, journeyKm: 0 }), seq: 0, id: '899' },
      report(200, { ign: true, speed: 30, journeyKm: 0.7 }),
      report(260, { ign: false, flags: STOP, journeyKm: 0.9 }),
    ],
    now,
  );
  assert.deepEqual(
    trips.map((t) => [t.distanceKm, t.endReason]),
    [
      [0.9, 'ignition_off'],
      [1.4, 'ignition_off'],
    ],
  );
});
