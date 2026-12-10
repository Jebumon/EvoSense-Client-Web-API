import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Asset, Company } from '@evosensefleet/shared';
import type { DeviceRecord } from '../src/types';
import { buildCommunication, deriveStats, type RawStats } from '../src/services/communicationService';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const co = (id: string, parent: string | null): Company => ({ id, name: id.toUpperCase(), parentCompanyId: parent, status: 'active', createdAt: '' });
const dev = (id: string, tenantId: string, over: Partial<DeviceRecord> = {}): DeviceRecord => ({ id, name: `Device ${id}`, tenantId, status: 'online', location: '', lastSeen: '', battery: 0, temperature: 0, speed: 0, createdAt: '', ...over }) as DeviceRecord;
const raw = (over: Partial<RawStats> = {}): RawStats => ({
  reports: 1000, fixes: 900, stored: 50, latencySamples: 900, avgLatency: 4.26, maxLatency: 40, signalSamples: 1000, avgSignal: 22.34, minSignal: 8, poorSignal: 30,
  satSamples: 1000, avgSat: 9.56, minSat: 0, lowSat: 100, roaming: 0, jamming: 0, reboots: 2, minBattery: 61, firstReport: null, lastReport: null,
  acqSamples: 0, avgAcq: null, maxAcq: null, avgSvInView: null, minSvInView: null, avgHdop: null, avgPosErr: null, avgFixAvail: null, ...over,
});

test('stats: percentages, rounding and a good verdict', () => {
  const s = deriveStats(raw(), { maxGap: 3600, gaps: 4, gapSeconds: 9000 }, { starts: 10, fixed: 9, avgSeconds: 35.4, maxSeconds: 120 }, 10);
  assert.deepEqual([s.reports, s.reportsPerDay, s.gpsFixPercent, s.storedPercent, s.avgLatencySeconds, s.avgSignal], [1000, 100, 90, 5, 4.3, 22.3]);
  assert.deepEqual([s.avgSatellites, s.lowSatellitePercent, s.poorSignalPercent, s.firstFixSuccessPercent, s.firstFixAvgSeconds, s.longestGapSeconds], [9.6, 10, 3, 90, 35.4, 3600]);
  assert.equal(s.health, 'good');
});

test('health: silent with no reports, fair with one issue, poor with two', () => {
  assert.equal(deriveStats(undefined, undefined, undefined, 10).health, 'silent');
  assert.equal(deriveStats(raw({ avgSignal: 5 }), undefined, undefined, 10).health, 'fair');
  assert.equal(deriveStats(raw({ avgSignal: 5, fixes: 100 }), undefined, undefined, 10).health, 'poor');
  assert.equal(deriveStats(raw(), { maxGap: 2 * 86400, gaps: 1, gapSeconds: 2 * 86400 }, undefined, 10).health, 'fair');
  assert.equal(deriveStats(raw({ avgLatency: 300 }), undefined, undefined, 10).health, 'fair');
});

test('company report: scope, weighted averages, per-company table, assets use their device', () => {
  const companies = [co('parent', null), co('acme', 'parent'), co('other', 'parent')];
  const devices = [dev('d1', 'acme', { assetName: 'Van' }), dev('d2', 'acme'), dev('d3', 'other')];
  const assets = [{ id: 'a1', name: 'Van', type: 'van', status: 'active', location: '', createdAt: '', tenantId: 'acme', deviceId: 'd1' } as Asset];
  const r = buildCommunication({
    now: NOW, from: NOW - 10 * 86_400_000, to: NOW, companyId: 'acme', companies, devices, assets,
    raw: new Map([['d1', raw({ reports: 1000, avgSignal: 20, fixes: 1000 })], ['d3', raw()]]),
    gaps: new Map(), firstFix: new Map(), windowQueries: true,
  });
  assert.deepEqual(r.devices.map((d) => d.deviceId), ['d2', 'd1']); // silent first; d3 is another company
  assert.deepEqual([r.company.devices, r.company.reporting, r.company.silent, r.company.reports, r.company.avgSignal, r.company.gpsFixPercent], [2, 1, 1, 1000, 20, 100]);
  assert.deepEqual(r.assets.map((a) => [a.name, a.deviceName, a.reports]), [['Van', 'Device d1', 1000]]);
  assert.deepEqual(r.company.byCompany.map((c) => c.companyId), ['acme']);
});

test('the parent company sees everything below it', () => {
  const companies = [co('parent', null), co('acme', 'parent'), co('other', 'parent')];
  const r = buildCommunication({ now: NOW, from: NOW - 86_400_000, to: NOW, companyId: 'parent', companies, devices: [dev('d1', 'acme'), dev('d3', 'other')], assets: [], raw: new Map([['d1', raw()], ['d3', raw({ avgSignal: 4, fixes: 10 })]]), gaps: new Map(), firstFix: new Map(), windowQueries: true });
  assert.deepEqual([r.company.devices, r.company.poor, r.company.good], [2, 1, 1]);
  assert.deepEqual(r.company.byCompany.map((c) => c.companyId).sort(), ['acme', 'other']);
});

test('first fix and satellites in view come from the device when it reports them, else from the estimate', () => {
  const fix = { starts: 10, fixed: 9, avgSeconds: 60, maxSeconds: 300 };
  const reported = deriveStats(raw({ acqSamples: 20, avgAcq: 31.26, maxAcq: 95, avgSvInView: 13.44, minSvInView: 6, avgHdop: 0.93, avgPosErr: 4.56, avgFixAvail: 96.7 }), undefined, fix, 10);
  assert.deepEqual([reported.firstFixSource, reported.firstFixStarts, reported.firstFixAvgSeconds, reported.firstFixMaxSeconds, reported.firstFixSuccessPercent], ['device', 20, 31.3, 95, undefined]);
  assert.deepEqual([reported.avgSatellitesInView, reported.minSatellitesInView, reported.avgHdop, reported.avgPositionErrorM, reported.avgFixAvailabilityPercent], [13.4, 6, 0.93, 4.6, 96.7]);
  const estimated = deriveStats(raw(), undefined, fix, 10);
  assert.deepEqual([estimated.firstFixSource, estimated.firstFixAvgSeconds, estimated.firstFixSuccessPercent], ['estimated', 60, 90]);
  assert.equal(deriveStats(raw(), undefined, undefined, 10).firstFixSource, undefined);
});

test('report-level first-fix source: device, estimated, mixed or none', () => {
  const companies = [co('parent', null)];
  const run = (rawByDevice: Array<[string, RawStats]>, fix: Array<[string, { starts: number; fixed: number; avgSeconds: number; maxSeconds: number }]> = []) =>
    buildCommunication({ now: NOW, from: NOW - 86_400_000, to: NOW, companyId: 'parent', companies, devices: [dev('d1', 'parent'), dev('d2', 'parent')], assets: [], raw: new Map(rawByDevice), gaps: new Map(), firstFix: new Map(fix), windowQueries: true }).firstFixSource;
  assert.equal(run([['d1', raw()], ['d2', raw()]]), 'none');
  assert.equal(run([['d1', raw({ acqSamples: 3, avgAcq: 20, maxAcq: 30 })], ['d2', raw({ acqSamples: 2, avgAcq: 25, maxAcq: 30 })]]), 'device');
  assert.equal(run([['d1', raw({ acqSamples: 3, avgAcq: 20, maxAcq: 30 })], ['d2', raw()]], [['d2', { starts: 2, fixed: 2, avgSeconds: 40, maxSeconds: 50 }]]), 'mixed');
});
