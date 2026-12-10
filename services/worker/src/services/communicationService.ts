import type { Asset, Company, CommunicationAssetRow, CommunicationDeviceRow, CommunicationReport, CommunicationStats, CommHealth } from '@evosensefleet/shared';
import type { D1Like, DeviceRecord } from '../types';
import { getDescendantCompanyIdsFromList } from './companyService';
import { featureAll } from './featureStore';
import { getTrackerSchema } from './trackerDeviceService';
import { mapTrackerIds } from './insightService';

/**
 * Communication insight: how well each device reported over a period (report volume, GPS fix rate, latency,
 * GSM signal, satellites in use, first fix, silences). Counts come from SQL aggregates over `telemetry_reports`;
 * the time-window ones (silences, first fix) need MySQL 8 and are skipped, not failed, on anything older.
 */

/** A silence longer than this is a gap (the online window used elsewhere is 15 minutes; parked trackers sleep). */
export const GAP_SECONDS = 30 * 60;
/** A report after more than this much silence starts a "wake-up" for the first-fix estimate. */
export const WAKE_SECONDS = 10 * 60;
/** A first fix later than this counts as no fix. */
export const FIX_TIMEOUT_SECONDS = 10 * 60;
export const POOR_SIGNAL_BELOW = 10;
export const LOW_SATELLITES_BELOW = 4;

export type RawStats = {
  reports: number;
  fixes: number;
  stored: number;
  latencySamples: number;
  avgLatency: number | null;
  maxLatency: number | null;
  signalSamples: number;
  avgSignal: number | null;
  minSignal: number | null;
  poorSignal: number;
  satSamples: number;
  avgSat: number | null;
  minSat: number | null;
  lowSat: number;
  roaming: number;
  jamming: number;
  reboots: number;
  minBattery: number | null;
  firstReport: number | null;
  lastReport: number | null;
  /** From the protocol's own modules; null/0 when the columns or the modules are missing. */
  acqSamples: number;
  avgAcq: number | null;
  maxAcq: number | null;
  avgSvInView: number | null;
  minSvInView: number | null;
  avgHdop: number | null;
  avgPosErr: number | null;
  avgFixAvail: number | null;
};
export type RawGaps = { maxGap: number | null; gaps: number; gapSeconds: number };
export type RawFirstFix = { starts: number; fixed: number; avgSeconds: number | null; maxSeconds: number | null };

const n = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const num = (v: unknown) => n(v) ?? 0;
const round = (v: number | null | undefined, digits = 1) => (v === null || v === undefined ? undefined : Math.round(v * 10 ** digits) / 10 ** digits);
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);
const sqlUtc = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '');

