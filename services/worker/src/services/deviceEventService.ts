/**
 * Decodes the tracker's "reason for report" bit mask (telemetry_reports.raw_reason_flags)
 * into named events. Bit numbers follow the Astra Protocol X parser
 * (astra-protocol-x-parser, ProtocolXReasonLabel): bit i set => reason i.
 */

import type { ActivitySample } from './trackerDeviceService';
import { ignitionOf, motionStateOf, type DeviceTrip, type MotionState } from './tripService';

export type EventSeverity = 'alert' | 'warning' | 'info' | 'routine';

export type DeviceEventReason = {
  code: string;
  label: string;
  severity: EventSeverity;
  /** 'state' = derived motion/ignition change; 'device' (default) = reported by the tracker */
  kind?: 'state' | 'device';
  state?: 'moving' | 'idling' | 'stationary';
};

export type DeviceActivityEvent = {
  id: string;
  deviceId: string;
  t: string;
  lat: number | null;
  lng: number | null;
  speedKph: number | null;
  ignition: boolean;
  state?: 'moving' | 'idling' | 'stationary';
  tripId?: string;
  severity: EventSeverity; // highest of its reasons
  reasons: DeviceEventReason[];
};

const REASONS: Array<[code: string, label: string, severity: EventSeverity]> = [
  ['TIMED_INTERVAL_ELAPSED', 'Scheduled report', 'routine'],
  ['DISTANCE_TRAVELLED_EXCEEDED', 'Distance report', 'routine'],
  ['POSITION_ON_DEMAND', 'Position requested', 'routine'],
  ['GEOFENCE', 'Geofence crossed', 'warning'],
  ['PANIC_SWITCH_ACTIVATED', 'Panic button', 'alert'],
  ['EXTERNAL_IO', 'Input changed', 'info'],
  ['JOURNEY_START', 'Journey started', 'info'],
  ['JOURNEY_STOP', 'Journey ended', 'info'],
  ['HEADING_CHANGE', 'Heading change', 'routine'],
  ['LOW_BATTERY', 'Low internal battery', 'warning'],
  ['EXTERNAL_POWER', 'External power changed', 'info'],
  ['IDLING_START', 'Idling started', 'info'],
  ['IDLING_END', 'Idling ended', 'info'],
  ['IDLING_ONGOING', 'Idling', 'routine'],
  ['REBOOT', 'Device restarted', 'info'],
  ['SPEED_OVERTHRESHOLD', 'Speeding', 'warning'],
  ['TOWING', 'Towing detected', 'alert'],
  ['UNAUTHORISED_DRIVER_ALARM', 'Unauthorised driver', 'alert'],
  ['COLLISION_ALARM', 'Collision', 'alert'],
  ['ACCEL_THRESHOLD_MAX', 'Harsh acceleration', 'warning'],
  ['CORNERING_THRESHOLD_MAX', 'Harsh cornering', 'warning'],
  ['DECEL_THRESHOLD_MAX', 'Harsh braking', 'warning'],
  ['GPS_REACQUIRED', 'GPS fix', 'routine'],
  ['CANBUS', 'Vehicle data (CAN) event', 'info'],
  ['CARRIER', 'Mobile network changed', 'info'],
  ['TAMPER', 'Tamper alarm', 'alert'],
  ['TOWING_END', 'Towing ended', 'info'],
  ['SERIAL_DEVICE', 'Accessory event', 'info'],
  ['LOW_EXTERNAL_VOLTAGE', 'Low vehicle voltage', 'warning'],
  ['ENTERING_SLEEP_MODE', 'Sleep start', 'routine'],
  ['ROLL_OVER', 'Roll-over', 'alert'],
  ['MOTION_DETECTED_WHILST_PARKED', 'Vibration / movement while parked', 'alert'],
];

const RANK: Record<EventSeverity, number> = { alert: 3, warning: 2, info: 1, routine: 0 };

/** Reasons set in a raw flag value. Works for all 32 bits (no signed-int pitfalls). */
export function decodeReasons(raw: number | string | null | undefined): DeviceEventReason[] {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return [];
  const reasons: DeviceEventReason[] = [];
  for (let bit = 0; bit < REASONS.length; bit += 1) {
    if (Math.floor(value / 2 ** bit) % 2 === 1) {
      const [code, label, severity] = REASONS[bit];
      reasons.push({ code, label, severity });
    }
  }
  return reasons;
}

export function topSeverity(reasons: DeviceEventReason[]): EventSeverity {
  return reasons.reduce<EventSeverity>((top, r) => (RANK[r.severity] > RANK[top] ? r.severity : top), 'routine');
}

// ---------------------------------------------------------------------------
// Activity timeline: tracker reasons + derived changes + trip start/end
// ---------------------------------------------------------------------------


const LOW_BATTERY_PERCENT = Number(process.env.EVENT_LOW_BATTERY_PERCENT || 20);
const SPEED_LIMIT_KPH = Number(process.env.EVENT_SPEED_LIMIT_KPH || 110);

