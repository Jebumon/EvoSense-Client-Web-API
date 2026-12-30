/**
 * Splits a device's telemetry reports into trips.
 *
 * Signals per report:
 *  - moving:        speed >= TRIP_MOVE_SPEED_KPH (GPS drift of a parked vehicle stays below it)
 *  - ignition input: the tracker's ignition wire (ignition_state)
 *  - ignition by voltage: external voltage high enough to mean the alternator is charging
 *      (>= TRIP_IGNITION_VOLTAGE_12V on 12 V systems, >= TRIP_IGNITION_VOLTAGE_24V on 24 V systems)
 *
 * A trip starts when the device moves. Its start trigger records what else was seen:
 *  - 'ignition' when the ignition input was on, 'voltage' when only the voltage said so,
 *    'movement' when neither is available.
 * If ignition came on before the vehicle moved, the trip starts at ignition-on and that
 * warm-up counts as an idle period.
 * While a trip is open, standing still with ignition (input or voltage) on is idling and
 * is recorded as an idle period of the trip.
 * A trip ends when:
 *  - ignition goes off (trips that had ignition)          -> end_reason 'ignition_off'
 *  - it stays still without ignition for TRIP_STOP_MINUTES -> 'stopped'
 *  - reports stop for TRIP_GAP_MINUTES                     -> 'no_data'
 * Trips shorter than TRIP_MIN_DISTANCE_KM are dropped as noise.
 */

export type TripTrigger = 'ignition' | 'voltage' | 'movement';
export type TripEndReason = 'ignition_off' | 'stopped' | 'no_data' | 'in_progress';
export type TripPoint = { lat: number; lng: number; t: string };

export type TripIdlePeriod = {
  start: string;
  end: string;
  durationSeconds: number;
  lat: number | null;
  lng: number | null;
  source: 'ignition' | 'voltage';
};

export type DeviceTrip = {
  id: string;
  deviceId: string;
  start: TripPoint;
  end: TripPoint;
  inProgress: boolean;
  startTrigger: TripTrigger;
  endReason: TripEndReason;
  durationSeconds: number;
  drivingSeconds: number;
  idleSeconds: number;
  idleCount: number;
  idlePeriods: TripIdlePeriod[];
  distanceKm: number;
  maxSpeedKph: number;
  averageSpeedKph: number;
  reportCount: number;
  startReportId?: string;
  endReportId?: string;
  path: Array<[number, number]>;
};

export type TripReport = {
  id?: string;
  t: number; // epoch ms
  ignition: boolean;
  voltage: number | null;
  speed: number | null;
  lat: number | null;
  lng: number | null;
  /** Tracker's report counter (8 bits on Astra Protocol X: wraps 255 -> 0). Orders reports within one second. */
  seq?: number | null;
  /** raw_reason_flags: why the tracker sent the report (journey start/stop etc.). */
  flags?: number;
  /** The tracker's own distance for the current journey (resets at each journey start). */
  journeyKm?: number | null;
};

const num = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export const TRIP_SETTINGS = {
  moveSpeedKph: num('TRIP_MOVE_SPEED_KPH', 8),
  stopMs: num('TRIP_STOP_MINUTES', 5) * 60_000,
  gapMs: num('TRIP_GAP_MINUTES', 30) * 60_000,
  minDistanceKm: num('TRIP_MIN_DISTANCE_KM', 0.3),
  minIdleMs: num('TRIP_MIN_IDLE_SECONDS', 60) * 1000,
  ignitionVoltage12: num('TRIP_IGNITION_VOLTAGE_12V', 13.2),
  ignitionVoltage24: num('TRIP_IGNITION_VOLTAGE_24V', 26.4),
};
export const MAX_PATH_POINTS = 400;

/** True when external voltage shows the engine running (alternator charging). */
export function voltageSaysIgnition(voltage: number | null): boolean {
  if (voltage === null || !Number.isFinite(voltage) || voltage <= 0) return false;
  if (voltage >= TRIP_SETTINGS.ignitionVoltage24) return true; // 24 V system charging
  return voltage >= TRIP_SETTINGS.ignitionVoltage12 && voltage < 20; // 12 V system charging
}

export type MotionState = 'moving' | 'idling' | 'stationary';
export type IgnitionReading = { on: boolean; source: 'ignition' | 'voltage' | null };

/** Ignition from the input wire, else from external voltage. Shared by trips and events. */
export function ignitionOf(r: Pick<TripReport, 'ignition' | 'voltage'>): IgnitionReading {
  if (r.ignition) return { on: true, source: 'ignition' };
  if (voltageSaysIgnition(r.voltage)) return { on: true, source: 'voltage' };
  return { on: false, source: null };
}