/** One device's numbers and a health verdict: no issue = good, one = fair, two or more = poor, no reports = silent. */
export function deriveStats(raw: RawStats | undefined, gaps: RawGaps | undefined, fix: RawFirstFix | undefined, days: number): CommunicationStats {
  const reports = raw?.reports ?? 0;
  const avgSignal = round(raw?.avgSignal);
  const avgLatency = round(raw?.avgLatency);
  const gpsFixPercent = pct(raw?.fixes ?? 0, reports);
  const lowSatellitePercent = raw && raw.satSamples > 0 ? pct(raw.lowSat, raw.satSamples) : undefined;
  const issues = [
    avgSignal !== undefined && avgSignal < POOR_SIGNAL_BELOW,
    reports > 0 && gpsFixPercent < 60,
    avgLatency !== undefined && avgLatency > 120,
    (gaps?.maxGap ?? 0) > 24 * 3600,
    lowSatellitePercent !== undefined && lowSatellitePercent > 40,
  ].filter(Boolean).length;
  const health: CommHealth = reports === 0 ? 'silent' : issues === 0 ? 'good' : issues === 1 ? 'fair' : 'poor';
  // The device's own first-fix time (GNSS acquiring time) beats the estimate worked out from report gaps.
  const reported = !!raw && raw.acqSamples > 0;
  return {
    reports,
    reportsPerDay: days > 0 ? Math.round((reports / days) * 10) / 10 : 0,
    gpsFixPercent,
    storedPercent: pct(raw?.stored ?? 0, reports),
    avgLatencySeconds: avgLatency,
    maxLatencySeconds: round(raw?.maxLatency, 0),
    avgSignal,
    minSignal: round(raw?.minSignal, 0),
    poorSignalPercent: raw && raw.signalSamples > 0 ? pct(raw.poorSignal, raw.signalSamples) : undefined,
    avgSatellites: round(raw?.avgSat),
    minSatellites: round(raw?.minSat, 0),
    lowSatellitePercent,
    firstFixStarts: reported ? raw!.acqSamples : fix?.starts ?? 0,
    firstFixSource: reported ? 'device' : fix && fix.starts > 0 ? 'estimated' : undefined,
    firstFixAvgSeconds: reported ? round(raw!.avgAcq) : round(fix?.avgSeconds),
    firstFixMaxSeconds: reported ? round(raw!.maxAcq, 0) : round(fix?.maxSeconds, 0),
    firstFixSuccessPercent: !reported && fix && fix.starts > 0 ? pct(fix.fixed, fix.starts) : undefined,
    avgSatellitesInView: round(raw?.avgSvInView),
    minSatellitesInView: round(raw?.minSvInView, 0),
    avgHdop: round(raw?.avgHdop, 2),
    avgPositionErrorM: round(raw?.avgPosErr),
    avgFixAvailabilityPercent: round(raw?.avgFixAvail),
    longestGapSeconds: gaps?.maxGap ?? undefined,
    gaps: gaps?.gaps ?? 0,
    silentSeconds: gaps?.gapSeconds ?? 0,
    roamingPercent: pct(raw?.roaming ?? 0, reports),
    jammingReports: raw?.jamming ?? 0,
    reboots: raw?.reboots ?? 0,
    minBatteryPercent: round(raw?.minBattery, 0),
    health,
  };
}

export type CommunicationInput = {
  now: number;
  from: number;
  to: number;
  companyId: string;
  companies: Company[];
  devices: DeviceRecord[];
  assets: Asset[];
  raw: Map<string, RawStats>;
  gaps: Map<string, RawGaps>;
  firstFix: Map<string, RawFirstFix>;
  windowQueries: boolean;
};

/** Weighted mean of a per-device value, weighted by how many samples each device has. */
function weighted(rows: Array<{ value: number | undefined; weight: number }>): number | undefined {
  let sum = 0;
  let weight = 0;
  for (const r of rows) {
    if (r.value === undefined || r.weight <= 0) continue;
    sum += r.value * r.weight;
    weight += r.weight;
  }
  return weight > 0 ? Math.round((sum / weight) * 10) / 10 : undefined;
}