const state = (code: string, label: string, severity: EventSeverity, s?: MotionState): DeviceEventReason => ({
  code,
  label,
  severity,
  kind: 'state',
  ...(s ? { state: s } : {}),
});

const MOTION_EVENT: Record<MotionState, DeviceEventReason> = {
  moving: state('STATE_MOVING', 'Movement detected', 'info', 'moving'),
  idling: state('STATE_IDLING', 'Idling', 'info', 'idling'),
  stationary: state('STATE_STATIONARY', 'Stationary', 'info', 'stationary'),
};

/** Change events between two consecutive reports. */
function changes(prev: ActivitySample, cur: ActivitySample): DeviceEventReason[] {
  const out: DeviceEventReason[] = [];
  const prevIgn = ignitionOf(prev);
  const curIgn = ignitionOf(cur);
  if (curIgn.on !== prevIgn.on) {
    out.push(
      curIgn.on
        ? state('STATE_IGNITION_ON', curIgn.source === 'voltage' ? 'Ignition on (voltage)' : 'Ignition on', 'info')
        : state('STATE_IGNITION_OFF', 'Ignition off', 'info'),
    );
  }
  const prevMotion = motionStateOf(prev);
  const curMotion = motionStateOf(cur);
  if (curMotion !== prevMotion) out.push(MOTION_EVENT[curMotion]);

  const overLimit = (s: ActivitySample) => (s.speed ?? 0) >= SPEED_LIMIT_KPH;
  if (overLimit(cur) && !overLimit(prev)) out.push(state('STATE_SPEEDING', `Over ${SPEED_LIMIT_KPH} km/h`, 'warning'));

  if (prev.voltage !== null && cur.voltage !== null) {
    if (prev.voltage <= 0.5 && cur.voltage > 0.5) out.push(state('STATE_POWER_CONNECTED', 'External power connected', 'info'));
    if (prev.voltage > 0.5 && cur.voltage <= 0.5) out.push(state('STATE_POWER_DISCONNECTED', 'External power disconnected', 'warning'));
  }
  if (prev.battery !== null && cur.battery !== null && prev.battery > LOW_BATTERY_PERCENT && cur.battery <= LOW_BATTERY_PERCENT) {
    out.push(state('STATE_LOW_BATTERY', `Device battery below ${LOW_BATTERY_PERCENT}%`, 'warning'));
  }
  if (cur.gpsJammed !== prev.gpsJammed) {
    out.push(cur.gpsJammed ? state('STATE_GPS_JAMMED', 'GPS jamming detected', 'alert') : state('STATE_GPS_JAM_CLEAR', 'GPS jamming cleared', 'info'));
  }
  if (cur.immobilised !== prev.immobilised) {
    out.push(cur.immobilised ? state('STATE_IMMOBILISED', 'Immobiliser on', 'warning') : state('STATE_MOBILISED', 'Immobiliser off', 'info'));
  }
  if (cur.bootUnlocked !== prev.bootUnlocked) {
    out.push(cur.bootUnlocked ? state('STATE_BOOT_UNLOCKED', 'Luggage compartment unlocked', 'info') : state('STATE_BOOT_LOCKED', 'Luggage compartment locked', 'info'));
  }
  if (cur.roaming !== prev.roaming) {
    out.push(cur.roaming ? state('STATE_ROAMING', 'Network roaming started', 'info') : state('STATE_HOME_NETWORK', 'Back on home network', 'info'));
  }
  if (cur.gpsValid !== prev.gpsValid) {
    // Many trackers drop the fix between reports when parked, so this is routine.
    out.push(cur.gpsValid ? state('STATE_GPS_FIX', 'GPS fix acquired', 'routine') : state('STATE_GPS_LOST', 'GPS fix lost', 'routine'));
  }
  return out;
}

/**
 * Safety limit only. The apps count alerts and event types from the whole list, so a lower cap makes
 * those counts wrong: with routine reports a busy tracker passes 1000 events before midday.
 * Matches the 20000 report rows the activity endpoint reads.
 */
const MAX_ACTIVITY_EVENTS = 20_000;

/**
 * Builds the device timeline, newest first. `samples` must be oldest first and may start
 * before `from` (those rows only set the starting state). Events inside a trip get its id;
 * each trip adds "Trip started" / "Trip ended" events.
 */
