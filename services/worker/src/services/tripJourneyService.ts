import {
  MAX_PATH_POINTS,
  TRIP_SETTINGS,
  downsample,
  haversineKm,
  validFix,
  type DeviceTrip,
  type TripEndReason,
  type TripIdlePeriod,
  type TripReport,
} from './tripService';

/**
 * Trips from the tracker's own journeys (the device's "device" trip mode), for Astra Protocol X trackers.
 *
 * Rule:
 *  - A trip starts at a report with the JOURNEY_START reason while ignition is on.
 *  - It stays a trip while ignition stays on; every report in between belongs to it.
 *  - It ends at the first report with ignition off (normally the JOURNEY_STOP report, but any
 *    ignition-off report ends it if the STOP never arrives)              -> end_reason 'ignition_off'.
 *  - Reports stop for TRIP_GAP_MINUTES, or a new START comes while a trip is open
 *    (its STOP was lost)                                                   -> 'no_data'.
 *  - Distance is the tracker's journey_distance_km (the STOP's, else the highest seen),
 *    or the route length when the tracker sent none.
 *  - Trips under TRIP_JOURNEY_MIN_DISTANCE_KM (default: TRIP_MIN_DISTANCE_KM, 0.3 km) are dropped:
 *    ignition blips (key turned, engine cranked) give START/STOP pairs a few seconds apart with 0 km,
 *    and moving the car a few metres gives 0.1-0.2 km journeys.
 *
 * Reports are ordered by report time, then by sequence number for reports in the same second.
 * The sequence number is 8 bits (0..255) and wraps, so it can't order reports on its own.
 */

const JOURNEY_START_BIT = 6;
const JOURNEY_STOP_BIT = 7;

const num = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};
/** Same minimum as system trips unless set on its own. */
export const JOURNEY_MIN_DISTANCE_KM = num('TRIP_JOURNEY_MIN_DISTANCE_KM', TRIP_SETTINGS.minDistanceKm);

const SEQ_MODULO = 256;

function hasBit(flags: number | undefined, bit: number): boolean {
  const value = Number(flags ?? 0);
  return Number.isFinite(value) && value > 0 && Math.floor(value / 2 ** bit) % 2 === 1;
}

/** Report time first; within the same second, the sequence number (wrap-aware), then the row id. */
export function compareReports(a: TripReport, b: TripReport): number {
  if (a.t !== b.t) return a.t - b.t;
  if (a.seq != null && b.seq != null && a.seq !== b.seq) {
    const ahead = (((a.seq - b.seq) % SEQ_MODULO) + SEQ_MODULO) % SEQ_MODULO; // steps from b forward to a
    return ahead < SEQ_MODULO / 2 ? 1 : -1;
  }
  const ai = Number(a.id);
  const bi = Number(b.id);
  return Number.isFinite(ai) && Number.isFinite(bi) ? ai - bi : 0;
}

type OpenJourney = {
  startT: number;
  startFix: [number, number] | null;
  startReportId?: string;
  path: Array<[number, number]>;
  lastT: number;
  lastReportId?: string;
  lastFix: [number, number] | null;
  maxSpeed: number;
  maxJourneyKm: number | null;
  reportCount: number;
  idle: { startT: number; fix: [number, number] | null } | null;
  idles: TripIdlePeriod[];
};