export function buildCommunication(input: CommunicationInput): CommunicationReport {
  const scope = getDescendantCompanyIdsFromList(input.companyId, input.companies);
  const companyName = (id: string) => input.companies.find((c) => c.id === id)?.name ?? id;
  const days = Math.max(1, (input.to - input.from) / 86_400_000);
  const devices = input.devices.filter((d) => scope.has(d.tenantId));

  const deviceRows: CommunicationDeviceRow[] = devices.map((d) => ({
    deviceId: d.id, name: d.name, imei: d.imei, companyId: d.tenantId, companyName: companyName(d.tenantId), assetName: d.assetName,
    status: d.status, lastSeen: d.lastCommunication || undefined,
    ...deriveStats(input.raw.get(d.id), input.gaps.get(d.id), input.firstFix.get(d.id), days),
  }));
  const byDevice = new Map(deviceRows.map((r) => [r.deviceId, r]));

  const assetRows: CommunicationAssetRow[] = input.assets
    .filter((a) => scope.has(a.tenantId) && a.deviceId && byDevice.has(a.deviceId))
    .map((a) => {
      const { deviceId: _id, name: deviceName, imei: _imei, companyId: _c, companyName: _cn, assetName: _an, status: _s, lastSeen: _l, ...stats } = byDevice.get(a.deviceId as string)!;
      return { assetId: a.id, name: a.name, type: a.type, companyId: a.tenantId, companyName: companyName(a.tenantId), deviceName, ...stats };
    });

  const reporting = deviceRows.filter((r) => r.reports > 0);
  const sampleWeights = (key: keyof CommunicationStats) => reporting.map((r) => ({ value: r[key] as number | undefined, weight: r.reports }));
  const gaps = deviceRows.map((r) => r.longestGapSeconds).filter((g): g is number => g !== undefined);
  const totalReports = deviceRows.reduce((s, r) => s + r.reports, 0);
  const fixed = deviceRows.reduce((s, r) => s + (r.reports * r.gpsFixPercent) / 100, 0);

  const byCompany = input.companies
    .filter((c) => scope.has(c.id))
    .map((c) => {
      const rows = deviceRows.filter((r) => r.companyId === c.id);
      const rep = rows.filter((r) => r.reports > 0);
      const total = rows.reduce((s, r) => s + r.reports, 0);
      return {
        companyId: c.id, companyName: c.name, devices: rows.length, silent: rows.filter((r) => r.reports === 0).length, reports: total,
        gpsFixPercent: pct(rows.reduce((s, r) => s + (r.reports * r.gpsFixPercent) / 100, 0), total),
        avgLatencySeconds: weighted(rep.map((r) => ({ value: r.avgLatencySeconds, weight: r.reports }))),
        avgSignal: weighted(rep.map((r) => ({ value: r.avgSignal, weight: r.reports }))),
        poor: rows.filter((r) => r.health === 'poor').length,
      };
    })
    .filter((r) => r.devices > 0);

  return {
    generatedAt: new Date(input.now).toISOString(), from: new Date(input.from).toISOString(), to: new Date(input.to).toISOString(),
    companyId: input.companyId, companyName: companyName(input.companyId), windowQueries: input.windowQueries,
    firstFixSource: (() => {
      const sources = new Set(deviceRows.map((r) => r.firstFixSource).filter(Boolean));
      return sources.size === 0 ? 'none' : sources.size === 2 ? 'mixed' : (sources.values().next().value as 'device' | 'estimated');
    })(),
    company: {
      devices: deviceRows.length, reporting: reporting.length, silent: deviceRows.length - reporting.length, reports: totalReports,
      gpsFixPercent: pct(fixed, totalReports),
      avgLatencySeconds: weighted(sampleWeights('avgLatencySeconds')), avgSignal: weighted(sampleWeights('avgSignal')), avgSatellites: weighted(sampleWeights('avgSatellites')),
      firstFixAvgSeconds: weighted(reporting.map((r) => ({ value: r.firstFixAvgSeconds, weight: r.firstFixStarts }))),
      longestGapSeconds: gaps.length ? Math.max(...gaps) : undefined,
      good: deviceRows.filter((r) => r.health === 'good').length, fair: deviceRows.filter((r) => r.health === 'fair').length, poor: deviceRows.filter((r) => r.health === 'poor').length,
      byCompany,
    },
    devices: deviceRows.sort((a, b) => HEALTH_ORDER[a.health] - HEALTH_ORDER[b.health] || a.name.localeCompare(b.name)),
    assets: assetRows.sort((a, b) => HEALTH_ORDER[a.health] - HEALTH_ORDER[b.health] || a.name.localeCompare(b.name)),
  };
}

const HEALTH_ORDER: Record<CommHealth, number> = { silent: 0, poor: 1, fair: 2, good: 3 };

// ---------------------------------------------------------------------------
// Reading the numbers from MySQL
// ---------------------------------------------------------------------------

const placeholders = (ids: unknown[]) => ids.map(() => '?').join(',');

const OPTIONAL_COLUMNS = ['latency_seconds', 'gnss_acquiring_time_s', 'gnss_svs_in_view', 'gnss_hdop', 'gnss_position_error_m', 'gnss_fix_availability_percent'];
let optionalCache: { schema: string; columns: Set<string>; at: number } | null = null;