export function buildActivityEvents(
  deviceId: string,
  samples: ActivitySample[],
  trips: DeviceTrip[],
  from: number,
  to: number,
  includeRoutine: boolean,
): DeviceActivityEvent[] {
  const tripAt = (t: number) => trips.find((trip) => t >= Date.parse(trip.start.t) && t <= Date.parse(trip.end.t))?.id;
  const events: DeviceActivityEvent[] = [];

  for (let i = 0; i < samples.length; i += 1) {
    const cur = samples[i];
    const t = Date.parse(cur.t);
    if (t < from || t > to) continue;
    const derived = i > 0 ? changes(samples[i - 1], cur) : [];
    const reasons = [...derived, ...decodeReasons(cur.flags)];
    const shown = includeRoutine ? reasons : reasons.filter((r) => r.severity !== 'routine');
    if (shown.length === 0) continue;
    events.push({
      id: `${deviceId}-${cur.id}`,
      deviceId,
      t: cur.t,
      lat: cur.lat,
      lng: cur.lng,
      speedKph: cur.speed,
      ignition: ignitionOf(cur).on,
      state: motionStateOf(cur),
      tripId: tripAt(t),
      severity: topSeverity(shown),
      reasons: shown,
    });
  }

  const triggerText = { ignition: 'ignition on', voltage: 'ignition by voltage', movement: 'movement' } as const;
  const endText = { ignition_off: 'ignition off', stopped: 'stopped', no_data: 'reports stopped', in_progress: '' } as const;
  for (const trip of trips) {
    const startT = Date.parse(trip.start.t);
    if (startT >= from && startT <= to) {
      events.push({
        id: `${trip.id}-start`,
        deviceId,
        t: trip.start.t,
        lat: trip.start.lat,
        lng: trip.start.lng,
        speedKph: null,
        ignition: trip.startTrigger !== 'movement',
        tripId: trip.id,
        severity: 'info',
        reasons: [{ code: 'TRIP_START', label: `Trip started (${triggerText[trip.startTrigger]})`, severity: 'info', kind: 'state' }],
      });
    }
    const endT = Date.parse(trip.end.t);
    if (!trip.inProgress && endT >= from && endT <= to) {
      events.push({
        id: `${trip.id}-end`,
        deviceId,
        t: trip.end.t,
        lat: trip.end.lat,
        lng: trip.end.lng,
        speedKph: null,
        ignition: false,
        tripId: trip.id,
        severity: 'info',
        reasons: [
          {
            code: 'TRIP_END',
            label: `Trip ended (${endText[trip.endReason]}) · ${trip.distanceKm.toFixed(1)} km`,
            severity: 'info',
            kind: 'state',
          },
        ],
      });
    }
  }

  return events.sort((a, b) => Date.parse(b.t) - Date.parse(a.t)).slice(0, MAX_ACTIVITY_EVENTS);
}

// ---------------------------------------------------------------------------
// Paged timeline (Events tab): one page plus counts for the whole period.

export type ActivityFilter = 'all' | 'motion' | 'alert' | 'warning' | 'info' | 'routine' | 'trip';

export function isActivityFilter(value: unknown): value is ActivityFilter {
  return value === 'all' || value === 'motion' || value === 'alert' || value === 'warning' || value === 'info' || value === 'routine' || value === 'trip';
}

/** Movement, ignition and trip changes (the "Movement & ignition" filter). */
export function isMotionEvent(e: DeviceActivityEvent): boolean {
  return e.reasons.some((r) => r.kind === 'state' && !r.code.startsWith('STATE_POWER') && r.severity === 'info');
}

export function filterActivity(events: DeviceActivityEvent[], filter: ActivityFilter, tripId?: string | null): DeviceActivityEvent[] {
  if (filter === 'all') return events;
  if (filter === 'motion') return events.filter(isMotionEvent);
  if (filter === 'trip') return tripId ? events.filter((e) => e.tripId === tripId) : [];
  return events.filter((e) => e.severity === filter);
}

export type ActivityCounts = {
  /** Every event in the period (before the filter). */
  all: number;
  motion: number;
  bySeverity: Record<EventSeverity, number>;
  /** Events of the selected trip, when a trip id was given. */
  trip: number | null;
  /** Each reason with how many events carry it; alerts first, then by count. */
  byType: Array<{ code: string; label: string; severity: EventSeverity; count: number }>;
};

export function countActivity(events: DeviceActivityEvent[], tripId?: string | null): ActivityCounts {
  const bySeverity: Record<EventSeverity, number> = { alert: 0, warning: 0, info: 0, routine: 0 };
  const types = new Map<string, { code: string; label: string; severity: EventSeverity; count: number }>();
  let motion = 0;
  let trip = 0;
  for (const e of events) {
    bySeverity[e.severity] += 1;
    if (isMotionEvent(e)) motion += 1;
    if (tripId && e.tripId === tripId) trip += 1;
    for (const r of e.reasons) {
      // Trip end labels carry the distance; count all trip ends as one type.
      const key = r.code;
      const entry = types.get(key) ?? { code: r.code, label: r.code === 'TRIP_END' ? 'Trip ended' : r.code === 'TRIP_START' ? 'Trip started' : r.label, severity: r.severity, count: 0 };
      entry.count += 1;
      types.set(key, entry);
    }
  }
  const rank: Record<EventSeverity, number> = { alert: 0, warning: 1, info: 2, routine: 3 };
  return {
    all: events.length,
    motion,
    bySeverity,
    trip: tripId ? trip : null,
    byType: [...types.values()].sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count),
  };
}