/** The motion state used both for state-change events and for building trips. */
export function motionStateOf(r: Pick<TripReport, 'ignition' | 'voltage' | 'speed'>): MotionState {
  if ((r.speed ?? 0) >= TRIP_SETTINGS.moveSpeedKph) return 'moving';
  return ignitionOf(r).on ? 'idling' : 'stationary';
}

export function validFix(r: TripReport): [number, number] | null {
  if (r.lat === null || r.lng === null || !Number.isFinite(r.lat) || !Number.isFinite(r.lng)) return null;
  if (Math.abs(r.lat) > 90 || Math.abs(r.lng) > 180 || (r.lat === 0 && r.lng === 0)) return null;
  return [r.lat, r.lng];
}

export function haversineKm(a: [number, number], b: [number, number]): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function downsample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => items[Math.round(i * step)]);
}

type OpenIdle = { startT: number; lastT: number; fix: [number, number] | null; source: 'ignition' | 'voltage' };

type OpenTrip = {
  startT: number;
  startFix: [number, number] | null;
  startReportId?: string;
  trigger: TripTrigger;
  hadIgnition: boolean; // ignition (input or voltage) seen during the trip
  path: Array<{ t: number; p: [number, number] }>;
  lastT: number;
  lastReportId?: string;
  lastMovingT: number;
  stoppedSince: number | null; // still, ignition off
  stopFix: [number, number] | null;
  maxSpeed: number;
  reportCount: number;
  idle: OpenIdle | null;
  idles: TripIdlePeriod[];
};

/** Pending ignition-on before the first movement (warm-up). */
type PreTrip = { t: number; fix: [number, number] | null; reportId?: string; source: 'ignition' | 'voltage'; lastT: number };