/** Which of the protocol's GNSS columns this database has (added by the ingestion migration); cached for 5 minutes. */
async function optionalColumns(db: D1Like, schema: string): Promise<Set<string>> {
  if (optionalCache && optionalCache.schema === schema && Date.now() - optionalCache.at < 5 * 60_000) return optionalCache.columns;
  const rows = await featureAll<{ COLUMN_NAME: string }>(
    db,
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'telemetry_reports' AND COLUMN_NAME IN (${placeholders(OPTIONAL_COLUMNS)})`,
    schema,
    ...OPTIONAL_COLUMNS,
  );
  const columns = new Set(rows.map((r) => String(r.COLUMN_NAME).toLowerCase()));
  optionalCache = { schema, columns, at: Date.now() };
  return columns;
}
const ms = (v: unknown): number | null => {
  if (!v) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z'));
  return Number.isNaN(t) ? null : t;
};

export async function loadCommunicationStats(db: D1Like, devices: DeviceRecord[], fromMs: number, toMs: number): Promise<{ raw: Map<string, RawStats>; gaps: Map<string, RawGaps>; firstFix: Map<string, RawFirstFix>; windowQueries: boolean }> {
  const raw = new Map<string, RawStats>();
  const gaps = new Map<string, RawGaps>();
  const firstFix = new Map<string, RawFirstFix>();
  const { schema } = await getTrackerSchema(db);
  if (!schema) return { raw, gaps, firstFix, windowQueries: false };
  const q = `\`${schema}\``;
  const ids = await mapTrackerIds(db, q, devices);
  const numeric = Array.from(ids.keys()).map(Number).filter((x) => Number.isInteger(x));
  if (numeric.length === 0) return { raw, gaps, firstFix, windowQueries: true };

  const range = [sqlUtc(fromMs), sqlUtc(toMs)];
  const where = `device_id IN (${placeholders(numeric)}) AND report_timestamp >= ? AND report_timestamp <= ?`;
  const args = [...numeric, ...range];
  // Latency only where the server really recorded its own arrival time (older rows copied the report time there),
  // and not for reports the tracker had stored and sent later.
  const opt = await optionalColumns(db, schema);
  // Latency: the value the ingestion server stored when the report arrived; older rows (before that column) fall back to
  // arrival time minus report time where the server really recorded its own arrival time.
  const derived = 'TIMESTAMPDIFF(MICROSECOND, report_timestamp, received_at) / 1000000';
  const latency = opt.has('latency_seconds') ? `COALESCE(latency_seconds, CASE WHEN received_at > report_timestamp THEN ${derived} END)` : `CASE WHEN received_at > report_timestamp THEN ${derived} END`;
  const live = `stored_report = 0 AND ${latency} >= 0`;
  const optional = [
    opt.has('gnss_acquiring_time_s') ? 'SUM(gnss_acquiring_time_s > 0) AS acq_samples, AVG(CASE WHEN gnss_acquiring_time_s > 0 THEN gnss_acquiring_time_s END) AS avg_acq, MAX(gnss_acquiring_time_s) AS max_acq,' : '',
    opt.has('gnss_svs_in_view') ? 'AVG(gnss_svs_in_view) AS avg_sv_in_view, MIN(gnss_svs_in_view) AS min_sv_in_view,' : '',
    opt.has('gnss_hdop') ? 'AVG(gnss_hdop) AS avg_hdop,' : '',
    opt.has('gnss_position_error_m') ? 'AVG(gnss_position_error_m) AS avg_pos_err,' : '',
    opt.has('gnss_fix_availability_percent') ? 'AVG(gnss_fix_availability_percent) AS avg_fix_avail,' : '',
  ].join('\n            ');

  const rows = await featureAll<Record<string, unknown>>(
    db,
    `SELECT device_id, COUNT(*) AS reports, SUM(gps_valid) AS fixes, SUM(stored_report) AS stored,
            SUM(${live}) AS latency_samples,
            AVG(CASE WHEN ${live} THEN ${latency} END) AS avg_latency,
            MAX(CASE WHEN ${live} THEN ${latency} END) AS max_latency,
            SUM(gsm_signal_strength BETWEEN 0 AND 31) AS signal_samples,
            AVG(CASE WHEN gsm_signal_strength BETWEEN 0 AND 31 THEN gsm_signal_strength END) AS avg_signal,
            MIN(CASE WHEN gsm_signal_strength BETWEEN 0 AND 31 THEN gsm_signal_strength END) AS min_signal,
            SUM(gsm_signal_strength BETWEEN 0 AND ${POOR_SIGNAL_BELOW - 1}) AS poor_signal,
            SUM(gnss_satellites_in_use IS NOT NULL) AS sat_samples,
            AVG(gnss_satellites_in_use) AS avg_sat, MIN(gnss_satellites_in_use) AS min_sat,
            SUM(gnss_satellites_in_use < ${LOW_SATELLITES_BELOW}) AS low_sat,
            SUM(network_roaming) AS roaming, SUM(gps_jammer_detected) AS jamming,
            SUM((raw_reason_flags >> 14) & 1) AS reboots,
            ${optional}
            MIN(device_battery_level_percent) AS min_battery,
            MIN(report_timestamp) AS first_report, MAX(report_timestamp) AS last_report
     FROM ${q}.telemetry_reports WHERE ${where} GROUP BY device_id`,
    ...args,
  );
  for (const r of rows) {
    const deviceId = ids.get(String(r.device_id));
    if (!deviceId) continue;
    raw.set(deviceId, {
      reports: num(r.reports), fixes: num(r.fixes), stored: num(r.stored), latencySamples: num(r.latency_samples), avgLatency: n(r.avg_latency), maxLatency: n(r.max_latency),
      signalSamples: num(r.signal_samples), avgSignal: n(r.avg_signal), minSignal: n(r.min_signal), poorSignal: num(r.poor_signal),
      satSamples: num(r.sat_samples), avgSat: n(r.avg_sat), minSat: n(r.min_sat), lowSat: num(r.low_sat),
      roaming: num(r.roaming), jamming: num(r.jamming), reboots: num(r.reboots), minBattery: n(r.min_battery), firstReport: ms(r.first_report), lastReport: ms(r.last_report),
      acqSamples: num(r.acq_samples), avgAcq: n(r.avg_acq), maxAcq: n(r.max_acq), avgSvInView: n(r.avg_sv_in_view), minSvInView: n(r.min_sv_in_view),
      avgHdop: n(r.avg_hdop), avgPosErr: n(r.avg_pos_err), avgFixAvail: n(r.avg_fix_avail),
    });
  }

  // Window functions (MySQL 8): silences, and first fix after a wake-up. An older server returns nothing, which is reported.
  const lagged = `SELECT id, device_id, report_timestamp AS t, gps_valid,
                         TIMESTAMPDIFF(SECOND, LAG(report_timestamp) OVER (PARTITION BY device_id ORDER BY report_timestamp, id), report_timestamp) AS gap
                  FROM ${q}.telemetry_reports WHERE ${where}`;
  const gapRows = await featureAll<Record<string, unknown>>(
    db,
    `SELECT device_id, MAX(gap) AS max_gap, SUM(gap > ${GAP_SECONDS}) AS gaps, SUM(CASE WHEN gap > ${GAP_SECONDS} THEN gap ELSE 0 END) AS gap_seconds
     FROM (${lagged}) g WHERE gap IS NOT NULL GROUP BY device_id`,
    ...args,
  );
  for (const r of gapRows) {
    const deviceId = ids.get(String(r.device_id));
    if (deviceId) gaps.set(deviceId, { maxGap: n(r.max_gap), gaps: num(r.gaps), gapSeconds: num(r.gap_seconds) });
  }
  const fixRows = await featureAll<Record<string, unknown>>(
    db,
    `SELECT device_id, COUNT(*) AS starts, SUM(ttff IS NOT NULL AND ttff <= ${FIX_TIMEOUT_SECONDS}) AS fixed,
            AVG(CASE WHEN ttff <= ${FIX_TIMEOUT_SECONDS} THEN ttff END) AS avg_ttff, MAX(CASE WHEN ttff <= ${FIX_TIMEOUT_SECONDS} THEN ttff END) AS max_ttff
     FROM (
       SELECT s.device_id,
              TIMESTAMPDIFF(SECOND, s.t, (SELECT MIN(r2.report_timestamp) FROM ${q}.telemetry_reports r2 WHERE r2.device_id = s.device_id AND r2.gps_valid = 1 AND r2.report_timestamp > s.t)) AS ttff
       FROM (${lagged}) s WHERE s.gps_valid = 0 AND s.gap > ${WAKE_SECONDS}
     ) t GROUP BY device_id`,
    ...args,
  );
  for (const r of fixRows) {
    const deviceId = ids.get(String(r.device_id));
    if (deviceId) firstFix.set(deviceId, { starts: num(r.starts), fixed: num(r.fixed), avgSeconds: n(r.avg_ttff), maxSeconds: n(r.max_ttff) });
  }
  const windowQueries = gapRows.length > 0 || fixRows.length > 0 || raw.size === 0;
  return { raw, gaps, firstFix, windowQueries };
}