export function computeJourneyTrips(deviceId: string, reports: TripReport[], now = Date.now()): DeviceTrip[] {
  const S = TRIP_SETTINGS;
  const sorted = [...reports].sort(compareReports);
  const trips: DeviceTrip[] = [];
  let open: OpenJourney | null = null;
  let lastFix: { t: number; p: [number, number] } | null = null;

  const closeIdle = (trip: OpenJourney, endT: number) => {
    const idle = trip.idle;
    trip.idle = null;
    if (!idle || endT - idle.startT < S.minIdleMs) return;
    trip.idles.push({
      start: new Date(idle.startT).toISOString(),
      end: new Date(endT).toISOString(),
      durationSeconds: Math.round((endT - idle.startT) / 1000),
      lat: idle.fix?.[0] ?? null,
      lng: idle.fix?.[1] ?? null,
      source: 'ignition',
    });
  };

  const close = (trip: OpenJourney, endT: number, endFix: [number, number] | null, endReason: TripEndReason, stopKm: number | null) => {
    closeIdle(trip, endT);
    const start = trip.startFix ?? trip.path[0] ?? null;
    const end = endFix ?? trip.lastFix ?? start;
    if (!start || !end) return;
    const full = [start, ...trip.path, end];

    let routeKm = 0;
    for (let i = 1; i < full.length; i += 1) routeKm += haversineKm(full[i - 1], full[i]);
    const trackerKm = stopKm !== null && stopKm > 0 ? stopKm : trip.maxJourneyKm;
    const distanceKm = trackerKm !== null ? trackerKm : routeKm;
    if (distanceKm < JOURNEY_MIN_DISTANCE_KM) return;

    const durationSeconds = Math.max(0, Math.round((endT - trip.startT) / 1000));
    const idleSeconds = trip.idles.reduce((sum, p) => sum + p.durationSeconds, 0);
    const drivingSeconds = Math.max(0, durationSeconds - idleSeconds);
    trips.push({
      id: `${deviceId}-${trip.startT}`,
      deviceId,
      start: { lat: start[0], lng: start[1], t: new Date(trip.startT).toISOString() },
      end: { lat: end[0], lng: end[1], t: new Date(endT).toISOString() },
      inProgress: endReason === 'in_progress',
      startTrigger: 'ignition',
      endReason,
      durationSeconds,
      drivingSeconds,
      idleSeconds,
      idleCount: trip.idles.length,
      idlePeriods: trip.idles,
      distanceKm: Math.round(distanceKm * 1000) / 1000,
      maxSpeedKph: Math.round(trip.maxSpeed),
      averageSpeedKph: drivingSeconds > 0 ? Math.round(distanceKm / (drivingSeconds / 3600)) : 0,
      reportCount: trip.reportCount,
      startReportId: trip.startReportId,
      endReportId: trip.lastReportId,
      path: downsample(full, MAX_PATH_POINTS).map(([lat, lng]) => [Number(lat.toFixed(6)), Number(lng.toFixed(6))]),
    });
  };

  const openAt = (r: TripReport, fix: [number, number] | null): OpenJourney => {
    // The START often has no fix yet (the tracker has just woken up): use a recent one from before.
    const recentFix = lastFix && r.t - lastFix.t <= S.gapMs ? lastFix.p : null;
    return {
      startT: r.t,
      startFix: fix ?? recentFix,
      startReportId: r.id,
      path: fix ? [fix] : [],
      lastT: r.t,
      lastReportId: r.id,
      lastFix: fix,
      maxSpeed: r.speed ?? 0,
      maxJourneyKm: r.journeyKm ?? null,
      reportCount: 1,
      idle: null,
      idles: [],
    };
  };

  for (const r of sorted) {
    const fix = validFix(r);
    const isStart = hasBit(r.flags, JOURNEY_START_BIT) && r.ignition;

    if (open && r.t - open.lastT > S.gapMs) {
      close(open, open.lastT, open.lastFix, 'no_data', null);
      open = null;
    }

    if (!open) {
      if (isStart) open = openAt(r, fix);
    } else if (isStart) {
      // A new journey while one is open: the STOP of the open one never arrived.
      close(open, open.lastT, open.lastFix, 'no_data', null);
      open = openAt(r, fix);
    } else {
      open.reportCount += 1;
      open.lastT = r.t;
      open.lastReportId = r.id;
      if (fix) {
        open.path.push(fix);
        open.lastFix = fix;
      }
      open.maxSpeed = Math.max(open.maxSpeed, r.speed ?? 0);
      if (r.journeyKm != null) open.maxJourneyKm = Math.max(open.maxJourneyKm ?? 0, r.journeyKm);

      if (!r.ignition) {
        const stopKm = hasBit(r.flags, JOURNEY_STOP_BIT) ? (r.journeyKm ?? null) : null;
        close(open, r.t, fix ?? open.lastFix, 'ignition_off', stopKm);
        open = null;
      } else if ((r.speed ?? 0) >= S.moveSpeedKph) {
        closeIdle(open, r.t);
      } else if (!open.idle) {
        open.idle = { startT: r.t, fix };
      } else if (!open.idle.fix && fix) {
        open.idle.fix = fix;
      }
    }
    if (fix) lastFix = { t: r.t, p: fix };
  }

  if (open) {
    if (now - open.lastT > S.gapMs) close(open, open.lastT, open.lastFix, 'no_data', null);
    else close(open, open.lastT, null, 'in_progress', null);
  }

  return trips.reverse(); // newest first
}