export function computeTrips(deviceId: string, reports: TripReport[], now = Date.now()): DeviceTrip[] {
  const S = TRIP_SETTINGS;
  const sorted = [...reports].sort((a, b) => a.t - b.t);
  const trips: DeviceTrip[] = [];
  let open: OpenTrip | null = null;
  let pre: PreTrip | null = null;
  let lastFix: { t: number; p: [number, number] } | null = null;
  let prevT: number | null = null;

  const closeIdle = (trip: OpenTrip, endT: number) => {
    const idle = trip.idle;
    trip.idle = null;
    if (!idle || endT - idle.startT < S.minIdleMs) return;
    trip.idles.push({
      start: new Date(idle.startT).toISOString(),
      end: new Date(endT).toISOString(),
      durationSeconds: Math.round((endT - idle.startT) / 1000),
      lat: idle.fix?.[0] ?? null,
      lng: idle.fix?.[1] ?? null,
      source: idle.source,
    });
  };

  const close = (trip: OpenTrip, endT: number, endFix: [number, number] | null, endReason: TripEndReason) => {
    closeIdle(trip, endT);
    const points = trip.path.filter((pt) => pt.t <= endT).map((pt) => pt.p);
    const start = trip.startFix ?? points[0] ?? null;
    const end = endFix ?? points[points.length - 1] ?? start;
    if (!start || !end) return;
    const full = [start, ...points, end];

    let distanceKm = 0;
    for (let i = 1; i < full.length; i += 1) distanceKm += haversineKm(full[i - 1], full[i]);
    if (distanceKm < S.minDistanceKm) return;

    const durationSeconds = Math.max(0, Math.round((endT - trip.startT) / 1000));
    const idleSeconds = trip.idles.reduce((sum, p) => sum + p.durationSeconds, 0);
    const drivingSeconds = Math.max(0, durationSeconds - idleSeconds);
    trips.push({
      id: `${deviceId}-${trip.startT}`,
      deviceId,
      start: { lat: start[0], lng: start[1], t: new Date(trip.startT).toISOString() },
      end: { lat: end[0], lng: end[1], t: new Date(endT).toISOString() },
      inProgress: endReason === 'in_progress',
      startTrigger: trip.trigger,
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

  for (const r of sorted) {
    const fix = validFix(r);
    const speed = r.speed ?? 0;
    const state = motionStateOf(r);
    const moving = state === 'moving';
    const ign = ignitionOf(r);
    const voltageOn = ign.source === 'voltage' || voltageSaysIgnition(r.voltage);
    const ignitionOn = ign.on;
    const ignitionSource: 'ignition' | 'voltage' = r.ignition ? 'ignition' : 'voltage';

    // A long silence ends whatever was going on at its last known point.
    if (prevT !== null && r.t - prevT > S.gapMs) {
      if (open) {
        const endT = open.stoppedSince ?? open.idle?.startT ?? open.lastT;
        close(open, endT, open.stopFix ?? open.idle?.fix ?? null, 'no_data');
        open = null;
      }
      pre = null;
    }
    prevT = r.t;

    if (!open) {
      if (moving) {
        const recentFix = lastFix && r.t - lastFix.t <= S.gapMs ? lastFix.p : null;
        const warmUp = pre && r.t - pre.lastT <= S.gapMs ? pre : null;
        open = {
          startT: warmUp ? warmUp.t : r.t,
          startFix: warmUp?.fix ?? recentFix ?? fix,
          startReportId: warmUp ? warmUp.reportId : r.id,
          trigger: r.ignition || warmUp?.source === 'ignition' ? 'ignition' : voltageOn || warmUp ? 'voltage' : 'movement',
          hadIgnition: ignitionOn || !!warmUp,
          path: fix ? [{ t: r.t, p: fix }] : [],
          lastT: r.t,
          lastReportId: r.id,
          lastMovingT: r.t,
          stoppedSince: null,
          stopFix: null,
          maxSpeed: speed,
          reportCount: 1,
          idle: null,
          idles: [],
        };
        // Ignition on before moving off = warm-up idle inside the trip.
        if (warmUp && r.t - warmUp.t >= S.minIdleMs) {
          open.idles.push({
            start: new Date(warmUp.t).toISOString(),
            end: new Date(r.t).toISOString(),
            durationSeconds: Math.round((r.t - warmUp.t) / 1000),
            lat: warmUp.fix?.[0] ?? null,
            lng: warmUp.fix?.[1] ?? null,
            source: warmUp.source,
          });
        }
        pre = null;
      } else if (ignitionOn) {
        if (!pre) pre = { t: r.t, fix, reportId: r.id, source: ignitionSource, lastT: r.t };
        else {
          pre.lastT = r.t;
          if (!pre.fix && fix) pre.fix = fix;
          if (r.ignition) pre.source = 'ignition';
        }
      } else {
        pre = null; // ignition went off without moving: just idling in place, not a trip
      }
      if (fix) lastFix = { t: r.t, p: fix };
      continue;
    }

    // Trip in progress
    open.reportCount += 1;
    open.lastT = r.t;
    open.lastReportId = r.id;
    if (fix) open.path.push({ t: r.t, p: fix });
    open.maxSpeed = Math.max(open.maxSpeed, speed);
    if (ignitionOn) {
      open.hadIgnition = true;
      if (open.trigger === 'movement') open.trigger = r.ignition ? 'ignition' : 'voltage';
      else if (open.trigger === 'voltage' && r.ignition) open.trigger = 'ignition';
    }

    if (moving) {
      closeIdle(open, r.t);
      open.lastMovingT = r.t;
      open.stoppedSince = null;
      open.stopFix = null;
    } else if (ignitionOn) {
      // Standing still with the engine on: idling, part of the trip.
      open.stoppedSince = null;
      open.stopFix = null;
      if (!open.idle) open.idle = { startT: r.t, lastT: r.t, fix, source: ignitionSource };
      else {
        open.idle.lastT = r.t;
        if (!open.idle.fix && fix) open.idle.fix = fix;
      }
    } else {
      // Still, ignition off.
      if (open.hadIgnition) {
        const endT = open.idle ? r.t : r.t;
        close(open, endT, fix ?? open.idle?.fix ?? null, 'ignition_off');
        open = null;
      } else {
        if (open.stoppedSince === null) {
          open.stoppedSince = r.t;
          open.stopFix = fix;
        } else if (!open.stopFix && fix) {
          open.stopFix = fix;
        }
        if (r.t - open.stoppedSince >= S.stopMs) {
          close(open, open.stoppedSince, open.stopFix ?? fix, 'stopped');
          open = null;
        }
      }
    }
    if (fix) lastFix = { t: r.t, p: fix };
  }

  if (open) {
    const ended = now - open.lastT > S.gapMs;
    if (ended) {
      const endT = open.stoppedSince ?? open.idle?.startT ?? open.lastT;
      close(open, endT, open.stopFix ?? open.idle?.fix ?? null, 'no_data');
    } else if (open.stoppedSince !== null && !open.hadIgnition && now - open.stoppedSince >= S.stopMs) {
      close(open, open.stoppedSince, open.stopFix, 'stopped');
    } else {
      // Still going (driving or idling): report it up to the latest report.
      const idleNow = open.idle;
      if (idleNow) {
        // keep the current idle as part of the in-progress trip
        open.idles.push({
          start: new Date(idleNow.startT).toISOString(),
          end: new Date(idleNow.lastT).toISOString(),
          durationSeconds: Math.round((idleNow.lastT - idleNow.startT) / 1000),
          lat: idleNow.fix?.[0] ?? null,
          lng: idleNow.fix?.[1] ?? null,
          source: idleNow.source,
        });
        open.idle = null;
      }
      close(open, open.lastT, null, 'in_progress');
    }
  }

  return trips.reverse(); // newest first
}
