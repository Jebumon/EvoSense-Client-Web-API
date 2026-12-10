import { haversineMeters, isValidLatLng, nextInsideState, type GeofenceShape } from '../utils/geo';
import { kphToMps } from '../utils/units';
import { decodeReasons } from './deviceEventService';

/**
 * The pure core of device processing: takes new tracker reports in arrival order and works out
 * geofence enter/exit, ignition and overspeed events and how far the vehicle drove.
 * No database access here, so it can be tested with plain data.
 */

export type AlertType = 'low_battery' | 'power_disconnected' | 'tampering' | 'towing' | 'panic' | 'collision' | 'harsh_driving' | 'parked_motion';

export type NotificationEventType =
  | 'geofence_enter'
  | 'geofence_exit'
  | 'ignition_on'
  | 'ignition_off'
  | 'overspeed'
  | AlertType
  | 'maintenance_due'
  | 'plan_expiring';

export const ALERT_TYPES: AlertType[] = ['low_battery', 'power_disconnected', 'tampering', 'towing', 'panic', 'collision', 'harsh_driving', 'parked_motion'];

export const NOTIFICATION_EVENT_TYPES: NotificationEventType[] = [
  'geofence_enter', 'geofence_exit', 'ignition_on', 'ignition_off', 'overspeed',
  ...ALERT_TYPES,
  'maintenance_due', 'plan_expiring',
];

/** Alerts an asset raises unless its rules say otherwise: the safety ones. */
export const DEFAULT_ALERTS_ENABLED: Record<AlertType, boolean> = {
  low_battery: true, power_disconnected: true, tampering: true, towing: true, panic: true, collision: true,
  harsh_driving: false, parked_motion: false,
};

export const DEFAULT_LOW_BATTERY_PERCENT = 20;

export const isAlertType = (type: string): type is AlertType => (ALERT_TYPES as string[]).includes(type);

/** How the tracker's own reason codes (see deviceEventService) map to alert types. */
const ALERT_FOR_REASON: Record<string, AlertType> = {
  PANIC_SWITCH_ACTIVATED: 'panic',
  TOWING: 'towing',
  COLLISION_ALARM: 'collision',
  ROLL_OVER: 'collision',
  TAMPER: 'tampering',
  UNAUTHORISED_DRIVER_ALARM: 'tampering',
  ACCEL_THRESHOLD_MAX: 'harsh_driving',
  CORNERING_THRESHOLD_MAX: 'harsh_driving',
  DECEL_THRESHOLD_MAX: 'harsh_driving',
  MOTION_DETECTED_WHILST_PARKED: 'parked_motion',
  LOW_BATTERY: 'low_battery',
};

/** The same alert is not raised again within this long (a tracker repeats a flag on several reports). */
const COOLDOWN_MS: Record<AlertType, number> = {
  low_battery: 6 * 3_600_000, power_disconnected: 10 * 60_000, tampering: 5 * 60_000, towing: 5 * 60_000,
  panic: 2 * 60_000, collision: 5 * 60_000, harsh_driving: 2 * 60_000, parked_motion: 5 * 60_000,
};

export type Report = {
  id: number;
  /** Report time in ms since the epoch. */
  t: number;
  lat: number | null;
  lng: number | null;
  gpsValid: boolean;
  ignition: boolean;
  speedKph: number | null;
  /** The tracker's reason-for-report bit mask. */
  flags?: number;
  /** External (vehicle) voltage. */
  voltage?: number | null;
  /** Device battery percent. */
  battery?: number | null;
  gpsJammed?: boolean;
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
  lastVoltage?: number | null;
  lastBattery?: number | null;
  lastJam?: boolean;
  /** When each alert type was last raised (ms), for the cool-down. */
  alertTimes?: Partial<Record<AlertType, number>>;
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
  /** Extra words for the message (e.g. the battery level). */
  detail?: string;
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
  lastVoltage: null,
  lastBattery: null,
  lastJam: false,
  alertTimes: {},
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
  options: { alerts?: ReadonlySet<AlertType>; lowBatteryPercent?: number } = {},
): ProcResult {
  const alerts = options.alerts ?? new Set<AlertType>();
  const lowBattery = options.lowBatteryPercent ?? DEFAULT_LOW_BATTERY_PERCENT;
  const state: DeviceProcState = { ...before, alertTimes: { ...(before.alertTimes ?? {}) } };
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

    // Alarms: the tracker's own flags, plus power loss, battery and GPS jamming worked out from the reports.
    const raise = (type: AlertType, detail?: string) => {
      if (!alerts.has(type)) return;
      const last = state.alertTimes?.[type];
      if (last !== undefined && r.t - last < COOLDOWN_MS[type]) return;
      state.alertTimes = { ...state.alertTimes, [type]: r.t };
      events.push({ ...at, type, ...(detail ? { detail } : {}) });
    };
    for (const reason of decodeReasons(r.flags ?? 0)) {
      const type = ALERT_FOR_REASON[reason.code];
      if (type) raise(type, reason.label);
    }
    if (r.gpsJammed && state.lastJam === false) raise('tampering', 'GPS jamming detected');
    if (r.gpsJammed !== undefined) state.lastJam = r.gpsJammed;
    if (r.voltage !== undefined && r.voltage !== null) {
      if (state.lastVoltage !== null && state.lastVoltage !== undefined && state.lastVoltage > 0.5 && r.voltage <= 0.5) raise('power_disconnected', 'External power disconnected');
      state.lastVoltage = r.voltage;
    }
    if (r.battery !== undefined && r.battery !== null) {
      if (state.lastBattery !== null && state.lastBattery !== undefined && state.lastBattery > lowBattery && r.battery <= lowBattery) raise('low_battery', `Battery ${Math.round(r.battery)}%`);
      state.lastBattery = r.battery;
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
