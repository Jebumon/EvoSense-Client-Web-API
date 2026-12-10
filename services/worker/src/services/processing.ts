import { haversineMeters, isValidLatLng, nextInsideState, type GeofenceShape } from '../utils/geo';
import { kphToMps } from '../utils/units';

/**
 * The pure core of device processing: takes new tracker reports in arrival order and works out
 * geofence enter/exit, ignition and overspeed events and how far the vehicle drove.
 * No database access here, so it can be tested with plain data.
 */

export type NotificationEventType = 'geofence_enter' | 'geofence_exit' | 'ignition_on' | 'ignition_off' | 'overspeed';

export const NOTIFICATION_EVENT_TYPES: NotificationEventType[] = ['geofence_enter', 'geofence_exit', 'ignition_on', 'ignition_off', 'overspeed'];

export type Report = {
  id: number;
  /** Report time in ms since the epoch. */
  t: number;
  lat: number | null;
  lng: number | null;
  gpsValid: boolean;
  ignition: boolean;
  speedKph: number | null;
};

export type DeviceProcState = {
  lastReportId: number;
  /** Time of the last report seen (any kind). */
  lastT: number | null;
  /** Time and position of the last report with a GPS fix. */
  lastGpsT: number | null;
  lastLat: number | null;
  lastLng: number | null;
  lastIgnition: boolean | null;
  lastOverspeed: boolean;
};

export type GeofenceRule = {
  id: string;
  name: string;
  shape: GeofenceShape;
  notifyEnter: boolean;
  notifyExit: boolean;
};

export type ProcEvent = {
  type: NotificationEventType;
  reportId: number;
  t: number;
  lat: number | null;
  lng: number | null;
  speedKph: number | null;
  geofenceId?: string;
  geofenceName?: string;
};

export type ProcResult = {
  state: DeviceProcState;
  /** Inside/outside per geofence after the reports (only geofences seen at least once). */
  inside: Map<string, boolean>;
  events: ProcEvent[];
  distanceM: number;
};

export const emptyState = (lastReportId: number): DeviceProcState => ({
  lastReportId,
  lastT: null,
  lastGpsT: null,
  lastLat: null,
  lastLng: null,
  lastIgnition: null,
  lastOverspeed: false,
});

const MAX_GAP_MS = 10 * 60_000;
const MAX_PLAUSIBLE_KPH = 250;

/**
 * Distance to add to the odometer for the step between two GPS fixes, in metres (0 when the vehicle
 * wasn't really driving). Skips GPS jitter while parked, impossible jumps and long gaps with no reports.
 */
export function countedDistanceM(
  prev: { lat: number; lng: number; t: number },
  cur: { lat: number; lng: number; t: number },
  speedKph: number | null,
  ignition: boolean,
): number {
  const seconds = (cur.t - prev.t) / 1000;
  if (seconds <= 0 || cur.t - prev.t > MAX_GAP_MS) return 0;
  const meters = haversineMeters(prev, cur);
  const impliedKph = (meters / seconds) * 3.6;
  if (impliedKph > MAX_PLAUSIBLE_KPH) return 0;
  const driving = (speedKph ?? 0) >= 5 || (ignition && impliedKph >= 8);
  return driving && meters >= 3 ? meters : 0;
}

const hasFix = (r: Report) => r.gpsValid && r.lat !== null && r.lng !== null && isValidLatLng({ lat: r.lat, lng: r.lng }) && !(r.lat === 0 && r.lng === 0);

/**
 * Runs the reports (oldest first) through the rules. `insideBefore` is each geofence's last known state;
 * a geofence not in it is seen for the first time, which records its state without an event.
 * Reports older than one already processed (a tracker re-sending history) are skipped.
 */
export function processReports(
  reports: Report[],
  before: DeviceProcState,
  insideBefore: Map<string, boolean>,
  rules: GeofenceRule[],
  speedLimitMps: number | null,
): ProcResult {
  const state: DeviceProcState = { ...before };
  const inside = new Map(insideBefore);
  const events: ProcEvent[] = [];
  let distanceM = 0;

  for (const r of reports) {
    state.lastReportId = Math.max(state.lastReportId, r.id);
    if (state.lastT !== null && r.t < state.lastT) continue;
    state.lastT = r.t;

    const at = { reportId: r.id, t: r.t, lat: hasFix(r) ? r.lat : null, lng: hasFix(r) ? r.lng : null, speedKph: r.speedKph };

    if (state.lastIgnition !== null && state.lastIgnition !== r.ignition) {
      events.push({ ...at, type: r.ignition ? 'ignition_on' : 'ignition_off' });
    }
    state.lastIgnition = r.ignition;

    if (speedLimitMps !== null && r.speedKph !== null) {
      const mps = kphToMps(r.speedKph);
      // Once over the limit it counts as over until the speed drops clearly below it.
      const over = state.lastOverspeed ? mps > speedLimitMps * 0.95 : mps > speedLimitMps;
      if (over && !state.lastOverspeed) events.push({ ...at, type: 'overspeed' });
      state.lastOverspeed = over;
    }

    if (!hasFix(r)) continue;
    const point = { lat: r.lat as number, lng: r.lng as number };

    if (state.lastLat !== null && state.lastLng !== null && state.lastGpsT !== null) {
      distanceM += countedDistanceM({ lat: state.lastLat, lng: state.lastLng, t: state.lastGpsT }, { ...point, t: r.t }, r.speedKph, r.ignition);
    }
    state.lastLat = point.lat;
    state.lastLng = point.lng;
    state.lastGpsT = r.t;

    for (const rule of rules) {
      const was = inside.get(rule.id);
      const now = nextInsideState(was ?? false, point, rule.shape);
      inside.set(rule.id, now);
      if (was === undefined || was === now) continue;
      if (now && rule.notifyEnter) events.push({ ...at, type: 'geofence_enter', geofenceId: rule.id, geofenceName: rule.name });
      if (!now && rule.notifyExit) events.push({ ...at, type: 'geofence_exit', geofenceId: rule.id, geofenceName: rule.name });
    }
  }

  return { state, inside, events, distanceM };
}
